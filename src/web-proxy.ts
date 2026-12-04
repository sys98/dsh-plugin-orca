import { request, STATUS_CODES, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http'
import { connect } from 'node:net'
import type { Duplex } from 'node:stream'
import {
  API_MOBILE_PAIR_PATH,
  API_RESTART_PATH,
  API_STATUS_PATH,
  ROUTE_PREFIX,
  WS_PROXY_PATH,
  type MobilePairingResult,
  type OrcadReadyPayload,
  type OrcaHostStatusSnapshot
} from './contracts.ts'
import { buildSameOriginIframeUrl } from './pairing-rewrite.ts'

type MobilePairingOptions = { relay?: boolean; address?: string }
const LOOPBACK_HOST = '127.0.0.1'
const HOP_HEADERS = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']

export interface OrcaWebProxyDeps {
  webServer: {
    register(route: {
      kind: 'exact' | 'prefix'
      path: string
      handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
    }): () => void
    registerUpgrade(route: {
      path: string
      handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void>
    }): () => void
  }
  connection?: {
    authorizeIndex?(req: IncomingMessage, res: ServerResponse): boolean
    requestRejection?(req: IncomingMessage): number | undefined
  }
  manager: {
    getStatus(): OrcaHostStatusSnapshot
    getReadyPayload(): OrcadReadyPayload | null
    restart(): Promise<OrcaHostStatusSnapshot>
    createMobilePairing(opts?: MobilePairingOptions): Promise<MobilePairingResult>
  }
  routePrefix?: string
  wsProxyPath?: string
  logger?: { warn?(...args: unknown[]): void; error?(...args: unknown[]): void }
}

function requestOrigin(req: IncomingMessage): string | null {
  const host = req.headers.host
  if (!host || !/^[A-Za-z0-9_.:[\]-]+$/.test(host)) return null

  const forwarded = req.headers['x-forwarded-proto']
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim().toLowerCase()
  const encrypted = 'encrypted' in req.socket && req.socket.encrypted === true
  const scheme = first === 'https' || first === 'http' ? first : encrypted ? 'https' : 'http'
  return URL.parse(`${scheme}://${host}`)?.origin ?? null
}

function sendJson(res: ServerResponse, status: number, body: object): void {
  const json = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  }).end(json)
}

function upstreamPort(boundEndpoint: string | null): number | null {
  const endpoint = boundEndpoint ? URL.parse(boundEndpoint) : null
  if (!endpoint || (endpoint.protocol !== 'ws:' && endpoint.protocol !== 'http:')) return null
  return endpoint.port ? Number(endpoint.port) || null : 80
}

function endToEndHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const result = { ...headers }
  for (const name of headers.connection?.split(',') ?? []) delete result[name.trim().toLowerCase()]
  for (const name of HOP_HEADERS) delete result[name]
  return result
}

function proxyHttp(
  req: IncomingMessage,
  res: ServerResponse,
  port: number,
  path: string,
  logger: OrcaWebProxyDeps['logger']
): void {
  const headers = endToEndHeaders(req.headers)
  delete headers.host
  // DSH credentials are consumed by the host's authorization checks.
  delete headers.cookie
  delete headers.authorization

  const fail = () => {
    if (res.destroyed) return
    logger?.warn?.('Orca HTTP upstream disconnected')
    if (res.headersSent) res.destroy()
    else sendJson(res, 502, { error: 'Orca HTTP upstream unavailable' })
  }
  const upstream = request({ hostname: LOOPBACK_HOST, port, path, method: req.method, headers }, (reply) => {
    reply.once('error', fail)
    if (res.destroyed) {
      reply.destroy()
      return
    }
    const responseHeaders = endToEndHeaders(reply.headers)
    delete responseHeaders['x-frame-options']
    res.writeHead(reply.statusCode ?? 502, responseHeaders)
    reply.pipe(res)
  })
  upstream.once('error', fail)
  req.once('error', () => upstream.destroy())
  res.once('error', () => upstream.destroy())
  res.once('close', () => {
    if (!res.writableFinished) upstream.destroy()
  })
  req.pipe(upstream)
}

function rejectUpgrade(socket: Duplex, status: number): void {
  const response = `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`
  socket.end(response, () => socket.destroy())
}

function proxyUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  port: number,
  track: (socket: Duplex) => void,
  logger: OrcaWebProxyDeps['logger']
): void {
  const { search } = new URL(req.url ?? '/', 'http://dsh.invalid')
  const headers = [`GET /${search} HTTP/1.1`, `Host: ${LOOPBACK_HOST}:${port}`]
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined && (name === 'upgrade' || name === 'connection' || name === 'origin' ||
      name.startsWith('sec-websocket-'))) {
      headers.push(`${name}: ${Array.isArray(value) ? value.join(', ') : value}`)
    }
  }

  socket.pause()
  const upstream = connect(port, LOOPBACK_HOST)
  track(upstream)
  let connected = false
  upstream.once('connect', () => {
    connected = true
    upstream.write(`${headers.join('\r\n')}\r\n\r\n`, 'latin1')
    if (head.length) upstream.write(head)
    socket.pipe(upstream).pipe(socket)
  })
  upstream.once('error', () => {
    if (socket.destroyed) return
    logger?.warn?.('Orca WebSocket upstream disconnected')
    if (connected) socket.destroy()
    else rejectUpgrade(socket, 502)
  })
  upstream.once('close', () => {
    if (socket.writableEnded && !socket.writableFinished) socket.once('finish', () => socket.destroy())
    else socket.destroy()
  })
  socket.once('close', () => upstream.destroy())
}

