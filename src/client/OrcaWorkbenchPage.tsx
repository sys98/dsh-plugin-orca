import { useEffect, useState } from 'react'
import en from '../../locale/en.json'
import zh from '../../locale/zh.json'
import type { OrcadLifecycleState, OrcaHostStatusSnapshot } from '../contracts.ts'
import { fetchOrcaStatus, restartOrcaHost } from './api.ts'
import { MobilePairModal } from './MobilePairModal.tsx'

function localeDictionary(messages: typeof en, labels: Record<string, string>) {
  const dictionary: Record<string, string> = { panel: messages.panel, ...labels }
  for (const group of ['meta', 'status', 'actions'] as const) {
    for (const [key, value] of Object.entries(messages[group])) dictionary[`${group}.${key}`] = value
  }
  return dictionary
}

// DSH's locale registry looks up flat dotted keys.
export const workbenchDictionaries = {
  en: localeDictionary(en, {
    'status.webUnavailable': 'The Orca web interface is unavailable.',
    'actions.start': 'Start Orca',
    'pairing.loading': 'Creating a pairing code…',
    'pairing.error': 'Could not create a pairing code.',
    'pairing.link': 'Pairing URL',
    'pairing.qr': 'Pairing QR code',
    'pairing.copyError': 'Could not copy the pairing URL. Expand it to copy it manually.'
  }),
  zh: localeDictionary(zh, {
    'status.webUnavailable': 'Orca 网页界面暂不可用。',
    'actions.start': '启动 Orca',
    'pairing.loading': '正在生成配对码…',
    'pairing.error': '无法生成配对码。',
    'pairing.link': '配对链接',
    'pairing.qr': '配对二维码',
    'pairing.copyError': '复制失败。请展开链接并手动复制。'
  })
}

interface WorkbenchProps {
  locale?: string
  t?: (key: string) => string
}

type WorkbenchView =
  | { kind: 'loading' }
  | { kind: 'status'; status: OrcaHostStatusSnapshot }
  | { kind: 'error'; message: string }

const stateColors: Record<OrcadLifecycleState, string> = {
  running: '#46b781', starting: '#eab45a', error: '#ee727d', stopped: '#8b929f'
}

const styles = `
.orca-workbench {
  width: 100%; height: 100%; min-height: 0; display: flex; flex-direction: column;
  container-type: inline-size; font-size: 12px;
  color: var(--dsw-alias-label-primary, #e6e9f2); background: var(--dsw-alias-bg-primary, #111318);
}
.orca-workbench-toolbar {
  box-sizing: border-box; flex: 0 0 38px; display: flex; align-items: center; gap: 8px;
  padding: 0 8px; padding-inline-start: max(8px, var(--dsh-frame-leading-clearance, 0px));
  border-bottom: 1px solid var(--dsw-alias-border-primary, rgb(128 128 128 / 22%));
  overflow-x: auto; scrollbar-width: none; white-space: nowrap;
}
.orca-workbench-status, .orca-workbench-actions { display: flex; align-items: center; gap: 6px; }
.orca-workbench-actions { margin-inline-start: auto; }
.orca-workbench-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
.orca-workbench-tag { padding: 1px 5px; border-radius: 4px; color: var(--dsw-alias-label-secondary, #a7afbf); }
.orca-workbench-button {
  box-sizing: border-box; min-height: 26px; min-width: 26px; display: inline-flex;
  align-items: center; justify-content: center; gap: 5px; padding: 2px 6px;
  font: inherit; color: inherit; text-decoration: none; cursor: pointer;
  border: 1px solid var(--dsw-alias-border-primary, rgb(128 128 128 / 22%)); border-radius: 6px;
  background: var(--dsw-alias-bg-secondary, #20232b);
}
.orca-workbench-button:disabled { opacity: .5; cursor: default; }
.orca-workbench svg { flex-shrink: 0; }
.orca-workbench-body { flex: 1; min-height: 0; position: relative; }
.orca-workbench-message {
  box-sizing: border-box; height: 100%; display: grid; place-content: center; justify-items: center;
  gap: 8px; padding: 16px; text-align: center; overflow: auto; overflow-wrap: anywhere;
}
.orca-workbench-message p { margin: 0; }
@container (max-width: 650px) {
  .orca-workbench-actions span { display: none; }
}
@container (max-width: 450px) {
  .orca-workbench-status-text {
    position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden;
  }
}
`

