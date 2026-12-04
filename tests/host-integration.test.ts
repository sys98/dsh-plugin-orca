import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import * as host from '../src/index.ts'
import { API_RESTART_PATH, API_STATUS_PATH, DEFAULT_PLUGIN_CONFIG, WS_PROXY_PATH, type OrcaHostPluginConfig } from '../src/contracts.ts'
import type { OrcadManager } from '../src/orcad-manager.ts'
import { decodePairingCode, encodePairingOffer } from '../src/pairing-rewrite.ts'
import type { OrcaToolDefinition } from '../src/tools.ts'
import type { OrcaWebProxyDeps } from '../src/web-proxy.ts'

test('normalizes and validates configuration before the host starts', () => {
  assert.equal(typeof host.Config, 'function')
  const normalize = host.Config
  assert.deepEqual(normalize(), DEFAULT_PLUGIN_CONFIG)
  const input = normalize({
    runtimeSource: 'custom', networkMode: 'loopback', port: 0,
    dataDir: '  ', orcadDir: ' fixtures/orcad ', webClientRoot: ' fixtures/web ',
    orcaCliPath: ' fixtures/orca ', pairingAddress: ' mobile.example ',
    autoStart: false, allowRelay: false
  })
  assert.deepEqual(input, {
    runtimeSource: 'custom', networkMode: 'loopback', port: 0,
    dataDir: DEFAULT_PLUGIN_CONFIG.dataDir, orcadDir: 'fixtures/orcad', webClientRoot: 'fixtures/web',
    orcaCliPath: 'fixtures/orca', pairingAddress: 'mobile.example',
    autoStart: false, allowRelay: false
  })
  for (const [field, value] of [
    ['runtimeSource', 'other'], ['networkMode', 'other'], ['port', -1], ['port', 65536],
    ['port', 0.25], ['port', '16768'], ['dataDir', 123], ['allowRelay', 'false']
  ] as const) {
    const raw = { [field]: value }
    assert.throws(() => normalize(raw as Partial<OrcaHostPluginConfig>), new RegExp(field))
    assert.match(normalize['~standard'].validate(raw).issues?.[0].message ?? '', new RegExp(field))
  }
  assert.equal(normalize({ port: 65535 }).port, 65535)
  assert.deepEqual(normalize['~standard'].validate({ port: 0 }), {
    value: { ...DEFAULT_PLUGIN_CONFIG, port: 0 }
  })
})

test('starts orcad, serves the paired status, runs Agent tools, and cleans up on unload', { timeout: 10000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'orca-host-integration-'))
  const disposers: (() => void | Promise<void>)[] = []
  const definitions = new Map<string, OrcaToolDefinition>()
  const upgrades = new Set<string>()
  let route: Parameters<OrcaWebProxyDeps['webServer']['register']>[0] | undefined
  let manager: OrcadManager | undefined
  const server = createServer((req, res) => {
    if (route && req.url?.startsWith(`${route.path}/`)) void route.handler(req, res)
    else res.writeHead(404).end()
  })
  const dispose = async () => {
    while (disposers.length) await disposers.pop()?.()
  }
  t.after(async () => {
    try {
      await dispose()
    } finally {
      await manager?.stop()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
    }
  })

  const runtimeId = randomUUID()
  const boundEndpoint = 'ws://127.0.0.1:16768'
  const runtimeOffer = { v: 2, endpoint: boundEndpoint, deviceToken: randomUUID(), publicKeyB64: randomUUID() }
  const mobileUrl = `orca://pair?code=${randomUUID()}`
  const cli = join(root, 'orca')
  await Promise.all([
    writeFile(join(root, 'web-index.html'), '<html>Orca test fixture</html>'),
    writeFile(join(root, 'orcad.js'), `
      console.log(JSON.stringify(${JSON.stringify({
        type: 'orca_server_ready', schemaVersion: 1, runtimeId, boundEndpoint, advertisedEndpoint: boundEndpoint,
        pairing: { available: true, url: `orca://pair?code=${encodePairingOffer(runtimeOffer)}`, scope: 'runtime' },
        health: { terminalDaemon: { state: 'live' } }
      })}));
      process.on('SIGTERM', () => setTimeout(() => process.exit(0), 50));
      setInterval(() => {}, 1000);
    `),
    writeFile(cli, `#!/usr/bin/env node
      const args = process.argv.slice(2);
      if (args.join(' ') !== 'pair --mobile --json --relay --address mobile.example') process.exit(1);
      console.log(JSON.stringify(${JSON.stringify({ endpoint: 'ws://mobile.example:16768', url: mobileUrl, relay: true, qr: null })}));
    `, { mode: 0o700 })
  ])
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const origin = `http://127.0.0.1:${address.port}`

  host.apply({
    provide(key, value) {
      assert.equal(key, 'orcaHost')
      manager = value
    },
    webServer: {
      register(next) {
        assert.equal(route, undefined)
        route = next
        return () => { route = undefined }
      },
      registerUpgrade({ path }) {
        assert.equal(upgrades.has(path), false)
        upgrades.add(path)
        return () => { upgrades.delete(path) }
      }
    },
    connection: { requestRejection: (req) => req.headers['x-test-deny'] ? 403 : undefined },
    tools: {
      register(definition) {
        assert.equal(definitions.has(definition.name), false)
        definitions.set(definition.name, definition)
        return () => { definitions.delete(definition.name) }
      }
    },
    effect(setup) { disposers.push(setup()) },
    on(event, dispose) {
      assert.equal(event, 'dispose')
      disposers.push(dispose)
    }
  }, { runtimeSource: 'custom', orcadDir: root, webClientRoot: root, orcaCliPath: cli, dataDir: join(root, 'data') })

  assert.ok(manager)
  assert.equal(manager.getStatus().state, 'starting')
  const { pid } = await manager.start()
  assert.ok(pid)
  assert.deepEqual([...upgrades], [WS_PROXY_PATH])

  const statusUrl = `${origin}${API_STATUS_PATH}`
  const response = await fetch(statusUrl)
  assert.equal(response.status, 200)
  const status = await response.json()
  assert.equal(status.state, 'running')
  assert.equal(status.runtimeId, runtimeId)
  const [iframePath, code] = status.iframeSrc.split('#')
  assert.equal(iframePath, '/orca-host/web-index.html')
  assert.deepEqual(decodePairingCode(code), { ...runtimeOffer, endpoint: `ws://${new URL(origin).host}${WS_PROXY_PATH}` })
  const denied = await fetch(statusUrl, { headers: { 'x-test-deny': '1' } })
  assert.equal(denied.status, 403)
  await denied.body?.cancel()

  const statusTool = definitions.get('orca_status')
  const pairTool = definitions.get('orca_mobile_pair')
  assert.ok(statusTool && pairTool)
  const summary = await statusTool.execute({})
  assert.deepEqual(summary, {
    state: 'running', runtimeId, boundEndpoint, networkMode: 'lan', webProxyPath: '/orca-host',
    terminalDaemonHealthy: true, error: null
  })
  assert.deepEqual(statusTool.output.render({}, summary), [{ type: 'text', text: JSON.stringify(summary) }])
  assert.deepEqual(await pairTool.execute({ relay: true, address: ' mobile.example ' }), {
    ok: true, endpoint: 'ws://mobile.example:16768', url: mobileUrl, qr: null, relay: true
  })
  await assert.rejects(pairTool.execute({ relay: 'false' }), /relay.*boolean/)

  const restartAccepted = once(server, 'request')
  const restart = fetch(`${origin}${API_RESTART_PATH}`, { method: 'POST' })
  await restartAccepted
  await dispose()
  await (await restart).body?.cancel()
  assert.equal((await fetch(statusUrl)).status, 404)
  assert.equal(upgrades.size, 0)
  assert.equal(definitions.size, 0)
  assert.equal(manager.getStatus().state, 'stopped')
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