async function readMobileOptions(
  req: IncomingMessage,
  res: ServerResponse
): Promise<{ options?: MobilePairingOptions } | null> {
  const chunks: Buffer[] = []
  let size = 0

  try {
    // Keep the connection writable long enough to answer an oversized request.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length
      if (size > 16 * 1024) {
        req.resume()
        res.setHeader('connection', 'close')
        sendJson(res, 413, { error: 'Mobile pairing request exceeds 16 KiB' })
        return null
      }
      chunks.push(chunk)
    }
    if (!size) return {}

    const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))
    const parsed: unknown = JSON.parse(json)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const { relay, address } = parsed as Record<string, unknown>
      if ((relay === undefined || typeof relay === 'boolean') &&
        (address === undefined || typeof address === 'string')) {
        const options: MobilePairingOptions = {}
        if (relay !== undefined) options.relay = relay
        if (address !== undefined) options.address = address
        return { options }
      }
    }
  } catch {
    // Handle malformed JSON and incomplete request bodies through the same response.
  }

  if (!res.destroyed) sendJson(res, 400, { error: 'Invalid mobile pairing request' })
  return null
}

export function registerOrcaWebProxy({
  webServer,
  connection,
  manager,
  routePrefix = ROUTE_PREFIX,
  wsProxyPath = WS_PROXY_PATH,
  logger
}: OrcaWebProxyDeps): () => Promise<void> | void {
  const sockets = new Set<Duplex>()
  const track = (socket: Duplex) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  }
  const withIframe = (req: IncomingMessage, status: OrcaHostStatusSnapshot): OrcaHostStatusSnapshot => {
    const origin = requestOrigin(req)
    return {
      ...status,
      iframeSrc: origin ? buildSameOriginIframeUrl({
        readyPayload: manager.getReadyPayload(), requestOrigin: origin, routePrefix, wsProxyPath
      }) : null
    }
  }

  const unregisterHttp = webServer.register({
    kind: 'prefix',
    path: routePrefix,
    async handler(req, res) {
      const url = new URL(req.url ?? '/', 'http://dsh.invalid')
      const path = url.pathname.slice(routePrefix.length)
      const index = path === '' || path === '/' || path === '/web-index.html'
      if (index && connection?.authorizeIndex) {
        if (!connection.authorizeIndex(req, res)) return
      } else {
        const rejection = connection?.requestRejection?.(req)
        if (rejection !== undefined) {
          sendJson(res, rejection, { error: STATUS_CODES[rejection] })
          return
        }
      }

      if (path !== '/api' && !path.startsWith('/api/')) {
        const port = upstreamPort(manager.getStatus().boundEndpoint)
        if (port === null) sendJson(res, 503, { error: 'Orca runtime is not ready' })
        else proxyHttp(req, res, port, `${index ? '/web-index.html' : path}${url.search}`, logger)
        return
      }

      const apiPath = `${ROUTE_PREFIX}${path}`
      if (apiPath !== API_STATUS_PATH && apiPath !== API_RESTART_PATH && apiPath !== API_MOBILE_PAIR_PATH) {
        sendJson(res, 404, { error: 'Not Found' })
        return
      }

      const method = apiPath === API_STATUS_PATH ? 'GET' : 'POST'
      if (req.method !== method) {
        res.setHeader('allow', method)
        sendJson(res, 405, { error: 'Method Not Allowed' })
        return
      }

      try {
        if (apiPath === API_STATUS_PATH) {
          sendJson(res, 200, withIframe(req, manager.getStatus()))
        } else if (apiPath === API_RESTART_PATH) {
          const status = await manager.restart()
          if (!res.destroyed) sendJson(res, 200, withIframe(req, status))
        } else {
          const body = await readMobileOptions(req, res)
          if (!body || res.destroyed) return
          const pairing = await manager.createMobilePairing(body.options)
          if (!res.destroyed) sendJson(res, 200, pairing)
        }
      } catch {
        logger?.error?.('Orca control API failed')
        if (!res.destroyed) sendJson(res, 500, { error: 'Orca control API failed' })
      }
    }
  })

  let unregisterUpgrade: () => void
  try {
    unregisterUpgrade = webServer.registerUpgrade({
      path: wsProxyPath,
      handler(req, socket, head) {
        track(socket)
        socket.once('error', () => socket.destroy())
        const rejection = connection?.requestRejection?.(req)
        if (rejection !== undefined) {
          rejectUpgrade(socket, rejection)
          return
        }
        const port = upstreamPort(manager.getStatus().boundEndpoint)
        if (port === null) {
          rejectUpgrade(socket, 503)
          return
        }
        if (req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket') {
          rejectUpgrade(socket, 400)
          return
        }
        proxyUpgrade(req, socket, head, port, track, logger)
      }
    })
  } catch (error) {
    unregisterHttp()
    throw error
  }

  let disposal: Promise<void> | undefined
  return () => disposal ??= (async () => {
    unregisterUpgrade()
    unregisterHttp()
    await Promise.all([...sockets].map((socket) => new Promise<void>((resolve) => {
      socket.once('close', resolve)
      socket.destroy()
    })))
  })()
}