export function OrcaWorkbenchPage({ locale, t }: WorkbenchProps = {}) {
  const [pairingOpen, setPairingOpen] = useState(false)
  const [view, setView] = useState<WorkbenchView>({ kind: 'loading' })
  const [request, setRequest] = useState<{ restart: boolean }>({ restart: false })

  useEffect(() => {
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined

    async function load(read: () => Promise<OrcaHostStatusSnapshot>) {
      try {
        const status = await read()
        if (!current) return
        setView({ kind: 'status', status })
        if (status.state === 'starting') timer = setTimeout(() => { void load(fetchOrcaStatus) }, 1500)
      } catch (error) {
        if (current) setView({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
      }
    }

    void load(request.restart ? restartOrcaHost : fetchOrcaStatus)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [request])

  function loadStatus(restart: boolean) {
    setView({ kind: 'loading' })
    setRequest({ restart })
  }

  const dictionary = locale?.toLowerCase().startsWith('zh') ? workbenchDictionaries.zh : workbenchDictionaries.en
  const translate = (key: string) => {
    const localized = t?.(key)
    return localized && localized !== key ? localized : (dictionary[key] ?? key)
  }
  const status = view.kind === 'status' ? view.status : undefined
  const state = status?.state ?? (view.kind === 'error' ? 'error' : 'starting')
  const statusText = translate(`status.${state}`)
  const iframeSrc = state === 'running' ? status?.iframeSrc : null
  const externalUrl = state === 'running' ? (status?.iframeSrc || status?.directWebUrl) : null
  const error = view.kind === 'error' ? view.message : status?.error

  return (
    <section className="orca-workbench">
      <style>{styles}</style>
      <div className="orca-workbench-toolbar">
        <div className="orca-workbench-status" role="status" title={statusText}>
          <span className="orca-workbench-dot" style={{ background: stateColors[state] }} aria-hidden="true" />
          <span className="orca-workbench-status-text">{statusText}</span>
          {typeof status?.terminalDaemonHealthy === 'boolean' && (
            <span className="orca-workbench-tag">PTY {status.terminalDaemonHealthy ? '✓' : '✕'}</span>
          )}
          {status && <span className="orca-workbench-tag">{status.networkMode === 'lan' ? 'LAN' : 'Loopback'}</span>}
        </div>
        <div className="orca-workbench-actions">
          <button type="button" className="orca-workbench-button" disabled={state !== 'running'} onClick={() => setPairingOpen(true)}
            aria-label={translate('actions.mobilePair')} title={translate('actions.mobilePair')}>
            <svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" fill="none" aria-hidden="true">
              <path d="M2.5 2.5h4v4h-4zm7 0h4v4h-4zm-7 7h4v4h-4zm7 0v4m2-4h2v2m-2 2h2" />
            </svg>
            <span>{translate('actions.mobilePair')}</span>
          </button>
          <button type="button" className="orca-workbench-button" disabled={view.kind === 'loading'} onClick={() => loadStatus(true)}
            aria-label={translate('actions.restart')} title={translate('actions.restart')}>
            <svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" fill="none" aria-hidden="true">
              <path d="M13 7a5 5 0 1 0-.7 4M13 3v4H9" />
            </svg>
            <span>{translate('actions.restart')}</span>
          </button>
          <button type="button" className="orca-workbench-button" disabled={!externalUrl}
            onClick={() => { if (externalUrl) window.open(externalUrl, '_blank', 'noopener,noreferrer') }}
            aria-label={translate('actions.openExternal')} title={translate('actions.openExternal')}>
            <svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" fill="none" aria-hidden="true">
              <path d="M8 3H3v10h10V8m-4-5h4v4m0-4L7 9" />
            </svg>
            <span>{translate('actions.openExternal')}</span>
          </button>
        </div>
      </div>
      <div className="orca-workbench-body">
        {iframeSrc ? (
          <iframe key={status?.runtimeId ?? iframeSrc} src={iframeSrc} title="Orca Workbench" allow="clipboard-read; clipboard-write"
            style={{ width: '100%', height: '100%', border: 0, display: 'block' }} />
        ) : (
          <div className="orca-workbench-message" aria-busy={state === 'starting'}>
            <strong>{state === 'running' ? translate('status.webUnavailable') : statusText}</strong>
            {error && <p role="alert">{error}</p>}
            {state !== 'starting' && (
              <button type="button" className="orca-workbench-button"
                onClick={() => loadStatus(state === 'stopped' || status?.state === 'error')}>
                {translate(state === 'stopped' ? 'actions.start' : 'actions.retry')}
              </button>
            )}
          </div>
        )}
      </div>
      <MobilePairModal open={pairingOpen} onClose={() => setPairingOpen(false)} t={translate} />
    </section>
  )
}
