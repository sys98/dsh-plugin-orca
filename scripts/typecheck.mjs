import { readdirSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function resolveBun() {
  const candidates = [process.env.BUN_BIN, join(homedir(), '.bun', 'bin', 'bun'), 'bun'].filter(Boolean)
  for (const bin of candidates) {
    const check = spawnSync(bin, ['--version'], { encoding: 'utf8' })
    if (check.status === 0) return bin
  }
  throw new Error('Could not find bun executable')
}

function collectFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) collectFiles(full, out)
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full)
  }
  return out
}

const bunBin = resolveBun()
const srcDir = join(root, 'src')
const files = collectFiles(srcDir)

for (const file of files) {
  const isClient = file.includes(`${join('src', 'client')}`)
  const res = spawnSync(
    bunBin,
    [
      'build',
      file,
      isClient ? '--target=browser' : '--target=node',
      '--format=esm',
      '--external',
      '*'
    ],
    { cwd: root, encoding: 'utf8' }
  )
  if (res.status !== 0) {
    console.error(`[typecheck/syntax] failed for ${file}:\n${res.stderr}`)
    process.exit(1)
  }
}

console.log(`[typecheck/syntax] parsed ${files.length} TypeScript/TSX files cleanly`)
