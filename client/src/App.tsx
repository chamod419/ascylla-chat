import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Activity, ArrowRight, LogOut, MessageSquare, X } from 'lucide-react'
import type { ChatUser } from '../../shared/chat.js'
import ChatRoom from './ChatRoom'
import AccountEmail from './AccountEmail'
import { initials } from './MessageBubble'
import './index.css'
import './workspace.css'

export default function App() {
  const [user, setUser] = useState<ChatUser | null>(null)
  const [loading, setLoading] = useState(true)
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [health, setHealth] = useState('')
  const settings = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const controller = new AbortController()
    async function restore() {
      try {
        const res = await fetch('/api/auth/me', { signal: controller.signal })
        if (res.status === 401) return
        if (!res.ok) throw new Error()
        const data: { user: ChatUser } = await res.json()
        if (!controller.signal.aborted) setUser(data.user)
      } catch {
        if (!controller.signal.aborted) setNotice('Could not check your session. Refresh to retry.')
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }

    void restore()
    return () => controller.abort()
  }, [])

  const sessionEnded = useCallback(() => {
    settings.current?.close()
    setUser(null)
    setMode('login')
    setPassword('')
    setNotice('Session ended. Sign in to continue.')
  }, [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setNotice('')

    try {
      const res = await fetch('/api/auth/' + mode, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      })
      const data = await res.json()
      if (!res.ok) {
        setNotice(data.error ?? 'Request failed.')
        return
      }

      setPassword('')
      if (mode === 'register') {
        setMode('login')
        setNotice('Account created. Sign in with your password.')
      } else {
        setUser(data.user)
      }
    } catch {
      setNotice('Could not reach the API. Try again.')
    } finally {
      setBusy(false)
    }
  }

  async function logout() {
    setBusy(true)
    try {
      const res = await fetch('/api/auth/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      if (!res.ok) throw new Error()
      sessionEnded()
      setNotice('Signed out.')
    } catch {
      setNotice('Sign-out unconfirmed. Refresh to check your session.')
    } finally {
      setBusy(false)
    }
  }

  async function checkApi() {
    setHealth('Checking…')
    try {
      const res = await fetch('/api/health', { signal: AbortSignal.timeout(5000) })
      const data = await res.json()
      setHealth(res.ok && data.status === 'ok' && data.service === 'ascylla-chat-api'
        ? 'Ascylla Chat API is online.' : 'Could not verify the API.')
    } catch {
      setHealth('Could not verify the API.')
    }
  }

  if (user) {
    return (
      <main className="workspace-page">
        <ChatRoom
          key={user.id}
          user={user}
          onSessionEnded={sessionEnded}
          onOpenSettings={() => {
            setNotice('')
            settings.current?.showModal()
          }}
        />
        <dialog ref={settings} className="account-dialog" aria-labelledby="account-title">
          <header className="account-dialog-heading">
            <span className="account-avatar" aria-hidden="true">{initials(user.username)}</span>
            <div><h2 id="account-title">Account settings</h2><p>{user.username}</p></div>
            <button type="button" aria-label="Close settings" onClick={() => settings.current?.close()}>
              <X size={18} aria-hidden="true" />
            </button>
          </header>
          <AccountEmail key={user.id} onSessionEnded={sessionEnded} />
          <div className="account-actions">
            <button type="button" disabled={health === 'Checking…'} onClick={checkApi}>
              <Activity size={16} aria-hidden="true" /> Check API
            </button>
            <button type="button" disabled={busy} onClick={logout}>
              <LogOut size={16} aria-hidden="true" /> Sign out
            </button>
          </div>
          {health && <p role="status">{health}</p>}
          {notice && <p role="status">{notice}</p>}
        </dialog>
      </main>
    )
  }

  return (
    <main className="auth-page">
      <section className="auth-card">
        <div className="auth-brand">
          <span className="brand-mark"><MessageSquare size={22} aria-hidden="true" /></span>
          Ascylla Chat
        </div>
        {loading ? <p role="status">Checking your session…</p> : (
          <>
            <h1>{mode === 'login' ? 'Sign in' : 'Create your account'}</h1>
            <form className="auth-form" onSubmit={submit}>
              <label>
                Username
                <input required autoComplete="username" value={username}
                  onChange={(event) => setUsername(event.target.value)} />
              </label>
              <label>
                Password
                <input required type="password" value={password}
                  autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                  onChange={(event) => setPassword(event.target.value)} />
              </label>
              {mode === 'register' && <p>Use 3–32 letters, digits or underscores for your username.</p>}
              <button className="primary-button" disabled={busy}>
                {mode === 'login' ? 'Sign in' : 'Create account'} <ArrowRight size={17} aria-hidden="true" />
              </button>
            </form>
            <button type="button" className="auth-switch" disabled={busy} onClick={() => {
              setMode(mode === 'login' ? 'register' : 'login')
              setNotice('')
              setPassword('')
            }}>{mode === 'login' ? 'Create an account' : 'Back to sign in'}</button>
          </>
        )}
        {notice && <p role="status">{notice}</p>}
      </section>
    </main>
  )
}