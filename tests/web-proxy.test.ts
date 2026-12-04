import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, get, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect, type Socket } from 'node:net'
import { text } from 'node:stream/consumers'
import test, { type TestContext } from 'node:test'
import type { OrcadReadyPayload, OrcaHostStatusSnapshot } from '../src/contracts.ts'
import { decodePairingCode, encodePairingOffer } from '../src/pairing-rewrite.ts'
import { registerOrcaWebProxy, type OrcaWebProxyDeps } from '../src/web-proxy.ts'

async function listen(t: TestContext, server: Server): Promise<string> {
  const sockets = new Set<Socket>()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}`
}

async function startProxy(
  t: TestContext,
  deps: Omit<OrcaWebProxyDeps, 'webServer'>
): Promise<{ origin: string; dispose: () => Promise<void> }> {
  type HttpRoute = Parameters<OrcaWebProxyDeps['webServer']['register']>[0]
  type UpgradeRoute = Parameters<OrcaWebProxyDeps['webServer']['registerUpgrade']>[0]
  let httpRoute: HttpRoute | undefined
  let upgradeRoute: UpgradeRoute | undefined
  const server = createServer((req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://dsh.invalid')
    if (httpRoute && (pathname === httpRoute.path ||
      (httpRoute.kind === 'prefix' && pathname.startsWith(`${httpRoute.path}/`)))) {
      void httpRoute.handler(req, res)
    } else {
      res.writeHead(404).end()
    }
  })
  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url ?? '/', 'http://dsh.invalid')
    if (upgradeRoute && pathname === upgradeRoute.path) {
      void upgradeRoute.handler(req, socket, head)
    } else {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    }
  })

  const unregister = registerOrcaWebProxy({
    ...deps,
    webServer: {
      register(route) {
        httpRoute = route
        return () => { httpRoute = undefined }
      },
      registerUpgrade(route) {
        upgradeRoute = route
        return () => { upgradeRoute = undefined }
      }
    }
  })
  let disposed: Promise<void> | undefined
  const dispose = () => disposed ??= Promise.resolve(unregister())
  t.after(dispose)
  return { origin: await listen(t, server), dispose }
}

function fixture(boundEndpoint: string | null = null) {
  const offer = {
    v: 2,
    endpoint: 'ws://127.0.0.1:16768',
    deviceToken: randomUUID(),
    publicKeyB64: randomUUID(),
    scope: 'runtime'
  }
  const status: OrcaHostStatusSnapshot = {
    state: boundEndpoint ? 'running' : 'starting',
    pid: null,
    runtimeId: randomUUID(),
    boundEndpoint,
    advertisedEndpoint: null,
    dataDir: '/test/orca-host',
    networkMode: 'loopback',
    webProxyPath: '/orca-host',
    wsProxyPath: '/orca-host/ws',
    iframeSrc: null,
    directWebUrl: null,
    runtimeSource: null,
    terminalDaemonHealthy: null,
    error: null,
    startedAt: null
  }
  const ready: OrcadReadyPayload = {
    type: 'orca_server_ready',
    schemaVersion: 1,
    runtimeId: status.runtimeId ?? '',
    endpoint: offer.endpoint,
    boundEndpoint,
    advertisedEndpoint: null,
    pairing: {
      available: true,
      url: `orca://pair?code=${encodePairingOffer(offer)}`,
      endpoint: offer.endpoint,
      deviceId: randomUUID(),
      webClientUrl: null,
      scope: 'runtime',
      qr: null
    }
  }
  const manager: OrcaWebProxyDeps['manager'] = {
    getStatus: () => status,
    getReadyPayload: () => ready,
    restart: async () => status,
    createMobilePairing: async () => ({ ok: true })
  }
  return { manager, status, offer }
}

test('serves an authenticated status with an iframe URL based on each request origin', async (t) => {
  const { manager, offer } = fixture()
  const { origin } = await startProxy(t, {
    manager,
    connection: {
      requestRejection: (req) => req.headers['x-test-reject'] === '401' ? 401
        : req.headers['x-test-reject'] === '403' ? 403 : undefined
    }
  })
  const url = `${origin}/orca-host/api/status`
  const direct = await fetch(url)
  assert.equal(direct.status, 200)
  assert.match(direct.headers.get('content-type') ?? '', /^application\/json\b/)
  assert.equal(direct.headers.get('cache-control'), 'no-store')
  const directStatus = await direct.json() as OrcaHostStatusSnapshot
  assert.deepEqual(decodePairingCode(directStatus.iframeSrc?.split('#')[1] ?? ''), {
    ...offer, endpoint: `ws://${new URL(origin).host}/orca-host/ws`
  })

  const forwarded = await new Promise<IncomingMessage>((resolve, reject) => {
    get(url, { headers: { host: 'public.example:9443', 'x-forwarded-proto': 'https' } }, resolve)
      .once('error', reject)
  })
  assert.equal(forwarded.statusCode, 200)
  const forwardedStatus = JSON.parse(await text(forwarded)) as OrcaHostStatusSnapshot
  assert.equal(forwardedStatus.iframeSrc?.split('#')[0], '/orca-host/web-index.html')
  assert.equal(decodePairingCode(forwardedStatus.iframeSrc?.split('#')[1] ?? '')?.endpoint,
    'wss://public.example:9443/orca-host/ws')

  for (const code of [401, 403]) {
    const rejected = await fetch(url, { headers: { 'x-test-reject': String(code) } })
    assert.equal(rejected.status, code)
    assert.equal(typeof (await rejected.json()).error, 'string')
  }
})