test('loads both bundles from npm run build without host peers in Node', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'orca-host-bundles-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  // The existing client test also builds in place. Isolate this build from its outputs.
  await Promise.all(['package.json', 'scripts', 'src', 'locale'].map((path) =>
    cp(new URL(`../${path}`, import.meta.url), join(root, path), { recursive: true })
  ))
  execFileSync('npm', ['run', 'build'], { cwd: root })

  const serverEntry = await import(pathToFileURL(join(root, 'lib/index.js')).href) as typeof host
  assert.equal(serverEntry.name, 'dsh-plugin-orca-host')
  assert.deepEqual(serverEntry.inject.optional, ['webServer', 'connection', 'tools', 'logger'])
  assert.equal(serverEntry.default.apply, serverEntry.apply)
  assert.ok(!('inject' in serverEntry.default))
  assert.equal(serverEntry.default.Config['~standard'].validate({ autoStart: false }).value?.autoStart, false)

  const bundle = await readFile(join(root, 'lib/client.js'), 'utf8')
  type ClientModule = Pick<typeof import('../src/client/index.tsx'), 'apply' | 'PANEL_ID'>
  let client: ClientModule | undefined
  const load = ({ id, factory }: { id: string; factory: (loadPeer: (name: string) => object) => ClientModule }) => {
    assert.equal(id, 'dsh-plugin-orca-host')
    client = factory((peer) => {
      if (peer === 'react' || peer === 'react/jsx-runtime') return {}
      throw new Error(`Unexpected browser import: ${peer}`)
    })
  }
  runInNewContext(bundle, { window: { __ModuleLoader__: { load } } })
  assert.equal(client?.PANEL_ID, 'orca-workbench')
  assert.equal(typeof client?.apply, 'function')
})

test('mounts services injected after a headless start and owns their cleanup', async () => {
  type Context = Parameters<typeof host.apply>[0]
  type Inject = NonNullable<Context['inject']>
  const deferred = new Map<string, Parameters<Inject>[1]>()
  const disposers: (() => void | Promise<void>)[] = []
  const active = new Set<string>()
  const register = (key: string) => {
    assert.equal(active.has(key), false)
    active.add(key)
    return () => { active.delete(key) }
  }
  let manager: OrcadManager | undefined
  const scope: Context = {
    inject([service], attach) { deferred.set(service, attach) },
    on(event, dispose) {
      assert.equal(event, 'dispose')
      disposers.push(dispose)
    },
    provide(_name, value) { manager = value }
  }
  host.apply(scope, { autoStart: false })
  assert.equal(manager?.getStatus().state, 'stopped')
  assert.equal(active.size, 0)

  deferred.get('webServer')?.({
    on: scope.on,
    webServer: {
      register: ({ path }) => register(path),
      registerUpgrade: ({ path }) => register(path)
    }
  })
  deferred.get('tools')?.({ on: scope.on, tools: { register: ({ name }) => register(name) } })
  assert.deepEqual([...active], ['/orca-host', WS_PROXY_PATH, 'orca_status', 'orca_mobile_pair'])

  while (disposers.length) await disposers.pop()?.()
  assert.equal(active.size, 0)
})
