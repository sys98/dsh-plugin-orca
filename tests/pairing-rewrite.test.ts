import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import type { OrcadReadyPayload, WebPairingOfferPayload } from '../src/contracts.ts'
import { buildSameOriginIframeUrl, decodePairingCode, encodePairingOffer, toWebSocketOrigin } from '../src/pairing-rewrite.ts'

const offer: WebPairingOfferPayload = {
  v: 2,
  endpoint: 'ws://127.0.0.1:16768',
  deviceToken: randomUUID(),
  publicKeyB64: randomUUID(),
  pairedDeviceId: randomUUID(),
  scope: 'runtime',
  hostDescriptor: { label: '配对主机' }
}

test('decodes bare, deep-link and web pairing codes and re-encodes unpadded base64url', () => {
  const code = Buffer.from(JSON.stringify(offer), 'utf8').toString('base64url')
  const inputs = [
    code,
    `orca://pair?code=${code}`,
    `https://workbench.example/web-index.html#${code}`,
    `http://workbench.example/orca/web-index.html#pair=${code}`,
    `https://workbench.example/web-index.html#pairing=${encodeURIComponent(`orca://pair?code=${code}`)}`,
    `https://workbench.example/web-index.html?code=${code}`,
    Buffer.from(JSON.stringify(offer), 'utf8').toString('base64')
  ]
  for (const input of inputs) {
    assert.deepEqual(decodePairingCode(input), offer)
  }
  assert.equal(encodePairingOffer(offer), code)
  assert.match(code, /^[A-Za-z0-9_-]+$/)
})

test('rejects malformed codes, non-pairing links and invalid required fields', () => {
  for (const payload of [null, [], { ...offer, v: 1 }, { ...offer, endpoint: '' },
    { ...offer, deviceToken: 1 }, { ...offer, publicKeyB64: '' }]) {
    assert.equal(decodePairingCode(Buffer.from(JSON.stringify(payload)).toString('base64url')), null)
  }
  const code = encodePairingOffer(offer)
  for (const input of ['', 'A', `${code}!`, `${code}===`, `orca://pairing?code=${code}`,
    `orca://pair/other?code=${code}`, `https://workbench.example/other#${code}`]) {
    assert.equal(decodePairingCode(input), null)
  }
})

test('builds an iframe URL only from an available runtime pairing and rewrites its endpoint', () => {
  assert.equal(toWebSocketOrigin('http://workbench.example:3080'), 'ws://workbench.example:3080')
  assert.equal(toWebSocketOrigin('https://workbench.example'), 'wss://workbench.example')
  const pairing = {
    available: true,
    url: `orca://pair?code=${encodePairingOffer(offer)}`,
    endpoint: offer.endpoint,
    deviceId: randomUUID(),
    webClientUrl: null,
    scope: 'runtime',
    qr: null
  } satisfies OrcadReadyPayload['pairing']
  const readyPayload: OrcadReadyPayload = {
    type: 'orca_server_ready',
    schemaVersion: 1,
    runtimeId: randomUUID(),
    endpoint: offer.endpoint,
    boundEndpoint: offer.endpoint,
    advertisedEndpoint: offer.endpoint,
    pairing
  }
  const args = { readyPayload, requestOrigin: 'https://workbench.example' }
  const src = buildSameOriginIframeUrl(args)
  assert.equal(src?.split('#')[0], '/orca-host/web-index.html')
  assert.deepEqual(decodePairingCode(src?.split('#')[1] ?? ''), {
    ...offer, endpoint: 'wss://workbench.example/orca-host/ws'
  })

  const custom = buildSameOriginIframeUrl({ ...args, routePrefix: '/custom', wsProxyPath: '/stream' })
  assert.equal(custom?.split('#')[0], '/custom/web-index.html')
  assert.equal(decodePairingCode(custom?.split('#')[1] ?? '')?.endpoint, 'wss://workbench.example/stream')

  for (const value of [null,
    { ...readyPayload, pairing: { ...pairing, scope: 'mobile' } },
    { ...readyPayload, pairing: { ...pairing, url: 'invalid' } },
    { ...readyPayload, pairing: { available: false, reason: 'Starting', guidance: '' } }
  ] satisfies (OrcadReadyPayload | null)[]) {
    assert.equal(buildSameOriginIframeUrl({ ...args, readyPayload: value }), null)
  }
})
