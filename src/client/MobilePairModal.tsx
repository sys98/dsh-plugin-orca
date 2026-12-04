import { useEffect, useId, useRef, useState } from 'react'
import type { MobilePairingResult } from '../contracts.ts'
import { requestMobilePairing } from './api.ts'

interface MobilePairModalProps {
  open: boolean
  onClose: () => void
  t: (key: string) => string
  allowRelayDefault?: boolean
}

const styles = `
.orca-pair-dialog {
  box-sizing: border-box; width: min(560px, calc(100% - 24px)); max-height: calc(100% - 24px);
  padding: 0; border: 1px solid var(--dsw-alias-border-primary, #484b54); border-radius: 12px;
  color: var(--dsw-alias-label-primary, #e6e9f2); background: var(--dsw-alias-bg-primary, #111318);
  box-shadow: 0 16px 60px rgb(0 0 0 / 35%);
}
.orca-pair-dialog::backdrop { background: rgb(0 0 0 / 55%); }
.orca-pair-content { box-sizing: border-box; container-type: inline-size; padding: 16px; overflow-wrap: anywhere; }
.orca-pair-heading, .orca-pair-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.orca-pair-heading { justify-content: space-between; margin-bottom: 12px; }
.orca-pair-heading h2 { margin: 0; font-size: 16px; }
.orca-pair-dialog button {
  font: inherit; padding: 4px 8px; color: inherit; cursor: pointer;
  border: 1px solid var(--dsw-alias-border-primary, #484b54); border-radius: 6px;
  background: var(--dsw-alias-bg-secondary, #20232b);
}
.orca-pair-dialog label { display: flex; align-items: center; gap: 6px; }
.orca-pair-dialog details { margin: 8px 0; }
.orca-pair-dialog summary { cursor: pointer; }
.orca-pair-dialog pre {
  box-sizing: border-box; margin: 12px auto; width: max-content; max-width: 100%; padding: 12px;
  font-family: Menlo, "DejaVu Sans Mono", monospace; line-height: 1; white-space: pre;
  overflow: auto; color: #000; background: #fff; border-radius: 4px;
}
`

function PairingDetails({ result, t, reload }: {
  result: MobilePairingResult
  t: MobilePairModalProps['t']
  reload: () => void
}) {
  const [copied, setCopied] = useState<'idle' | 'success' | 'error'>('idle')
  const { url, endpoint } = result
  // Orca's compact terminal QR uses white block glyphs to paint the outer margin.
  const qr = result.qr?.replace(/\x1b\[37m[▀▄█]/g, ' ').replace(/\x1b\[[0-9;]*m/g, '').replace(/\r?\n$/, '')
  const columns = qr ? Math.max(...qr.split('\n').map((line) => line.length)) : 0

  async function copyLink() {
    if (!url) return
    try {
      await navigator.clipboard.writeText(url)
      setCopied('success')
    } catch {
      setCopied('error')
    }
  }

  return (
    <>
      {qr && (
        <pre role="img" aria-label={t('pairing.qr')}
          style={{ fontSize: `min(14px, calc((100cqi - 24px) / ${columns * 0.605}))` }}>
          {qr}
        </pre>
      )}
      {endpoint && <p><code>{endpoint}</code></p>}
      {url && <details><summary>{t('pairing.link')}</summary><code>{url}</code></details>}
      <div className="orca-pair-actions">
        {url && <button type="button" onClick={copyLink}>{t('actions.copyLink')}</button>}
        <button type="button" onClick={reload}>{t('actions.refreshQr')}</button>
        {copied === 'success' && <span role="status">{t('actions.copied')}</span>}
      </div>
      {copied === 'error' && <p role="alert">{t('pairing.copyError')}</p>}
    </>
  )
}

function PairingContent({ t, allowRelayDefault }: Pick<MobilePairModalProps, 't' | 'allowRelayDefault'>) {
  const [request, setRequest] = useState({ relay: allowRelayDefault ?? false })
  const [result, setResult] = useState<MobilePairingResult | null>(null)

  useEffect(() => {
    let current = true
    requestMobilePairing(request).then(
      (response) => { if (current) setResult(response) },
      (error: unknown) => {
        if (current) setResult({ ok: false, error: error instanceof Error ? error.message : undefined })
      }
    )
    return () => { current = false }
  }, [request])

  function reload(relay = request.relay) {
    setResult(null)
    setRequest({ relay })
  }

  return (
    <>
      <label>
        <input type="checkbox" checked={request.relay} onChange={(event) => reload(event.currentTarget.checked)} />
        {t('actions.useRelay')}
      </label>
      {!result && <p role="status">{t('pairing.loading')}</p>}
      {result?.ok === false && (
        <>
          <p role="alert">{result.error || t('pairing.error')}</p>
          <button type="button" onClick={() => reload()}>{t('actions.retry')}</button>
        </>
      )}
      {result?.ok && <PairingDetails result={result} t={t} reload={() => reload()} />}
    </>
  )
}

export function MobilePairModal({ open, onClose, t, allowRelayDefault = false }: MobilePairModalProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const headingId = useId()

  useEffect(() => {
    const element = dialog.current
    if (open && !element?.open) element?.showModal()
    if (!open && element?.open) element.close()
  }, [open])

  return (
    <dialog ref={dialog} className="orca-pair-dialog" aria-labelledby={headingId}
      onCancel={(event) => { event.preventDefault(); onClose() }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <style>{styles}</style>
      <div className="orca-pair-content">
        <header className="orca-pair-heading">
          <h2 id={headingId}>{t('actions.mobilePair')}</h2>
          <button type="button" onClick={onClose}>{t('actions.close')}</button>
        </header>
        {open && <PairingContent t={t} allowRelayDefault={allowRelayDefault} />}
      </div>
    </dialog>
  )
}
