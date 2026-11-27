import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { EmailSettings } from '../../shared/chat.js'
import './account-email.css'

interface Props {
  onSessionEnded: () => void
}

interface ErrorResponse {
  error?: string
  settings?: EmailSettings
}

interface DmEmailPreference {
  available: boolean
  enabled: boolean
}

const emailEndpoint = '/api/account/email'
const preferenceEndpoint = '/api/direct/email-settings'

function DmEmailSettings({ onSessionEnded }: Props) {
  const [preference, setPreference] = useState<DmEmailPreference>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const submission = useRef<AbortController | null>(null)

  useEffect(() => {
    const request = new AbortController()

    async function load() {
      try {
        const response = await fetch(preferenceEndpoint, { signal: request.signal })
        if (request.signal.aborted) return

        if (response.status === 401) {
          onSessionEnded()
          return
        }

        if (!response.ok) throw new Error()
        const data: DmEmailPreference = await response.json()
        if (request.signal.aborted) return
        setPreference(data)
        setError('')
      } catch {
        if (!request.signal.aborted) setError('Could not load DM email settings.')
      }
    }

    void load()
    return () => request.abort()
  }, [onSessionEnded, retry])

  useEffect(() => () => submission.current?.abort(), [])

  async function toggle(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!preference || submission.current) return

    const request = new AbortController()
    submission.current = request
    setBusy(true)
    setError('')

    try {
      const response = await fetch(preferenceEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !preference.enabled }),
        signal: request.signal,
      })
      if (request.signal.aborted) return

      if (response.status === 401) {
        onSessionEnded()
        return
      }

      if (!response.ok) {
        const data: ErrorResponse = await response.json()
        if (!request.signal.aborted) {
          setError(data.error ?? 'Could not update DM email settings.')
        }
        return
      }

      const data: DmEmailPreference = await response.json()
      if (!request.signal.aborted) setPreference(data)
    } catch {
      if (!request.signal.aborted) {
        setError('Could not confirm the change. Reopen Email settings to check.')
      }
    } finally {
      submission.current = null
      if (!request.signal.aborted) setBusy(false)
    }
  }

  return (
    <>
      {preference ? (
        <>
          <p role="status">
            DM email notifications are {preference.enabled ? 'on' : 'off'}.
          </p>
          {!preference.available && <p>DM email sending is unavailable.</p>}
          <form onSubmit={toggle}>
            <button disabled={busy || (!preference.available && !preference.enabled)}>
              {preference.enabled ? 'Disable DM emails' : 'Enable DM emails'}
            </button>
          </form>
        </>
      ) : error ? (
        <button type="button" onClick={() => {
          setError('')
          setRetry((value) => value + 1)
        }}>Retry DM email settings</button>
      ) : <p role="status">Loading DM email settings…</p>}
      {error && <p className="account-email-error" role="alert">{error}</p>}
    </>
  )
}

export default function AccountEmail({ onSessionEnded }: Props) {
  const [open, setOpen] = useState(false)
  const [settings, setSettings] = useState<EmailSettings>()
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const submission = useRef<AbortController | null>(null)

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()

    async function load() {
      try {
        const response = await fetch(emailEndpoint, { signal: controller.signal })
        if (controller.signal.aborted) return

        if (response.status === 401) {
          onSessionEnded()
          return
        }

        if (!response.ok) throw new Error()
        const data: EmailSettings = await response.json()
        if (controller.signal.aborted) return
        setSettings(data)
        setError('')
      } catch {
        if (!controller.signal.aborted) setError('Could not load email settings.')
      }
    }

    void load()
    return () => controller.abort()
  }, [open, reload, onSessionEnded])

  useEffect(() => () => submission.current?.abort(), [])

  async function submit(event: FormEvent<HTMLFormElement>, action: 'request' | 'verify') {
    event.preventDefault()
    if (submission.current || !settings) return

    const request = new AbortController()
    submission.current = request
    setBusy(true)
    setError('')
    setNotice('')

    try {
      const response = await fetch(emailEndpoint + '/' + action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'request'
          ? { email }
          : { id: settings.pending?.id, code }),
        signal: request.signal,
      })
      if (request.signal.aborted) return

      if (response.status === 401) {
        onSessionEnded()
        return
      }

      if (!response.ok) {
        const data: ErrorResponse = await response.json()
        if (request.signal.aborted) return
        if (data.settings) setSettings(data.settings)
        setError(data.error ?? 'Request failed. Try again.')
        return
      }

      const data: EmailSettings = await response.json()
      if (request.signal.aborted) return
      setSettings(data)
      setCode('')
      setEmail('')
      setNotice(action === 'request' ? 'Code sent. Check your inbox.' : 'Email address verified.')
    } catch {
      if (!request.signal.aborted) {
        setError('Could not confirm the request. Reopen Email settings to check.')
      }
    } finally {
      submission.current = null
      if (!request.signal.aborted) setBusy(false)
    }
  }

  const pending = settings?.pending

  return (
    <details className="account-email" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Email settings</summary>
      <div className="account-email-content">
        {settings ? (
          <>
            <p>{settings.verifiedAddress
              ? <>Verified email <strong>{settings.verifiedAddress}</strong></>
              : 'Add an email address for chat notifications.'}</p>

            <form onSubmit={(event) => submit(event, 'request')}>
              <label>
                {settings.verifiedAddress ? 'New email address' : 'Email address'}
                <input
                  type="email"
                  name="email"
                  autoComplete="email"
                  maxLength={254}
                  required
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </label>
              <button disabled={busy}>Send verification code</button>
            </form>

            {pending && (
              <form onSubmit={(event) => submit(event, 'verify')}>
                <label>
                  Verification code for {pending.address}
                  <input
                    name="code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    required
                    maxLength={8}
                    pattern="[0-9]{8}"
                    value={code}
                    onChange={(event) => setCode(event.target.value)}
                  />
                </label>
                <button disabled={busy}>Verify email</button>
              </form>
            )}

            {open && settings.verifiedAddress && (
              <DmEmailSettings onSessionEnded={onSessionEnded} />
            )}
          </>
        ) : error ? (
          <button type="button" onClick={() => {
            setError('')
            setReload((value) => value + 1)
          }}>Retry</button>
        ) : <p role="status">Loading email settings…</p>}

        {busy && <p role="status">Please wait…</p>}
        {notice && <p role="status">{notice}</p>}
        {error && <p className="account-email-error" role="alert">{error}</p>}
      </div>
    </details>
  )
}