test('restarts the runtime and accepts only bounded, well-formed mobile pairing options', async (t) => {
  const { manager, status } = fixture()
  const restart = t.mock.method(manager, 'restart', async () => ({ ...status, pid: 42 }))
  const result = { ok: true, relay: true, url: `orca://pair?code=${randomUUID()}` }
  const pair = t.mock.method(manager, 'createMobilePairing', async () => result)
  const { origin } = await startProxy(t, { manager })

  const restarted = await fetch(`${origin}/orca-host/api/restart`, { method: 'POST' })
  assert.equal(restarted.status, 200)
  const restartedStatus = await restarted.json() as OrcaHostStatusSnapshot
  assert.equal(restartedStatus.pid, 42)
  assert.match(restartedStatus.iframeSrc ?? '', /^\/orca-host\/web-index\.html#/)
  assert.equal(restart.mock.callCount(), 1)

  const pairUrl = `${origin}/orca-host/api/mobile-pair`
  const options = { relay: true, address: 'mobile.example' }
  const json = JSON.stringify(options).padEnd(16 * 1024, ' ')
  const paired = await fetch(pairUrl, { method: 'POST', body: json })
  assert.equal(paired.status, 200)
  assert.equal(paired.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await paired.json(), result)
  assert.deepEqual(pair.mock.calls[0].arguments, [options])

  const empty = await fetch(pairUrl, { method: 'POST' })
  assert.equal(empty.status, 200)
  assert.deepEqual(await empty.json(), result)
  assert.equal(pair.mock.calls[1].arguments[0], undefined)

  for (const [body, code] of [
    ['{', 400], ['[]', 400], ['{"relay":"yes"}', 400], ['{"address":false}', 400],
    [`${json} `, 413]
  ] as const) {
    const rejected = await fetch(pairUrl, { method: 'POST', body })
    assert.equal(rejected.status, code)
    assert.equal(typeof (await rejected.json()).error, 'string')
  }
  assert.equal(pair.mock.callCount(), 2)
})

test('authorizes and forwards the Orca index and assets with their query and end-to-end headers', async (t) => {
  const upstream = await listen(t, createServer((req, res) => {
    res.writeHead(req.url?.startsWith('/assets/') ? 206 : 200, {
      'content-type': 'text/plain',
      'x-frame-options': 'DENY',
      'connection': 'close, x-orca-hop',
      'x-orca-hop': 'upstream-only',
      'x-orca-host': req.headers.host ?? ''
    }).end(req.url)
  }))
  const { manager } = fixture(`ws://192.0.2.1:${new URL(upstream).port}`)
  const authorizeIndex = t.mock.fn((req: IncomingMessage, res: ServerResponse) => {
    if (!req.headers['x-test-reject']) return true
    res.writeHead(401).end('Index authentication required')
    return false
  })
  const requestRejection = t.mock.fn((req: IncomingMessage) => req.headers['x-test-reject'] ? 403 : undefined)
  const { origin } = await startProxy(t, { manager, connection: { authorizeIndex, requestRejection } })

  for (const index of ['/orca-host', '/orca-host/', '/orca-host/web-index.html']) {
    const response = await fetch(`${origin}${index}?theme=dark`)
    assert.equal(response.status, 200)
    assert.equal(await response.text(), '/web-index.html?theme=dark')
    assert.equal(response.headers.get('x-frame-options'), null)
    assert.equal(response.headers.get('x-orca-hop'), null)
    assert.equal(response.headers.get('x-orca-host'), new URL(upstream).host)
  }
  const asset = await fetch(`${origin}/orca-host/assets/app.js?v=1`)
  assert.equal(asset.status, 206)
  assert.equal(await asset.text(), '/assets/app.js?v=1')
  assert.equal(asset.headers.get('x-frame-options'), null)

  const headers = { 'x-test-reject': 'true' }
  const rejectedIndex = await fetch(`${origin}/orca-host/web-index.html`, { headers })
  assert.equal(rejectedIndex.status, 401)
  assert.equal(await rejectedIndex.text(), 'Index authentication required')
  const rejectedAsset = await fetch(`${origin}/orca-host/assets/app.js`, { headers })
  assert.equal(rejectedAsset.status, 403)
  await rejectedAsset.json()
  assert.equal(authorizeIndex.mock.callCount(), 4)
  assert.equal(requestRejection.mock.callCount(), 2)
})

test('reports HTTP readiness and upstream disconnects without leaving an open response', { timeout: 5000 }, async (t) => {
  let interrupted: ServerResponse | undefined
  const upstream = await listen(t, createServer((req, res) => {
    if (req.url?.startsWith('/assets/')) {
      interrupted = res
      res.writeHead(200, { 'content-length': 10 }).write('start')
    } else {
      req.socket.destroy()
    }
  }))
  const { manager, status } = fixture()
  const { origin } = await startProxy(t, { manager })
  const loading = await fetch(`${origin}/orca-host/web-index.html`)
  assert.equal(loading.status, 503)
  assert.match((await loading.json()).error, /not ready/i)

  status.boundEndpoint = upstream.replace('http:', 'ws:')
  const lost = await fetch(`${origin}/orca-host/web-index.html`)
  assert.equal(lost.status, 502)
  await lost.json()

  const partial = await fetch(`${origin}/orca-host/assets/interrupted.js`)
  assert.equal(partial.status, 200)
  assert.ok(interrupted)
  interrupted.destroy()
  await assert.rejects(partial.text())

  const controller = new AbortController()
  const canceled = await fetch(`${origin}/orca-host/assets/canceled.js`, { signal: controller.signal })
  assert.equal(canceled.status, 200)
  const canceledUpstream = once(interrupted, 'close')
  controller.abort()
  await assert.rejects(canceled.text(), { name: 'AbortError' })
  await canceledUpstream
})

function openUpgrade(t: TestContext, origin: string, headers: string[] = []) {
  const url = new URL(origin)
  const socket = connect(Number(url.port), url.hostname)
  t.after(() => { socket.destroy() })
  const key = randomBytes(16).toString('base64')
  const request = [
    'GET /orca-host/ws?view=main%20panel HTTP/1.1', `Host: ${url.host}`,
    'Connection: keep-alive, Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13',
    `Sec-WebSocket-Key: ${key}`, `Origin: ${origin}`, ...headers, '', ''
  ].join('\r\n')
  return { socket, request, key }
}

function readThrough(socket: Socket, marker: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let output = ''
    const onClose = () => {
      socket.off('data', onData)
      reject(new Error(`Upgrade closed before delivering ${marker}`))
    }
    const onData = (chunk: Buffer) => {
      output += chunk.toString('utf8')
      if (output.includes(marker)) {
        socket.off('data', onData)
        socket.off('close', onClose)
        resolve(output)
      }
    }
    socket.on('data', onData)
    socket.once('close', onClose)
  })
}

