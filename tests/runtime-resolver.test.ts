import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { DEFAULT_PLUGIN_CONFIG } from '../src/contracts.ts'
import { expandHomePath, resolveOrcaRuntime } from '../src/runtime-resolver.ts'

function fixture(t: TestContext) {
  const homeDir = mkdtempSync(join(tmpdir(), 'orca-runtime-test-'))
  t.after(() => rmSync(homeDir, { recursive: true, force: true }))
  function file(relative: string, content = '') {
    const path = join(homeDir, relative)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
    return path
  }
  return { homeDir, file }
}

test('expands only the current user home shortcut', () => {
  const home = join(process.cwd(), 'fixture-home')
  assert.equal(expandHomePath('~', home), home)
  assert.equal(expandHomePath('~/Orca Build', home), join(home, 'Orca Build'))
  assert.equal(expandHomePath('~other/build', home), '~other/build')
})

test('app mode chooses the newest complete macOS artifact with its pinned Node', (t) => {
  const { homeDir, file } = fixture(t)
  const artifacts = 'Library/Application Support/orca/orcad-artifacts/darwin-arm64'
  const digest = 'b'.repeat(64)
  file(`${artifacts}/1.10.0/orcad.js`)
  file(`${artifacts}/1.10.0/.runtime-node`, digest)
  const orcadEntryPath = file(`${artifacts}/1.9.0/orcad.js`)
  file(`${artifacts}/1.9.0/.runtime-node`, digest)
  file(`${artifacts}/9.0.0/orcad.js`)
  file(`${artifacts}/.staging-current/orcad.js`)
  file(`${artifacts}/.staging-current/.runtime-node`, digest)
  utimesSync(join(homeDir, artifacts, '1.10.0'), 1, 1)
  utimesSync(join(homeDir, artifacts, '1.9.0'), 2, 2)
  const nodeExecutable = file(`${artifacts}/runtimes/node-${digest}/bin/node`)
  const resources = 'Applications/Orca.app/Contents/Resources'
  const out = `${resources}/app.asar.unpacked/out`
  file(`${out}/renderer/web-index.html`)
  file(`${out}/mobile-web/index.html`)
  const orcaCliPath = file(`${resources}/bin/orca`)
  const env = {
    platform: 'darwin' as const,
    arch: 'arm64',
    homeDir,
    existsSync: (path: string) => path.startsWith(homeDir + '/') && existsSync(path)
  }

  assert.deepEqual(resolveOrcaRuntime({
    ...DEFAULT_PLUGIN_CONFIG,
    runtimeSource: 'app'
  }, env), {
    source: 'app',
    artifactVersion: '1.9.0',
    nodeExecutable,
    orcadEntryPath,
    orcaCliPath,
    webClientRoot: join(homeDir, out, 'renderer'),
    mobileWebRoot: join(homeDir, out, 'mobile-web')
  })
  assert.equal(resolveOrcaRuntime({ ...DEFAULT_PLUGIN_CONFIG, orcadDir: '/unused' }, env).source, 'app')
  rmSync(nodeExecutable)
  const legacyNode = file(`Library/Application Support/orca/orcad-artifacts/node/${digest}/node`)
  assert.equal(resolveOrcaRuntime(DEFAULT_PLUGIN_CONFIG, env).nodeExecutable, legacyNode)
})

test('auto prefers a complete custom configuration and its pinned Windows Node', (t) => {
  const { homeDir, file } = fixture(t)
  const digest = 'a'.repeat(64)
  file('custom/orcad/orcad.js')
  file('custom/orcad/.runtime-node', `${digest}\n`)
  file('custom/web/web-index.html')
  const pinnedNode = file(`custom/runtimes/node-${digest}/node.exe`)
  const runtime = resolveOrcaRuntime({
    ...DEFAULT_PLUGIN_CONFIG,
    orcadDir: '~/custom/orcad',
    webClientRoot: '~/custom/web'
  }, { platform: 'win32', homeDir })
  assert.equal(runtime.source, 'custom')
  assert.equal(runtime.nodeExecutable, pinnedNode)
})

test('custom mode resolves the requested build and uses host Node without a pin', (t) => {
  const { homeDir, file } = fixture(t)
  const orcadEntryPath = file('build/orcad/orcad.js')
  file('build/out/renderer/web-index.html')
  file('build/out/mobile-web/index.html')
  const orcaCliPath = file('build/bin/orca')

  assert.deepEqual(
    resolveOrcaRuntime({
      ...DEFAULT_PLUGIN_CONFIG,
      runtimeSource: 'custom',
      orcadDir: '~/build/orcad',
      webClientRoot: '~/build/out/renderer',
      orcaCliPath: '~/build/bin/orca'
    }, { homeDir }),
    {
      source: 'custom',
      nodeExecutable: process.execPath,
      orcadEntryPath,
      webClientRoot: join(homeDir, 'build/out/renderer'),
      mobileWebRoot: join(homeDir, 'build/out/mobile-web'),
      orcaCliPath,
      artifactVersion: null
    }
  )
})

test('custom reports the exact missing web index and app mode guides non-macOS users', (t) => {
  const { homeDir, file } = fixture(t)
  file('custom/orcad.js')
  const custom = {
    ...DEFAULT_PLUGIN_CONFIG,
    runtimeSource: 'custom' as const,
    orcadDir: '~/custom',
    webClientRoot: '~/web'
  }
  assert.throws(() => resolveOrcaRuntime(custom, { homeDir }), {
    message: `Missing Orca web client index: ${join(homeDir, 'web/web-index.html')}`
  })
  assert.throws(() => resolveOrcaRuntime(DEFAULT_PLUGIN_CONFIG, { homeDir, platform: 'linux' }),
    /runtimeSource to 'custom' with orcadDir and webClientRoot/)
})
