import { DEFAULT_PLUGIN_CONFIG, type OrcaHostPluginConfig } from './contracts.ts'

export function normalizePluginConfig(raw: Partial<OrcaHostPluginConfig> = {}): OrcaHostPluginConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Orca Host configuration must be an object.')
  }

  const defaults = DEFAULT_PLUGIN_CONFIG
  const {
    runtimeSource = defaults.runtimeSource,
    networkMode = defaults.networkMode,
    port = defaults.port,
    autoStart = defaults.autoStart,
    allowRelay = defaults.allowRelay
  } = raw
  if (runtimeSource !== 'auto' && runtimeSource !== 'custom' && runtimeSource !== 'app') {
    throw new Error('runtimeSource must be auto, custom, or app.')
  }
  if (networkMode !== 'loopback' && networkMode !== 'lan') {
    throw new Error('networkMode must be loopback or lan.')
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('port must be an integer between 0 and 65535.')
  }
  if (typeof autoStart !== 'boolean') throw new Error('autoStart must be a boolean.')
  if (typeof allowRelay !== 'boolean') throw new Error('allowRelay must be a boolean.')

  const trim = (key: 'dataDir' | 'orcadDir' | 'webClientRoot' | 'orcaCliPath' | 'pairingAddress') => {
    const value = raw[key]
    if (value === undefined) return defaults[key]
    if (typeof value !== 'string') throw new Error(`${key} must be a string.`)
    return value.trim()
  }
  return {
    runtimeSource, networkMode, port, autoStart, allowRelay,
    dataDir: trim('dataDir') || defaults.dataDir,
    orcadDir: trim('orcadDir'),
    webClientRoot: trim('webClientRoot'),
    orcaCliPath: trim('orcaCliPath'),
    pairingAddress: trim('pairingAddress')
  }
}
