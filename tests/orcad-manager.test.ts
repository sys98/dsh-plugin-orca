import assert from 'node:assert/strict'
import { ChildProcess, type SpawnOptions } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test, { type TestContext } from 'node:test'
import type { OrcadReadyPayload, OrcaHostPluginConfig, ResolvedOrcaRuntime } from '../src/contracts.ts'
import { buildScrubbedOrcaEnv, OrcadManager, type OrcadManagerDeps } from '../src/orcad-manager.ts'

class FakeChild extends ChildProcess {
  override pid = 101
  override stdout = new PassThrough()
  override stderr = new PassThrough()
  signals: (NodeJS.Signals | number)[] = []

  exit(code: number | null, signal: NodeJS.Signals | null = null) {
    this.stdout.end()
    this.stderr.end()
    this.emit('exit', code, signal)
    this.emit('close', code, signal)
  }

  override kill(signal: NodeJS.Signals | number = 'SIGTERM') {
    this.signals.push(signal)
    this.exit(null, signal === 'SIGTERM' ? 'SIGTERM' : 'SIGKILL')
    return true
  }
}

const runtime: ResolvedOrcaRuntime = {
  source: 'custom',
  nodeExecutable: '/custom/bin/node',
  orcadEntryPath: '/custom/orcad.js',
  webClientRoot: '/custom/web',
  mobileWebRoot: null,
  orcaCliPath: '/custom/bin/orca',
  artifactVersion: null
}

const ready: OrcadReadyPayload = {
  type: 'orca_server_ready',
  schemaVersion: 1,
  runtimeId: 'fixture-runtime',
  endpoint: 'ws://127.0.0.1:16768',
  boundEndpoint: 'ws://127.0.0.1:16768',
  advertisedEndpoint: 'ws://192.0.2.20:16768',
  pairing: {
    available: true,
    url: new URL('/mobile', 'https://example.test').href,
    endpoint: 'ws://192.0.2.20:16768',
    deviceId: 'fixture-device',
    webClientUrl: 'http://192.0.2.20:16768/web-index.html#fixture',
    scope: 'runtime',
    qr: null
  },
  health: { terminalDaemon: { state: 'live', selfTest: { ok: true }, ownsFreshSessions: true } }
}

function setup(t: TestContext, config: Partial<OrcaHostPluginConfig> = {}, deps: OrcadManagerDeps = {}) {
  const homeDir = mkdtempSync(join(tmpdir(), 'orcad-manager-test-'))
  const calls: { command: string; args: string[]; options: SpawnOptions; child: FakeChild }[] = []
  const manager = new OrcadManager({ dataDir: '~/profile', ...config }, {
    homeDir,
    now: () => 42,
    maxAutoRestarts: 0,
    resolveRuntime: () => runtime,
    spawn(command, args, options) {
      const child = new FakeChild()
      calls.push({ command, args, options, child })
      return child
    },
    ...deps
  })
  t.after(() => rmSync(homeDir, { recursive: true, force: true }))
  return { manager, calls, dataDir: join(homeDir, 'profile') }
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

test('child environment inherits unrelated keys and pins the isolated Orca profile', () => {
  const base = {
    PATH: '/bin',
    ORCA_USER_DATA: '/desktop/profile',
    ORCA_ENVIRONMENT: 'desktop',
    ORCA_FUTURE_OPTION: 'inherited'
  }
  assert.deepEqual(buildScrubbedOrcaEnv(base, '/plugin/profile'), {
    PATH: '/bin',
    ORCA_USER_DATA: '/plugin/profile'
  })
  assert.equal(base.ORCA_USER_DATA, '/desktop/profile')
})

test('concurrent loopback starts share startup and parse the first split readiness line', async (t) => {
  const { manager, calls, dataDir } = setup(t, {
    networkMode: 'loopback',
    pairingAddress: 'workbench.example.test'
  })
  const states: string[] = []
  const unsubscribe = manager.onStatusChange(({ state }) => states.push(state))
  const starting = manager.start()
  assert.equal(manager.start(), starting)
  await nextTurn()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args, [
    runtime.orcadEntryPath, '--port', '16768', '--bind', '127.0.0.1',
    '--web-client-root', runtime.webClientRoot, '--json', '--pairing-address', 'workbench.example.test'
  ])
  assert.equal(calls[0].command, runtime.nodeExecutable)
  assert.equal(calls[0].options.env?.ORCA_USER_DATA, dataDir)
  const { child } = calls[0]
  const line = JSON.stringify(ready)
  child.stdout.write(`booting\r\n${line.slice(0, 40)}`)
  assert.equal(manager.getStatus().state, 'starting')
  child.stdout.write(`${line.slice(40)}\r\n${JSON.stringify({ ...ready, runtimeId: 'ignored' })}\n`)
  const status = await starting
  assert.equal(await manager.start(), status)
  assert.equal(status.state, 'running')
  assert.equal(status.pid, 101)
  assert.equal(status.runtimeId, ready.runtimeId)
  assert.equal(status.boundEndpoint, ready.boundEndpoint)
  assert.equal(status.advertisedEndpoint, ready.advertisedEndpoint)
  assert.equal(status.directWebUrl, 'http://192.0.2.20:16768/web-index.html')
  assert.equal(status.terminalDaemonHealthy, true)
  assert.equal(status.startedAt, 42)
  assert.deepEqual(manager.getReadyPayload(), ready)
  assert.deepEqual(states, ['starting', 'running'])
  unsubscribe()
  child.exit(0)
})

