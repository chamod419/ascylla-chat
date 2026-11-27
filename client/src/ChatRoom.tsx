import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrowUp, ChevronRight, Hash, Layers, Menu, MessageSquare, Settings, X } from 'lucide-react'
import { socket } from './socket'
import WorkspaceNav, { general, roomKey, type Room } from './WorkspaceNav'
import type { ChatMessage, ChatUser, SearchHit, SendMessageInput, SendResult } from '../../shared/chat.js'
import MessageHistory from './MessageHistory'
import MessageSearch, { MessageContext } from './MessageSearch'
import { initials } from './MessageBubble'
import useTyping from './useTyping'
import './workspace.css'
import './typing.css'

function messagesUrl(room: Room) {
  if (room.kind === 'general') return '/api/rooms/general/messages'
  const base = room.kind === 'space' ? '/api/spaces' : '/api/direct'
  return base + '/' + encodeURIComponent(room.id) + '/messages'
}

function typingLabel(names: string[]) {
  if (names.length === 0) return ''
  if (names.length === 1) return names[0] + ' is typing…'
  if (names.length === 2) return names.join(' and ') + ' are typing…'
  return names.length + ' people are typing…'
}

async function postMessage(url: string, input: SendMessageInput): Promise<SendResult | null> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(10000),
  })

  if (response.status === 401) return null

  const data: {
    message?: ChatMessage
    error?: string
    retryable?: boolean
  } | null = await response.json().catch(() => null)

  if (response.ok) {
    if (!data?.message) throw new Error('Missing send confirmation')
    return { ok: true, message: data.message }
  }

  const retryable = data?.retryable ??
    (response.status === 408 || response.status === 429 || response.status >= 500)

  return {
    ok: false,
    retryable,
    error: data?.error ??
      (retryable ? 'Send unconfirmed. Retry this message.' : 'Could not send this message.'),
  }
}

interface Props {
  user: ChatUser
  onSessionEnded: () => void
  onOpenSettings: () => void
}

