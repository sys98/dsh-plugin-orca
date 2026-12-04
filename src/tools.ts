import type { OrcadManager } from './orcad-manager.ts'

type FieldType = 'string' | 'boolean' | 'null'
type ToolObjectSchema = {
  type: 'object'
  properties: Record<string, { type?: FieldType; oneOf?: { type: FieldType }[]; description?: string }>
  required?: string[]
  additionalProperties: false
}

export interface OrcaToolDefinition {
  name: string
  description: string
  parameters: ToolObjectSchema
  output: {
    schema: ToolObjectSchema
    render(args: unknown, value: unknown): { type: 'text'; text: string }[]
  }
  execute(args?: unknown): Promise<object>
}

export interface OrcaToolsContext {
  tools?: { register?(definition: OrcaToolDefinition): () => void }
}

function renderJson(_args: unknown, value: unknown): { type: 'text'; text: string }[] {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

export function registerOrcaTools(
  ctx: OrcaToolsContext,
  manager: Pick<OrcadManager, 'getStatus' | 'createMobilePairing'>
): () => void {
  const tools = ctx.tools
  if (!tools?.register) return () => {}

  const unregisterStatus = tools.register({
    name: 'orca_status',
    description: 'Get the Orca runtime state, endpoint, and terminal daemon health.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          state: { type: 'string' }, runtimeId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          boundEndpoint: { oneOf: [{ type: 'string' }, { type: 'null' }] }, networkMode: { type: 'string' },
          webProxyPath: { type: 'string' }, terminalDaemonHealthy: { oneOf: [{ type: 'boolean' }, { type: 'null' }] },
          error: { oneOf: [{ type: 'string' }, { type: 'null' }] }
        },
        required: ['state', 'runtimeId', 'boundEndpoint', 'networkMode', 'webProxyPath', 'terminalDaemonHealthy', 'error']
      },
      render: renderJson
    },
    async execute() {
      const { state, runtimeId, boundEndpoint, networkMode, webProxyPath, terminalDaemonHealthy, error } = manager.getStatus()
      return { state, runtimeId, boundEndpoint, networkMode, webProxyPath, terminalDaemonHealthy, error }
    }
  })

  try {
    const unregisterPair = tools.register({
      name: 'orca_mobile_pair',
      description: 'Create an Orca mobile pairing offer. Share the pairing URL and QR only with the intended user.',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          relay: { type: 'boolean', description: 'Request relay pairing.' },
          address: { type: 'string', description: 'Override the advertised pairing address.' }
        }
      },
      output: {
        schema: {
          type: 'object', additionalProperties: false, required: ['ok'],
          properties: {
            ok: { type: 'boolean' }, endpoint: { type: 'string' }, url: { type: 'string' },
            qr: { oneOf: [{ type: 'string' }, { type: 'null' }] }, relay: { type: 'boolean' }, error: { type: 'string' }
          }
        },
        render: renderJson
      },
      async execute(args: unknown = {}) {
        if (!args || typeof args !== 'object' || Array.isArray(args) ||
            Object.keys(args).some((key) => key !== 'relay' && key !== 'address')) {
          throw new Error('Expected a mobile pairing object with optional relay and address fields.')
        }
        const { relay, address } = args as Record<string, unknown>
        if (relay !== undefined && typeof relay !== 'boolean') throw new Error('relay must be a boolean.')
        if (address !== undefined && typeof address !== 'string') throw new Error('address must be a string.')

        const result = await manager.createMobilePairing({ relay, address })
        // DSH rejects undefined properties in canonical JSON tool results.
        return Object.fromEntries(Object.entries(result).filter(([, value]) => value !== undefined))
      }
    })
    return () => {
      try { unregisterPair() } finally { unregisterStatus() }
    }
  } catch (error) {
    unregisterStatus()
    throw error
  }
}
