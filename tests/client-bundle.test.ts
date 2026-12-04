import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const snapshot = {
  state: 'running', pid: 123, runtimeId: 'runtime-1', boundEndpoint: null,
  advertisedEndpoint: null, dataDir: '/tmp/orca', networkMode: 'lan',
  webProxyPath: '/orca-host', wsProxyPath: '/orca-host/ws', iframeSrc: '/orca-host/',
  directWebUrl: null, runtimeSource: 'app', terminalDaemonHealthy: true, error: null,
  startedAt: 1
}

test('reads the workbench status with same-origin credentials', async () => {
  const { fetchOrcaStatus } = await import('../src/client/api.ts')
  const status = await fetchOrcaStatus(async (url, options) => {
    assert.equal(url, '/orca-host/api/status')
    assert.equal(options?.method, 'GET')
    assert.equal(options?.credentials, 'same-origin')
    return Response.json(snapshot)
  })
  assert.deepEqual(status, snapshot)
})

test('preserves the HTTP status and server error from a failed request', async () => {
  const { fetchOrcaStatus } = await import('../src/client/api.ts')
  await assert.rejects(
    fetchOrcaStatus(async () => Response.json({ error: 'Runtime unavailable' }, { status: 503 })),
    /HTTP 503.*Runtime unavailable/
  )
  await assert.rejects(
    fetchOrcaStatus(async () => new Response('Bad gateway', { status: 502 })),
    /HTTP 502/
  )
})

test('posts the mobile pairing preferences as JSON', async () => {
  const { requestMobilePairing } = await import('../src/client/api.ts')
  const result = { ok: true, endpoint: 'ws://192.0.2.10:16768', relay: true }
  const preferences = { relay: true, address: '192.0.2.10' }
  const pairing = await requestMobilePairing(preferences, async (url, options) => {
    assert.equal(url, '/orca-host/api/mobile-pair')
    assert.equal(options?.method, 'POST')
    assert.equal(options?.credentials, 'same-origin')
    assert.equal(new Headers(options?.headers).get('content-type'), 'application/json')
    assert.equal(options?.body, JSON.stringify(preferences))
    return Response.json(result)
  })
  assert.deepEqual(pairing, result)
})

test('restarts the runtime and returns the status snapshot', async () => {
  const { restartOrcaHost } = await import('../src/client/api.ts')
  const status = await restartOrcaHost(async (url, options) => {
    assert.equal(url, '/orca-host/api/restart')
    assert.equal(options?.method, 'POST')
    assert.equal(options?.credentials, 'same-origin')
    return Response.json(snapshot)
  })
  assert.deepEqual(status, snapshot)
})

test('the DSH bundle loads with browser peers and registers both workbench slots', () => {
  execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: new URL('../', import.meta.url) })
  const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.match(bundle, /^window\.__ModuleLoader__\.load\(\{/)

  type Apply = typeof import('../src/client/index.tsx').apply
  type ClientModule = { apply: Apply; inject: string[]; NS: string; PANEL_ID: string }
  let client: ClientModule | undefined
  const load = ({ id, factory }: { id: string; factory: (require: (name: string) => object) => ClientModule }) => {
    assert.equal(id, 'dsh-plugin-orca-host')
    client = factory((name) => {
      if (name === 'react') return {}
      if (name === 'react/jsx-runtime') return { jsx() {}, jsxs() {}, Fragment: Symbol() }
      throw new Error(`Unexpected browser import: ${name}`)
    })
  }
  runInNewContext(bundle, { window: { __ModuleLoader__: { load } } })
  assert.ok(client)
  assert.equal(typeof client.apply, 'function')
  assert.deepEqual(Array.from(client.inject), ['slots', 'locale'])
  assert.equal(client.NS, 'orca.workbench')
  assert.equal(client.PANEL_ID, 'orca-workbench')

  const translate = (key: string) => `Localized ${key}`
  const slots = new Map<string, Parameters<Parameters<Apply>[0]['slots']['register']>[0]>()
  const activeSlots: string[] = []
  const dictionaries: string[] = []
  client.apply({
    effect(register, label) {
      assert.equal(label, 'orca-host: dictionaries')
      register()
    },
    locale: {
      register(namespace, { zh, en }) {
        dictionaries.push(namespace)
        assert.equal(zh.panel, 'Orca 工作台')
        assert.equal(en.panel, 'Orca')
        assert.equal(zh['actions.mobilePair'], '手机扫码配对')
        assert.equal(en['actions.mobilePair'], 'Mobile Pairing')
        return () => {}
      },
      bind(namespace) {
        assert.equal(namespace, 'orca.workbench')
        return translate
      }
    },
    slots: {
      inject(name, register) {
        activeSlots.push(name)
        register()
      },
      register(definition, component) {
        assert.equal(typeof component, 'function')
        slots.set(definition.name, definition)
        return () => {}
      }
    }
  })

  assert.deepEqual(dictionaries, ['orca.workbench'])
  assert.deepEqual(activeSlots, ['main', 'sidebar.panellist'])
  const main = slots.get('main')
  assert.equal(main?.name, 'main')
  assert.equal(main.key, 'orca-workbench')
  assert.equal(main.locale, 'orca.workbench')
  assert.equal(main.inject().t, translate)
  const sidebar = slots.get('sidebar.panellist')
  assert.equal(sidebar?.name, 'sidebar.panellist')
  assert.equal(sidebar.id, 'orca-workbench')
  assert.equal(sidebar.order, 15)
  assert.equal(sidebar.locale, 'orca.workbench')
  assert.equal(sidebar.label(), 'Localized panel')
})