export default function ChatRoom({ user, onSessionEnded, onOpenSettings }: Props) {
  const [room, select] = useState<Room>(general)
  const [focusedMessage, setFocusedMessage] = useState<string | null>(null)
  const [navigationOpen, setNavigationOpen] = useState(false)
  const [ready, setReady] = useState(false)
  const [status, setStatus] = useState('Connecting…')
  const [connectionVersion, setConnectionVersion] = useState(0)
  const [posted, setPosted] = useState<{ key: string; message: ChatMessage }>()
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [pending, setPending] = useState<Partial<Record<string, SendMessageInput>>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [sending, setSending] = useState(false)
  const sendingNow = useRef(false)

  useEffect(() => {
    function connected() {
      setConnectionVersion((version) => version + 1)
      setReady(true)
      setStatus('Connected')
    }

    function disconnected(reason: string) {
      setReady(false)
      setStatus('Reconnecting…')
      if (reason === 'io server disconnect') onSessionEnded()
    }

    function failed(error: Error) {
      setReady(false)
      setStatus('Connection unavailable')
      if (error.message === 'SIGN_IN_REQUIRED') onSessionEnded()
    }

    socket.on('room:ready', connected)
    socket.on('disconnect', disconnected)
    socket.on('connect_error', failed)
    socket.connect()
    return () => {
      socket.off('room:ready', connected)
      socket.off('disconnect', disconnected)
      socket.off('connect_error', failed)
      socket.disconnect()
    }
  }, [onSessionEnded])

  const key = roomKey(room)
  const typing = useTyping(key, ready, user.id, connectionVersion)
  const url = messagesUrl(room)
  const draft = drafts[key] ?? ''
  const attempt = pending[key]

  function selectRoom(next: Room) {
    select(next)
    setFocusedMessage(null)
    setNavigationOpen(false)
  }

  function openSearchHit(hit: SearchHit) {
    selectRoom(hit.room)
    setFocusedMessage(hit.messageId)
  }

  function clearAttempt() {
    setPending((previous) => {
      const next = { ...previous }
      delete next[key]
      return next
    })
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = draft.trim()
    if (!ready || !socket.connected || sendingNow.current || (!attempt && !text)) return

    const clientMessageId = attempt?.clientMessageId ?? globalThis.crypto?.randomUUID?.()
    if (!clientMessageId) {
      setErrors((old) => ({ ...old, [key]: 'Open the app on HTTPS or localhost to send messages.' }))
      return
    }

    const input = attempt ?? { text, clientMessageId }
    sendingNow.current = true
    typing.stop()
    setPending((old) => ({ ...old, [key]: input }))
    setSending(true)
    setErrors((old) => ({ ...old, [key]: '' }))

    try {
      const result = room.kind === 'general'
        ? await socket.timeout(5000).emitWithAck('message:send', input)
        : await postMessage(url, input)

      if (!result) {
        onSessionEnded()
        return
      }

      if (!result.ok) {
        if (!result.retryable) clearAttempt()
        setErrors((old) => ({ ...old, [key]: result.error }))
        return
      }

      setPosted({ key, message: result.message })
      clearAttempt()
      setDrafts((old) => ({ ...old, [key]: '' }))
    } catch {
      setErrors((old) => ({ ...old, [key]: 'Send unconfirmed. Use Retry send to confirm this message.' }))
    } finally {
      sendingNow.current = false
      setSending(false)
    }
  }

  return (
    <section className="chat-workspace" aria-label="Chat workspace"
      data-navigation-open={navigationOpen}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && navigationOpen) setNavigationOpen(false)
      }}>
      <aside id="workspace-navigation" className="workspace-sidebar" aria-label="Workspace">
        <div className="workspace-brand">
          <span className="brand-mark"><MessageSquare size={22} aria-hidden="true" /></span>
          <div><strong>Ascylla</strong><span>Chat</span></div>
          <button className="mobile-sidebar-close" type="button" aria-label="Close conversations"
            onClick={() => setNavigationOpen(false)}><X size={20} aria-hidden="true" /></button>
        </div>
        <WorkspaceNav ready={ready} room={room} select={selectRoom} onSessionEnded={onSessionEnded} />
        <button type="button" className="workspace-profile" aria-label="Account settings"
          onClick={() => {
            setNavigationOpen(false)
            onOpenSettings()
          }}>
          <span className="account-avatar" aria-hidden="true">{initials(user.username)}</span>
          <span><strong>{user.username}</strong><small>Account settings</small></span>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </aside>
      {navigationOpen && <button type="button" className="sidebar-backdrop" tabIndex={-1}
        aria-label="Close conversation navigation" onClick={() => setNavigationOpen(false)} />}

      <section className="chat-thread" aria-label="Selected conversation">
        <header className="thread-header">
          <button type="button" className="mobile-navigation" aria-label="Conversations"
            aria-expanded={navigationOpen} aria-controls="workspace-navigation"
            onClick={() => setNavigationOpen(!navigationOpen)}>
            <Menu size={21} aria-hidden="true" />
          </button>
          <span className="thread-avatar" aria-hidden="true">
            {room.kind === 'general' ? <Hash size={22} /> :
              room.kind === 'space' ? <Layers size={21} /> : initials(room.title)}
          </span>
          <div className="thread-title">
            <h1 title={room.title}>{room.title}</h1>
            <div className="thread-meta">
              {room.kind === 'space' && (
                <details className="thread-members">
                  <summary>{room.members.length} members</summary>
                  <ul aria-label="Space members">
                    {room.members.map((member) => <li key={member}>{member}</li>)}
                  </ul>
                </details>
              )}
              <span role="status" className="connection-status" data-connected={ready}>
                <span aria-hidden="true" />{status}
              </span>
            </div>
          </div>
          <div className="thread-tools">
            <MessageSearch onOpenMessage={openSearchHit} onSessionEnded={onSessionEnded} />
            <button type="button" className="mobile-settings" aria-label="Account settings"
              onClick={onOpenSettings}><Settings size={20} aria-hidden="true" /></button>
          </div>
        </header>

        {focusedMessage ? (
          <MessageContext
            key={key + ':' + focusedMessage}
            roomKey={key}
            messageId={focusedMessage}
            ownUserId={user.id}
            onBack={() => setFocusedMessage(null)}
            onSessionEnded={onSessionEnded}
          />
        ) : (
          <MessageHistory
            key={key}
            room={room}
            url={url}
            ready={ready}
            connectionVersion={connectionVersion}
            ownUserId={user.id}
            postedMessage={posted?.key === key ? posted.message : undefined}
            onSessionEnded={onSessionEnded}
          />
        )}

        {!focusedMessage && (
          <div className="composer-area">
            <p className="typing-status" role="status" aria-atomic="true">{typingLabel(typing.names)}</p>
            <form onSubmit={send} className="chat-composer">
              <input
                aria-label="Message"
                placeholder={'Message ' + room.title}
                value={draft}
                readOnly={sending || Boolean(attempt)}
                maxLength={2000}
                onBlur={typing.stop}
                onChange={(event) => {
                  const value = event.target.value
                  typing.changed(value)
                  setDrafts((old) => ({ ...old, [key]: value }))
                }}
              />
              <button className="primary-button" disabled={!ready || sending || (!attempt && !draft.trim())}>
                {sending ? 'Sending…' : attempt ? 'Retry send' : 'Send'} <ArrowUp size={17} aria-hidden="true" />
              </button>
            </form>
            {errors[key] && (
              <p className="composer-error" role="alert">
                {errors[key]}
                {attempt && !sending && (
                  <button type="button" onClick={() => {
                    clearAttempt()
                    setErrors((old) => ({
                      ...old,
                      [key]: 'The original may already be in chat. Check the conversation before sending a new message.',
                    }))
                  }}>Edit draft</button>
                )}
              </p>
            )}
          </div>
        )}
      </section>
    </section>
  )
}