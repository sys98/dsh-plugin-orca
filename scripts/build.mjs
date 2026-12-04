import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const libDir = join(root, 'lib')

function resolveBun() {
  const candidates = [
    process.env.BUN_BIN,
    join(homedir(), '.bun', 'bin', 'bun'),
    'bun'
  ].filter(Boolean)
  for (const bin of candidates) {
    const check = spawnSync(bin, ['--version'], { encoding: 'utf8' })
    if (check.status === 0) return bin
  }
  throw new Error('Could not find bun executable for bundling')
}

function runBunBuild(bunBin, args) {
  const res = spawnSync(bunBin, ['build', ...args], {
    cwd: root,
    encoding: 'utf8'
  })
  if (res.status !== 0) {
    throw new Error(`bun build failed:\n${res.stdout}\n${res.stderr}`)
  }
}

mkdirSync(libDir, { recursive: true })
const bunBin = resolveBun()

const hostEntry = join(root, 'src', 'index.ts')
if (existsSync(hostEntry)) {
  runBunBuild(bunBin, [
    hostEntry,
    '--target=node',
    '--format=esm',
    '--outfile',
    join(libDir, 'index.js'),
    '--external',
    '@deepseek-ai/*'
  ])
}

const clientEntry = join(root, 'src', 'client', 'index.tsx')
if (existsSync(clientEntry)) {
  const rawClientOut = join(libDir, '.client.cjs.tmp.js')
  runBunBuild(bunBin, [
    clientEntry,
    '--target=browser',
    '--format=cjs',
    '--jsx-runtime=automatic',
    '--outfile',
    rawClientOut,
    '--external',
    'react',
    '--external',
    'react-dom',
    '--external',
    'react/jsx-runtime',
    '--external',
    '@deepseek-ai/*'
  ])
  const cjsBody = readFileSync(rawClientOut, 'utf8')
  rmSync(rawClientOut, { force: true })
  const wrapped = [
    'window.__ModuleLoader__.load({',
    '  id: "dsh-plugin-orca-host",',
    '  factory: (require) => {',
    '    var module = { exports: {} };',
    '    var exports = module.exports;',
    '    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });',
    cjsBody,
    '    return module.exports;',
    '  }',
    '});',
    ''
  ].join('\n')
  writeFileSync(join(libDir, 'client.js'), wrapped, 'utf8')
}

console.log('[build] completed in', libDir)