test('tunnels the raw WebSocket handshake, head and subsequent bytes and disposes both sides', { timeout: 5000 }, async (t) => {
  let upgrade: IncomingMessage | undefined
  const app = createServer()
  app.on('upgrade', (req, socket, head) => {
    upgrade = req
    const accept = createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.write(head)
    socket.pipe(socket)
  })
  const upstream = await listen(t, app)
  const { manager } = fixture(upstream.replace('http:', 'ws:'))
  const { origin, dispose } = await startProxy(t, { manager })
  const { key, request, socket } = openUpgrade(t, origin, ['Sec-WebSocket-Protocol: orca'])
  const handshake = readThrough(socket, 'first-packet')
  socket.write(`${request}first-packet`)
  const response = await handshake
  assert.match(response, /^HTTP\/1\.1 101 Switching Protocols\r\n/)
  const received = upgrade
  assert.ok(received)
  assert.equal(received.url, '/?view=main%20panel')
  assert.equal(received.headers.host, new URL(upstream).host)
  assert.equal(received.headers.upgrade, 'websocket')
  assert.equal(received.headers.connection, 'keep-alive, Upgrade')
  assert.equal(received.headers.origin, origin)
  assert.equal(received.headers['sec-websocket-key'], key)
  assert.equal(received.headers['sec-websocket-protocol'], 'orca')

  const echo = readThrough(socket, 'after-upgrade')
  socket.write('after-upgrade')
  assert.equal(await echo, 'after-upgrade')
  const clientClose = once(socket, 'close')
  const upstreamClose = once(received.socket, 'close')
  await dispose()
  await Promise.all([clientClose, upstreamClose])
  assert.equal((await fetch(`${origin}/orca-host/api/status`)).status, 404)
  const unregistered = openUpgrade(t, origin)
  unregistered.socket.write(unregistered.request)
  assert.match(await text(unregistered.socket), /^HTTP\/1\.1 404 Not Found\r\n/)
})

test('rejects unauthorized and unavailable WebSocket upgrades before opening a tunnel', { timeout: 5000 }, async (t) => {
  const { manager } = fixture()
  const status = t.mock.method(manager, 'getStatus')
  const { origin } = await startProxy(t, {
    manager,
    connection: {
      requestRejection(req) {
        const value = req.headers['x-test-reject']
        return value === '401' || value === '403' ? Number(value) : undefined
      }
    }
  })

  for (const [code, reason] of [[401, 'Unauthorized'], [403, 'Forbidden'], [503, 'Service Unavailable']] as const) {
    const headers = code === 503 ? [] : [`X-Test-Reject: ${code}`]
    const { socket, request } = openUpgrade(t, origin, headers)
    socket.write(request)
    assert.equal(await text(socket),
      `HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  }
  assert.equal(status.mock.callCount(), 1)
})