test('a passing probe does not mark a degraded terminal daemon healthy', async (t) => {
  const { manager, calls } = setup(t)
  const starting = manager.start()
  await nextTurn()
  calls[0].child.stdout.write(JSON.stringify({
    ...ready,
    health: { terminalDaemon: { state: 'degraded', ownsFreshSessions: false, selfTest: { ok: true } } }
  }) + '\n')
  assert.equal((await starting).terminalDaemonHealthy, false)
  await manager.stop()
})

test('LAN startup retries a fixed port conflict once with an ephemeral port', async (t) => {
  const { manager, calls } = setup(t, { port: 12345 })
  const starting = manager.start()
  const finished = assert.rejects(starting, /second failure/)
  await nextTurn()
  assert.deepEqual(calls[0].args.slice(1, 5), ['--port', '12345', '--bind', '0.0.0.0'])
  calls[0].child.stderr.write('listen EADDRINUSE: address already in use\n')
  calls[0].child.exit(1)
  await nextTurn()
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1].args.slice(1, 5), ['--port', '0', '--bind', '0.0.0.0'])
  calls[1].child.stderr.write('second failure: address already in use\n')
  calls[1].child.exit(1)
  await finished
  assert.equal(manager.getStatus().state, 'error')
  assert.match(manager.getStatus().error ?? '', /second failure/)
  assert.equal(calls.length, 2)
})

test('stop waits for graceful child exit and clears the active readiness', async (t) => {
  const { manager, calls } = setup(t)
  const starting = manager.start()
  await nextTurn()
  const child = calls[0].child
  child.stdout.write(JSON.stringify(ready) + '\n')
  await starting
  child.kill = (signal = 'SIGTERM') => {
    child.signals.push(signal)
    return true
  }
  const stopping = manager.stop()
  assert.equal(manager.stop(), stopping)
  await nextTurn()
  assert.deepEqual(child.signals, ['SIGTERM'])
  assert.equal(manager.getStatus().pid, 101)
  child.exit(null, 'SIGTERM')
  await stopping
  assert.equal(manager.getStatus().state, 'stopped')
  assert.equal(manager.getStatus().pid, null)
  assert.equal(manager.getReadyPayload(), null)
})

test('a readiness timeout reaps the child and preserves only safe stderr diagnostics', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { manager, calls } = setup(t, {}, { readyTimeoutMs: 100 })
  const starting = manager.start()
  const failed = assert.rejects(starting, /Timed out.*permission denied/)
  await nextTurn()
  const child = calls[0].child
  child.stderr.write('permission denied\nPairing URL: invalid-fixture-link\n')
  t.mock.timers.tick(100)
  await failed
  assert.deepEqual(child.signals, ['SIGTERM'])
  assert.equal(manager.getStatus().state, 'error')
  assert.doesNotMatch(manager.getStatus().error ?? '', /invalid-fixture-link/)
  assert.equal(manager.getReadyPayload(), null)
})

test('stop cancels a queued start and escalates an unresponsive child to SIGKILL', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { manager, calls } = setup(t, {}, { stopTimeoutMs: 50 })
  const cancelled = assert.rejects(manager.start(), /startup was stopped/)
  await manager.stop()
  await cancelled
  assert.equal(calls.length, 0)

  const starting = assert.rejects(manager.start(), /startup was stopped/)
  await nextTurn()
  const { child } = calls[0]
  const kill = child.kill.bind(child)
  child.kill = (signal = 'SIGTERM') => {
    if (signal === 'SIGKILL') return kill(signal)
    child.signals.push(signal)
    return true
  }
  const stopping = manager.stop()
  await nextTurn()
  assert.deepEqual(child.signals, ['SIGTERM'])
  t.mock.timers.tick(50)
  await stopping
  await starting
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL'])
  assert.equal(manager.getStatus().state, 'stopped')
})

