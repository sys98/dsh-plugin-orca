import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import {
  DEFAULT_PLUGIN_CONFIG,
  ROUTE_PREFIX,
  WS_PROXY_PATH,
  type MobilePairingResult,
  type OrcadReadyPayload,
  type OrcaHostPluginConfig,
  type OrcaHostStatusSnapshot,
  type ResolvedOrcaRuntime
} from './contracts.ts'
import { expandHomePath, resolveOrcaRuntime } from './runtime-resolver.ts'

export interface OrcadManagerDeps {
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess
  resolveRuntime?: typeof resolveOrcaRuntime
  homeDir?: string
  logger?: { warn?: (message: string) => void }
  now?: () => number
  readyTimeoutMs?: number
  stopTimeoutMs?: number
  maxAutoRestarts?: number
}

export function buildScrubbedOrcaEnv(baseEnv: NodeJS.ProcessEnv, dataDir: string): NodeJS.ProcessEnv {
  const env = { ...baseEnv }
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith('ORCA_')) delete env[key]
  }
  env.ORCA_USER_DATA = dataDir
  return env
}

function parseJson(input: string): unknown {
  try {
    return JSON.parse(input)
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isReadyPayload(value: unknown): value is OrcadReadyPayload {
  return isRecord(value) && value.type === 'orca_server_ready' &&
    typeof value.runtimeId === 'string' && value.runtimeId.length > 0 &&
    (typeof value.boundEndpoint === 'string' || value.boundEndpoint === null) &&
    (typeof value.advertisedEndpoint === 'string' || value.advertisedEndpoint === null) &&
    isRecord(value.pairing) && typeof value.pairing.available === 'boolean'
}

function publicWebUrl(payload: OrcadReadyPayload): string | null {
  if (!payload.pairing.available || typeof payload.pairing.webClientUrl !== 'string') return null
  const url = URL.parse(payload.pairing.webClientUrl)
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return null
  return url.origin + url.pathname
}

function terminalDaemonHealthy(payload: OrcadReadyPayload): boolean | null {
  const daemon = payload.health?.terminalDaemon
  if (!daemon) return null
  if ((daemon.state && daemon.state !== 'live') || daemon.ownsFreshSessions === false) return false
  return typeof daemon.selfTest?.ok === 'boolean'
    ? daemon.selfTest.ok
    : daemon.state === 'live' ? true : null
}

function stderrSummary(stderr: string): string {
  return stderr
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .split(/\r?\n/)
    .filter((line) => !/pairing url|pairing qr|web client url|(?:auth|device|access)[_-]?token/i.test(line))
    .join(' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/(?:https?|wss?|orca):\/\/\S+/gi, '[URL redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(-500)
}

function captureTail(stream: ChildProcess['stderr'], limit: number): () => string {
  let tail = ''
  stream?.setEncoding('utf8').on('data', (chunk: string) => {
    tail = (tail + chunk).slice(-limit)
  })
  return () => tail
}

class OrcadExitError extends Error {
  portInUse: boolean

  constructor(code: number | null, signal: NodeJS.Signals | null, stderr: string) {
    const summary = stderrSummary(stderr)
    super(`Orcad exited (${signal ?? `code ${code}`})${summary ? `: ${summary}` : ''}`)
    this.portInUse = /EADDRINUSE|already in use/i.test(stderr)
  }
}

interface ManagedChild {
  child: ChildProcess
  exited: Promise<void>
}

export class OrcadManager {
  private readonly config: OrcaHostPluginConfig
  private readonly deps: OrcadManagerDeps
  private readonly dataDir: string
  private readonly listeners = new Set<(status: OrcaHostStatusSnapshot) => void>()
  private status: OrcaHostStatusSnapshot
  private ready: OrcadReadyPayload | null = null
  private runtime: ResolvedOrcaRuntime | null = null
  private starting: Promise<OrcaHostStatusSnapshot> | null = null
  private startup: AbortController | null = null
  private stopping: Promise<void> | null = null
  private active: ManagedChild | null = null
  private restartTimer: ReturnType<typeof setTimeout> | undefined
  private restartAttempts = 0

  constructor(config: Partial<OrcaHostPluginConfig>, deps: OrcadManagerDeps = {}) {
    this.deps = deps
    this.config = { ...DEFAULT_PLUGIN_CONFIG, ...config }
    this.dataDir = resolve(expandHomePath(
      this.config.dataDir?.trim() ? this.config.dataDir : DEFAULT_PLUGIN_CONFIG.dataDir,
      deps.homeDir
    ))
    this.status = this.snapshot('stopped')
  }

  getStatus(): OrcaHostStatusSnapshot {
    return this.status
  }

  getReadyPayload(): OrcadReadyPayload | null {
    return this.ready
  }

  onStatusChange(listener: (status: OrcaHostStatusSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  start(): Promise<OrcaHostStatusSnapshot> {
    if (this.stopping) return this.stopping.then(() => this.start())
    if (this.starting) return this.starting
    if (this.status.state === 'running') return Promise.resolve(this.status)
    this.cancelRestart()
    const startup = new AbortController()
    this.startup = startup
    this.starting = Promise.resolve().then(async () => {
      const { signal } = startup
      try {
        signal.throwIfAborted()
        if (this.active) throw new Error('The previous orcad process has not exited.')
        mkdirSync(this.dataDir, { recursive: true, mode: 0o700 })
        const runtime = (this.deps.resolveRuntime ?? resolveOrcaRuntime)(this.config, {
          homeDir: this.deps.homeDir
        })
        try {
          return await this.launch(runtime, this.config.port, signal)
        } catch (error) {
          signal.throwIfAborted()
          if (this.config.port === 0 || !(error instanceof OrcadExitError) || !error.portInUse) {
            throw error
          }
          return await this.launch(runtime, 0, signal)
        }
      } catch (error) {
        if (!this.stopping) {
          if (this.active) {
            try {
              await this.terminate(this.active)
            } catch {
              this.deps.logger?.warn?.('Could not reap orcad after a startup failure.')
            }
          }
          this.setStatus({ ...this.snapshot('error'), error: error instanceof Error ? error.message : String(error) })
        }
        throw error
      }
    }).finally(() => {
      this.startup = null
      this.starting = null
    })
    this.setStatus(this.snapshot('starting'))
    return this.starting
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping
    this.cancelRestart()
    this.stopping = Promise.resolve().then(async () => {
      await this.starting?.catch(() => undefined)
      try {
        if (this.active) await this.terminate(this.active)
      } catch (error) {
        this.ready = null
        this.runtime = null
        this.setStatus({
          ...this.snapshot('error'),
          pid: this.active?.child.pid ?? null,
          error: error instanceof Error ? error.message : String(error)
        })
        throw error
      }
      this.ready = null
      this.runtime = null
      this.setStatus(this.snapshot('stopped'))
    }).finally(() => {
      this.stopping = null
    })
    this.startup?.abort(new Error('Orcad startup was stopped.'))
    return this.stopping
  }

  async restart(): Promise<OrcaHostStatusSnapshot> {
    await this.stop()
    this.restartAttempts = 0
    return this.start()
  }

  async createMobilePairing(options: { relay?: boolean; address?: string } = {}): Promise<MobilePairingResult> {
    const ready = this.ready
    const cli = this.runtime?.orcaCliPath
    if (!ready || this.status.state !== 'running' || this.stopping) {
      return { ok: false, error: 'Orcad is not running.' }
    }
    if (!cli) return { ok: false, error: 'Orca CLI is missing. Configure orcaCliPath for mobile pairing.' }

    const relay = options.relay ?? this.config.allowRelay
    const address = options.address?.trim() || this.config.pairingAddress.trim()
    const args = ['pair', '--mobile', '--json']
    if (relay) args.push('--relay')
    if (address) args.push('--address', address)

    try {
      const env = buildScrubbedOrcaEnv(process.env, this.dataDir)
      // The app CLI selects its local IPC profile with this key; orcad uses ORCA_USER_DATA.
      env.ORCA_USER_DATA_PATH = this.dataDir
      const child = (this.deps.spawn ?? spawn)(cli, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
      const stdout = captureTail(child.stdout, 65_536)
      const stderr = captureTail(child.stderr, 8192)
      const code = await new Promise<number | null>((resolve, reject) => {
        const kill = () => {
          try { child.kill('SIGKILL') } catch {}
        }
        const timer = setTimeout(() => {
          reject(new Error('Timed out waiting for the Orca pairing CLI.'))
          kill()
        }, 65_000)
        const finish = (code: number | null) => {
          clearTimeout(timer)
          resolve(code)
        }
        const fail = (error: Error) => {
          clearTimeout(timer)
          reject(error)
        }
        const pipeError = (error: Error) => {
          fail(error)
          kill()
        }
        child.on('error', fail)
        child.stdout?.on('error', pipeError)
        child.stderr?.on('error', pipeError)
        child.once('close', finish)
        child.once('exit', (code) => setImmediate(finish, code))
      })
      if (this.ready !== ready || this.stopping) {
        return { ok: false, error: 'Orcad changed while creating the mobile pairing offer.' }
      }
      const response = parseJson(stdout()) ?? parseJson(stderr())
      if (isRecord(response) && isRecord(response._meta) &&
          response._meta.runtimeId !== undefined && response._meta.runtimeId !== ready.runtimeId) {
        return { ok: false, error: 'The Orca CLI responded from a different runtime.' }
      }
      const offer = isRecord(response) && response.ok !== false && isRecord(response.result)
        ? response.result
        : response
      if (isRecord(offer)) {
        const url = offer.pairingUrl ?? offer.url
        if (code === 0 && offer.available !== false && offer.ok !== false &&
            (offer.scope === undefined || offer.scope === 'mobile') &&
            typeof url === 'string' && url.length > 0 &&
            (typeof offer.endpoint === 'string' || offer.endpoint === null)) {
          return {
            ok: true,
            url,
            endpoint: offer.endpoint ?? undefined,
            qr: typeof offer.qr === 'string' ? offer.qr : null,
            relay: typeof offer.relay === 'boolean' ? offer.relay :
              offer.connectionMode === 'automatic' || (offer.connectionMode === undefined && relay)
          }
        }
        const detail = offer.guidance ?? (isRecord(offer.error) ? offer.error.message : offer.error) ?? offer.reason
        if (typeof detail === 'string') throw new Error(detail)
      }
      throw new Error(code === 0
        ? 'The Orca pairing CLI returned an invalid offer.'
        : stderr() || `The Orca pairing CLI exited with code ${code}.`)
    } catch (error) {
      const detail = error instanceof Error ? stderrSummary(error.message) : ''
      return { ok: false, error: detail || 'Orca mobile pairing failed.' }
    }
  }

  private cancelRestart(): void {
    clearTimeout(this.restartTimer)
    this.restartTimer = undefined
  }

  private scheduleRestart(): void {
    if (this.stopping || this.restartTimer || this.active ||
        this.restartAttempts >= (this.deps.maxAutoRestarts ?? 3)) return
    const delay = 1000 * 2 ** this.restartAttempts
    this.restartAttempts += 1
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined
      void this.start().catch(() => this.scheduleRestart())
    }, delay)
  }

  private async terminate({ child, exited }: ManagedChild): Promise<void> {
    const delay = this.deps.stopTimeoutMs ?? 5000
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([exited, new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          try {
            child.kill('SIGKILL')
            timer = setTimeout(() => reject(new Error('Orcad did not exit after SIGKILL.')), delay)
          } catch (error) {
            reject(error)
          }
        }, delay)
        child.kill('SIGTERM')
      })])
    } finally {
      clearTimeout(timer)
    }
  }

  private snapshot(state: OrcaHostStatusSnapshot['state']): OrcaHostStatusSnapshot {
    return {
      state,
      dataDir: this.dataDir,
      networkMode: this.config.networkMode,
      webProxyPath: ROUTE_PREFIX,
      wsProxyPath: WS_PROXY_PATH,
      iframeSrc: null,
      pid: null,
      runtimeId: null,
      boundEndpoint: null,
      advertisedEndpoint: null,
      directWebUrl: null,
      runtimeSource: null,
      terminalDaemonHealthy: null,
      error: null,
      startedAt: null
    }
  }

  private setStatus(status: OrcaHostStatusSnapshot): void {
    this.status = status
    for (const listener of this.listeners) {
      try {
        listener(status)
      } catch {
        this.deps.logger?.warn?.('Orcad status listener failed.')
      }
    }
  }

  private launch(runtime: ResolvedOrcaRuntime, port: number, signal: AbortSignal): Promise<OrcaHostStatusSnapshot> {
    signal.throwIfAborted()
    const bindHost = this.config.networkMode === 'lan' ? '0.0.0.0' : '127.0.0.1'
    const args = [
      runtime.orcadEntryPath, '--port', String(port), '--bind', bindHost,
      '--web-client-root', runtime.webClientRoot, '--json'
    ]
    if (this.config.pairingAddress.trim()) args.push('--pairing-address', this.config.pairingAddress.trim())
    const child = (this.deps.spawn ?? spawn)(runtime.nodeExecutable, args, {
      env: buildScrubbedOrcaEnv(process.env, this.dataDir),
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let resolveExit!: () => void
    const exited = new Promise<void>((resolve) => { resolveExit = resolve })
    this.active = { child, exited }
    const stderr = captureTail(child.stderr, 8192)
    return new Promise((resolve, reject) => {
      const lines = child.stdout && createInterface({ input: child.stdout, crlfDelay: Infinity })
      let startupDone = false
      let exitObserved = false
      const cleanupStartup = () => {
        startupDone = true
        clearTimeout(timeout)
        signal.removeEventListener('abort', onAbort)
        lines?.close()
        child.stdout?.resume()
      }
      const onAbort = () => {
        cleanupStartup()
        reject(signal.reason)
      }
      const timeout = setTimeout(() => {
        cleanupStartup()
        const summary = stderrSummary(stderr())
        reject(new Error(`Timed out waiting for orcad readiness${summary ? `: ${summary}` : ''}`))
      }, this.deps.readyTimeoutMs ?? 30_000)
      signal.addEventListener('abort', onAbort, { once: true })
      lines?.on('line', (line) => {
        if (startupDone || exitObserved) return
        const payload = parseJson(line)
        if (!isReadyPayload(payload)) return
        cleanupStartup()
        this.ready = payload
        this.runtime = runtime
        this.setStatus({
          ...this.snapshot('running'),
          iframeSrc: `${ROUTE_PREFIX}/`,
          pid: child.pid ?? (typeof payload.health?.pid === 'number' ? payload.health.pid : null),
          runtimeSource: runtime.source,
          runtimeId: payload.runtimeId,
          boundEndpoint: payload.boundEndpoint,
          advertisedEndpoint: payload.advertisedEndpoint,
          directWebUrl: publicWebUrl(payload),
          terminalDaemonHealthy: terminalDaemonHealthy(payload),
          startedAt: (this.deps.now ?? Date.now)()
        })
        resolve(this.status)
      })
      const failStartup = (error: Error) => {
        if (!startupDone) {
          cleanupStartup()
          reject(error)
        }
      }
      lines?.on('error', failStartup)
      child.stderr?.on('error', failStartup)
      let exitHandled = false
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (exitHandled) return
        exitHandled = true
        this.active = null
        resolveExit()
        if (!startupDone) cleanupStartup()
        const error = new OrcadExitError(code, signal, stderr())
        if (this.ready) {
          this.ready = null
          this.runtime = null
          if (!this.stopping) {
            this.setStatus({ ...this.snapshot('error'), error: error.message })
            this.scheduleRestart()
          }
        }
        reject(error)
      }
      child.on('error', (error) => {
        failStartup(error)
        if (child.pid === undefined) onExit(null, null)
      })
      child.once('close', onExit)
      // Exit can precede the last stderr data event. Give the pipes a turn before summarizing.
      child.once('exit', (code, signal) => {
        exitObserved = true
        setImmediate(onExit, code, signal)
      })
    })
  }
}
