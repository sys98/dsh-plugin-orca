import { existsSync, readdirSync, readFileSync, statSync, type Stats } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { OrcaHostPluginConfig, ResolvedOrcaRuntime } from './contracts.ts'

export interface ResolveRuntimeEnv {
  platform?: NodeJS.Platform
  arch?: string
  homeDir?: string
  existsSync?: (path: string) => boolean
  readdirSync?: (path: string) => string[]
  readFileSync?: (path: string, encoding: 'utf8') => string
  statSync?: (path: string) => Pick<Stats, 'isFile' | 'isDirectory' | 'mtimeMs'> | undefined
}

export function expandHomePath(inputPath: string, homeDir = homedir()): string {
  if (inputPath === '~') return homeDir
  return inputPath.startsWith('~/') ? join(homeDir, inputPath.slice(2)) : inputPath
}

export function resolveOrcaRuntime(
  config: OrcaHostPluginConfig,
  {
    platform = process.platform,
    arch = process.arch,
    homeDir = homedir(),
    existsSync: exists = existsSync,
    readdirSync: readdir = readdirSync,
    readFileSync: read = readFileSync,
    statSync: stat = (path) => statSync(path, { throwIfNoEntry: false })
  }: ResolveRuntimeEnv = {}
): ResolvedOrcaRuntime {
  const isFile = (path: string) => exists(path) && stat(path)?.isFile() === true
  const isDirectory = (path: string) => exists(path) && stat(path)?.isDirectory() === true
  const configuredPath = (path: string) => resolve(expandHomePath(path, homeDir))
  const cliPath = config.orcaCliPath.trim() ? configuredPath(config.orcaCliPath) : null
  const customPathsSet = Boolean(config.orcadDir.trim() && config.webClientRoot.trim())
  const custom = config.runtimeSource === 'custom' ||
    (config.runtimeSource === 'auto' && customPathsSet)
  const readDigest = (dir: string) => {
    const marker = join(dir, '.runtime-node')
    const digest = isFile(marker) ? read(marker, 'utf8').trim() : ''
    return /^[a-f0-9]{64}$/i.test(digest) ? digest : null
  }

  if (!custom) {
    if (platform !== 'darwin') {
      throw new Error(`Orca.app discovery is only available on macOS (${platform}). Set runtimeSource to 'custom' with orcadDir and webClientRoot.`)
    }
    const artifactsRoot = join(homeDir, 'Library/Application Support/orca/orcad-artifacts', `darwin-${arch}`)
    const slots = (isDirectory(artifactsRoot) ? readdir(artifactsRoot) : [])
      .filter((version) => !version.startsWith('.'))
      .map((version) => ({ version, dir: join(artifactsRoot, version) }))
      .filter(({ dir }) => isFile(join(dir, 'orcad.js')) && isFile(join(dir, '.runtime-node')))
    slots.sort((a, b) => (stat(b.dir)?.mtimeMs ?? 0) - (stat(a.dir)?.mtimeMs ?? 0) ||
      b.version.localeCompare(a.version, 'en', { numeric: true }))
    const slot = slots[0]
    if (!slot) throw new Error(`No Orca artifact containing orcad.js and .runtime-node found in ${artifactsRoot}`)
    const digest = readDigest(slot.dir)
    if (!digest) throw new Error(`Invalid Node SHA-256 in ${join(slot.dir, '.runtime-node')}`)
    const candidates = [
      join(artifactsRoot, 'runtimes', `node-${digest}`, 'bin/node'),
      join(dirname(artifactsRoot), 'node', digest, 'node')
    ]
    const nodeExecutable = candidates.find(isFile)
    if (!nodeExecutable) throw new Error(`Missing pinned Node executable. Checked ${candidates.join(', ')}`)

    const apps = ['/Applications/Orca.app', join(homeDir, 'Applications/Orca.app')]
    const indexes = apps.map((app) =>
      join(app, 'Contents/Resources/app.asar.unpacked/out/renderer/web-index.html'))
    const index = indexes.findIndex(isFile)
    if (index === -1) throw new Error(`Missing Orca web client index. Checked ${indexes.join(', ')}`)
    const webClientRoot = dirname(indexes[index])
    const mobileWebRoot = join(dirname(webClientRoot), 'mobile-web')
    const appCliPath = cliPath ?? join(apps[index], 'Contents/Resources/bin/orca')
    return {
      source: 'app',
      artifactVersion: slot.version,
      nodeExecutable,
      orcadEntryPath: join(slot.dir, 'orcad.js'),
      webClientRoot,
      mobileWebRoot: isDirectory(mobileWebRoot) ? mobileWebRoot : null,
      orcaCliPath: isFile(appCliPath) ? appCliPath : null
    }
  }

  if (!customPathsSet) {
    throw new Error('Set both orcadDir (containing orcad.js) and webClientRoot (containing web-index.html).')
  }
  const orcadEntryPath = join(configuredPath(config.orcadDir), 'orcad.js')
  const webClientRoot = configuredPath(config.webClientRoot)
  const webIndex = join(webClientRoot, 'web-index.html')
  if (!isFile(orcadEntryPath)) throw new Error(`Missing orcad entry: ${orcadEntryPath}`)
  if (!isFile(webIndex)) throw new Error(`Missing Orca web client index: ${webIndex}`)
  const mobileWebRoot = join(dirname(webClientRoot), 'mobile-web')
  const digest = readDigest(dirname(orcadEntryPath))
  const pinnedNode = digest
    ? join(dirname(dirname(orcadEntryPath)), 'runtimes', `node-${digest}`,
      platform === 'win32' ? 'node.exe' : 'bin/node')
    : null
  return {
    source: 'custom',
    nodeExecutable: pinnedNode && isFile(pinnedNode) ? pinnedNode : process.execPath,
    orcadEntryPath,
    webClientRoot,
    mobileWebRoot: isDirectory(mobileWebRoot) ? mobileWebRoot : null,
    orcaCliPath: cliPath && isFile(cliPath) ? cliPath : null,
    artifactVersion: null
  }
}