test('runtime crashes retry with exponential backoff and respect the restart limit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { manager, calls } = setup(t, {}, { maxAutoRestarts: 2 })
  const starting = manager.start()
  await nextTurn()
  calls[0].child.stdout.write(JSON.stringify(ready) + '\n')
  await starting
  calls[0].child.exit(1)
  assert.equal(manager.getStatus().state, 'error')
  assert.equal(manager.getReadyPayload(), null)
  t.mock.timers.tick(999)
  await nextTurn()
  assert.equal(calls.length, 1)
  t.mock.timers.tick(1)
  await nextTurn()
  assert.equal(calls.length, 2)
  calls[1].child.exit(1)
  await nextTurn()
  t.mock.timers.tick(1999)
  await nextTurn()
  assert.equal(calls.length, 2)
  t.mock.timers.tick(1)
  await nextTurn()
  assert.equal(calls.length, 3)
  calls[2].child.stdout.write(JSON.stringify(ready) + '\n')
  await manager.start()
  calls[2].child.exit(1)
  t.mock.timers.tick(10_000)
  await nextTurn()
  assert.equal(calls.length, 3)

  const restarted = manager.restart()
  await nextTurn()
  calls[3].child.stdout.write(JSON.stringify(ready) + '\n')
  assert.equal((await restarted).state, 'running')
  calls[3].child.exit(1)
  t.mock.timers.tick(1000)
  await nextTurn()
  assert.equal(calls.length, 5)
  await manager.stop()
})

test('mobile pairing uses the isolated CLI profile and reads the upstream success envelope', async (t) => {
  const { manager, calls, dataDir } = setup(t, {
    allowRelay: true,
    pairingAddress: 'default.example.test'
  })
  const starting = manager.start()
  await nextTurn()
  calls[0].child.stdout.write(JSON.stringify(ready) + '\n')
  await starting
  const request = manager.createMobilePairing({ address: 'phone.example.test' })
  const cli = calls[1]
  assert.equal(cli.command, runtime.orcaCliPath)
  assert.deepEqual(cli.args, ['pair', '--mobile', '--json', '--relay', '--address', 'phone.example.test'])
  assert.equal(cli.options.env?.ORCA_USER_DATA, dataDir)
  assert.equal(cli.options.env?.ORCA_USER_DATA_PATH, dataDir)
  const endpoint = 'ws://192.0.2.20:16768'
  const pairingUrl = new URL('/mobile-offer', 'https://example.test').href
  cli.child.stdout.write(JSON.stringify({
    ok: true,
    result: { available: true, pairingUrl, endpoint, qr: null, connectionMode: 'automatic' },
    _meta: { runtimeId: ready.runtimeId }
  }, null, 2))
  cli.child.exit(0)
  assert.deepEqual(await request, { ok: true, url: pairingUrl, endpoint, qr: null, relay: true })
  await manager.stop()
})

test('mobile pairing honors an explicit relay opt-out and returns CLI failures', async (t) => {
  const { manager, calls } = setup(t, {
    allowRelay: true, pairingAddress: 'configured.example.test'
  })
  assert.match((await manager.createMobilePairing()).error ?? '', /not running/)
  assert.equal(calls.length, 0)
  const starting = manager.start()
  await nextTurn()
  calls[0].child.stdout.write(JSON.stringify(ready) + '\n')
  await starting

  let request = manager.createMobilePairing({ relay: false })
  assert.deepEqual(calls[1].args, ['pair', '--mobile', '--json', '--address', 'configured.example.test'])
  calls[1].child.stdout.write(JSON.stringify({
    ok: true, result: { available: false, reason: 'disabled', guidance: 'Enable local mobile access.' }
  }))
  calls[1].child.exit(1)
  assert.deepEqual(await request, { ok: false, error: 'Enable local mobile access.' })

  request = manager.createMobilePairing()
  calls[2].child.emit('error', new Error('spawn failed'))
  assert.deepEqual(await request, { ok: false, error: 'spawn failed' })

  request = manager.createMobilePairing()
  calls[3].child.stdout.write(JSON.stringify({
    ok: false,
    error: { message: 'CLI rejected the offer.' },
    result: { available: true, pairingUrl: 'https://example.test/fixture', endpoint: null }
  }))
  calls[3].child.exit(0)
  assert.deepEqual(await request, { ok: false, error: 'CLI rejected the offer.' })
  await manager.stop()
})
