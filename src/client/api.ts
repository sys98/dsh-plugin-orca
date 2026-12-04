import {
  API_MOBILE_PAIR_PATH,
  API_RESTART_PATH,
  API_STATUS_PATH,
  type MobilePairingResult,
  type OrcaHostStatusSnapshot
} from '../contracts.ts'

async function requestJson<T>(fetchImpl: typeof fetch, path: string, options: RequestInit): Promise<T> {
  const response = await fetchImpl(path, { ...options, credentials: 'same-origin' })
  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null)
    const detail = payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
      ? payload.error
      : response.statusText
    throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`)
  }
  return response.json()
}

export function fetchOrcaStatus(fetchImpl: typeof fetch = fetch): Promise<OrcaHostStatusSnapshot> {
  return requestJson(fetchImpl, API_STATUS_PATH, { method: 'GET' })
}

export function restartOrcaHost(fetchImpl: typeof fetch = fetch): Promise<OrcaHostStatusSnapshot> {
  return requestJson(fetchImpl, API_RESTART_PATH, { method: 'POST' })
}

export function requestMobilePairing(
  options?: { relay?: boolean; address?: string },
  fetchImpl: typeof fetch = fetch
): Promise<MobilePairingResult> {
  return requestJson(fetchImpl, API_MOBILE_PAIR_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options ?? {})
  })
}
