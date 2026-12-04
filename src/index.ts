import { normalizePluginConfig } from './config.ts'
import { PLUGIN_ID, type OrcaHostPluginConfig } from './contracts.ts'
import { OrcadManager } from './orcad-manager.ts'
import { registerOrcaTools, type OrcaToolsContext } from './tools.ts'
import { registerOrcaWebProxy, type OrcaWebProxyDeps } from './web-proxy.ts'

export const name = PLUGIN_ID
export const inject = { optional: ['webServer', 'connection', 'tools', 'logger'] }

export const Config = Object.assign(normalizePluginConfig, {
  '~standard': {
    version: 1 as const,
    vendor: PLUGIN_ID,
    validate(raw: unknown) {
      try {
        return { value: normalizePluginConfig(raw as Partial<OrcaHostPluginConfig> | undefined) }
      } catch (error) {
        return { issues: [{ message: error instanceof Error ? error.message : String(error) }] }
      }
    }
  }
})

type Dispose = () => void | Promise<void>

interface HostContext extends OrcaToolsContext {
  webServer?: OrcaWebProxyDeps['webServer']
  connection?: OrcaWebProxyDeps['connection']
  logger?: OrcaWebProxyDeps['logger']
  get?<K extends 'connection' | 'logger'>(name: K): HostContext[K]
  provide?(name: 'orcaHost', manager: OrcadManager): void
  inject?(services: string[], setup: (scope?: HostContext) => void | Dispose): void
  effect?(setup: () => Dispose, label?: string): void
  on?(event: 'dispose', dispose: Dispose): void
}

function own(scope: HostContext, dispose: Dispose, label: string): void | Dispose {
  if (scope.effect) scope.effect(() => dispose, label)
  else if (scope.on) scope.on('dispose', dispose)
  else return dispose
}

export function apply(ctx: HostContext, rawConfig?: Partial<OrcaHostPluginConfig>): void | Dispose {
  const config = normalizePluginConfig(rawConfig)
  const logger = ctx.get?.('logger') ?? ctx.logger
  const manager = new OrcadManager(config, { logger })
  ctx.provide?.('orcaHost', manager)
  let unloading = false
  let restarting: ReturnType<OrcadManager['restart']> | undefined
  const dispose = own(ctx, async () => {
    unloading = true
    const interruptRestart = restarting !== undefined
    await manager.stop()
    // A restart already waiting on this stop can begin a new startup as it settles.
    if (interruptRestart) await manager.stop()
  }, 'orca-host: runtime')

  const getConnection = () => ctx.get ? ctx.get('connection') : ctx.connection
  const attachProxy = (scope: HostContext) => {
    const { webServer } = scope
    if (!webServer) return
    const unregister = registerOrcaWebProxy({
      webServer, logger,
      manager: {
        getStatus: () => manager.getStatus(),
        getReadyPayload: () => manager.getReadyPayload(),
        createMobilePairing: (options) => manager.createMobilePairing(options),
        restart() {
          if (unloading) return Promise.resolve(manager.getStatus())
          return restarting ??= manager.restart().finally(() => { restarting = undefined })
        }
      },
      connection: {
        get authorizeIndex() {
          const connection = getConnection()
          return connection?.authorizeIndex?.bind(connection)
        },
        get requestRejection() {
          const connection = getConnection()
          return connection?.requestRejection?.bind(connection)
        }
      }
    })
    return own(scope, unregister, 'orca-host: web proxy')
  }
  const attachTools = (scope: HostContext) => {
    if (!scope.tools?.register) return
    return own(scope, registerOrcaTools(scope, manager), 'orca-host: Agent tools')
  }

  // Native Cordis needs child scopes to track optional services through reloads.
  if (ctx.inject && (ctx.get || !ctx.webServer)) ctx.inject(['webServer'], (scope = ctx) => attachProxy(scope))
  else attachProxy(ctx)
  if (ctx.inject && (ctx.get || !ctx.tools)) ctx.inject(['tools'], (scope = ctx) => attachTools(scope))
  else attachTools(ctx)

  if (config.autoStart) {
    void manager.start().catch((error) => logger?.error?.('Orca runtime startup failed', error))
  }
  return dispose
}

// Cordis 4.0.5 treats every key in object-form inject metadata as required.
export default { name, Config, apply }
