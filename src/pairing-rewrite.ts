import {
  ROUTE_PREFIX,
  WS_PROXY_PATH,
  type OrcadReadyPayload,
  type WebPairingOfferPayload
} from './contracts.ts'

// Match the Orca client's bounds and support its legacy base64 padding.
const MAX_CODE_LENGTH = 128 * 1024
const MAX_INPUT_LENGTH = MAX_CODE_LENGTH + 1024

function namedPairingInput(params: URLSearchParams): string | undefined {
  for (const key of ['pairing', 'pair', 'code', 'token']) {
    const value = params.get(key)?.trim()
    if (value) return value
  }
}

function extractPairingCode(input: string): string {
  if (/^https?:\/\//i.test(input)) {
    const url = new URL(input)
    if (!url.pathname.endsWith('/web-index.html')) return ''
    const hash = url.hash.slice(1).trim()
    input = namedPairingInput(url.searchParams) ?? namedPairingInput(new URLSearchParams(hash)) ?? hash
  }
  if (/^orca:\/\//i.test(input)) {
    const url = new URL(input)
    if (url.hostname !== 'pair' || (url.pathname && url.pathname !== '/')) return ''
    return url.searchParams.get('code') || url.hash.slice(1)
  }
  return input
}

export function decodePairingCode(input: string): WebPairingOfferPayload | null {
  if (input.length > MAX_INPUT_LENGTH) return null
  try {
    const code = extractPairingCode(input.trim())
    if (code.length > MAX_CODE_LENGTH || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(code)) return null
    const unpadded = code.replace(/=+$/, '')
    if (unpadded.length % 4 === 1) return null

    const json = new TextDecoder().decode(Buffer.from(unpadded, 'base64url'))
    const parsed: unknown = JSON.parse(json)
    if (typeof parsed !== 'object' || parsed === null) return null
    const { v, endpoint, deviceToken, publicKeyB64, pairedDeviceId, scope, hostDescriptor } =
      parsed as Record<string, unknown>
    if (
      v !== 2 ||
      typeof endpoint !== 'string' || !endpoint ||
      typeof deviceToken !== 'string' || !deviceToken ||
      typeof publicKeyB64 !== 'string' || !publicKeyB64
    ) return null

    return {
      v,
      endpoint: toWebSocketOrigin(endpoint),
      deviceToken,
      publicKeyB64,
      ...(typeof pairedDeviceId === 'string' && pairedDeviceId ? { pairedDeviceId } : {}),
      ...(scope === 'runtime' || scope === 'mobile' ? { scope } : {}),
      ...(hostDescriptor && typeof hostDescriptor === 'object' && !Array.isArray(hostDescriptor)
        ? { hostDescriptor: hostDescriptor as Record<string, unknown> }
        : {})
    }
  } catch {
    return null
  }
}

export function encodePairingOffer(offer: WebPairingOfferPayload): string {
  return Buffer.from(JSON.stringify(offer), 'utf8').toString('base64url')
}

export function toWebSocketOrigin(httpOrigin: string): string {
  return httpOrigin.replace(/^http(s?):\/\//, 'ws$1://')
}

export function buildSameOriginIframeUrl({
  readyPayload,
  requestOrigin,
  routePrefix = ROUTE_PREFIX,
  wsProxyPath = WS_PROXY_PATH
}: {
  readyPayload: OrcadReadyPayload | null
  requestOrigin: string
  routePrefix?: string
  wsProxyPath?: string
}): string | null {
  const pairing = readyPayload?.pairing
  if (!pairing?.available || pairing.scope !== 'runtime') return null

  const offer = decodePairingCode(pairing.url)
  if (!offer) return null

  const code = encodePairingOffer({ ...offer, endpoint: `${toWebSocketOrigin(requestOrigin)}${wsProxyPath}` })
  return `${routePrefix}/web-index.html#${code}`
}
