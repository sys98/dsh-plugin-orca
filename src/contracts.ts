export const PLUGIN_ID = 'dsh-plugin-orca-host'
export const PANEL_ID = 'orca-workbench'
export const ROUTE_PREFIX = '/orca-host'
export const WS_PROXY_PATH = `${ROUTE_PREFIX}/ws`
export const API_STATUS_PATH = `${ROUTE_PREFIX}/api/status`
export const API_MOBILE_PAIR_PATH = `${ROUTE_PREFIX}/api/mobile-pair`
export const API_RESTART_PATH = `${ROUTE_PREFIX}/api/restart`

export type RuntimeSourceMode = 'auto' | 'custom' | 'app'
export type NetworkMode = 'loopback' | 'lan'

export interface OrcaHostPluginConfig {
  runtimeSource: RuntimeSourceMode
  orcadDir: string
  webClientRoot: string
  orcaCliPath: string
  dataDir: string
  port: number
  networkMode: NetworkMode
  pairingAddress: string
  autoStart: boolean
  allowRelay: boolean
}

export const DEFAULT_PLUGIN_CONFIG: OrcaHostPluginConfig = {
  runtimeSource: 'auto',
  orcadDir: '',
  webClientRoot: '',
  orcaCliPath: '',
  dataDir: '~/.dsh/plugin-data/orca-host',
  port: 16768,
  networkMode: 'lan',
  pairingAddress: '',
  autoStart: true,
  allowRelay: false
}

export interface ResolvedOrcaRuntime {
  source: 'custom' | 'app'
  nodeExecutable: string
  orcadEntryPath: string
  webClientRoot: string
  mobileWebRoot: string | null
  orcaCliPath: string | null
  artifactVersion: string | null
}

export interface OrcadReadyPayload {
  type: 'orca_server_ready'
  schemaVersion: number
  runtimeId: string
  endpoint: string | null
  boundEndpoint: string | null
  advertisedEndpoint: string | null
  pairing:
    | {
        available: true
        url: string
        endpoint: string
        deviceId: string
        webClientUrl: string | null
        scope: 'runtime' | 'mobile'
        qr: string | null
      }
    | {
        available: false
        reason: string
        guidance: string
      }
  health?: {
    buildHash?: string
    buildVersion?: string
    nodeVersion?: string
    pid?: number
    terminalDaemon?: {
      state?: string
      ownsFreshSessions?: boolean
      selfTest?: { ok?: boolean; verdict?: string }
    }
  }
}

export type OrcadLifecycleState = 'stopped' | 'starting' | 'running' | 'error'

export interface OrcaHostStatusSnapshot {
  state: OrcadLifecycleState
  pid: number | null
  runtimeId: string | null
  boundEndpoint: string | null
  advertisedEndpoint: string | null
  dataDir: string
  networkMode: NetworkMode
  webProxyPath: string
  wsProxyPath: string
  iframeSrc: string | null
  directWebUrl: string | null
  runtimeSource: ResolvedOrcaRuntime['source'] | null
  terminalDaemonHealthy: boolean | null
  error: string | null
  startedAt: number | null
}

export interface MobilePairingResult {
  ok: boolean
  url?: string
  endpoint?: string
  qr?: string | null
  relay?: boolean
  error?: string
}

export interface WebPairingOfferPayload {
  v: number
  endpoint: string
  deviceToken: string
  publicKeyB64: string
  pairedDeviceId?: string
  scope?: string
  hostDescriptor?: Record<string, unknown>
}
