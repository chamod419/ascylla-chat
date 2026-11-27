import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { ChatMessage, SearchHit } from '../../shared/chat.js'
import { Search } from 'lucide-react'
import MessageBubble from './MessageBubble'
import './message-search.css'

const endpoint = '/api/search'
const formatTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function displayTime(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : formatTime.format(date)
}

interface SearchProps {
  onOpenMessage: (hit: SearchHit) => void
  onSessionEnded: () => void
}

export default function MessageSearch({ onOpenMessage, onSessionEnded }: SearchProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const request = useRef<AbortController | null>(null)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SearchHit[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => () => request.current?.abort(), [])

  function cancelPending() {
    request.current?.abort()
    request.current = null
    setBusy(false)
  }

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const q = query.trim()
    if (q.length < 2) return

    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setResults(null)
    setError('')

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ q }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
      })
      if (controller.signal.aborted) return
      if (response.status === 401) {
        onSessionEnded()
        return
      }

      const data = await response.json() as { results?: SearchHit[]; error?: string }
      if (controller.signal.aborted) return
      if (!response.ok || !data.results) {
        setError(data.error ?? 'Could not search messages.')
        return
      }
      setResults(data.results)
    } catch {
      if (!controller.signal.aborted) setError('Could not search messages. Try again.')
    } finally {
      if (request.current === controller) {
        request.current = null
        setBusy(false)
      }
    }
  }

  return (
    <>
      <button type="button" className="workspace-search" aria-label="Search messages" onClick={() => {
        dialog.current?.showModal()
        input.current?.focus()
      }}><Search size={17} aria-hidden="true" /><span>Search messages</span></button>
      <dialog ref={dialog} className="message-search" aria-labelledby="message-search-title" onClose={cancelPending}>
        <div className="message-search-heading">
          <h2 id="message-search-title">Search messages</h2>
          <button type="button" onClick={() => dialog.current?.close()}>Close</button>
        </div>
        <form className="message-search-form" onSubmit={search}>
          <input
            ref={input}
            aria-label="Search words or phrase"
            placeholder="Search words or a phrase"
            value={query}
            required
            minLength={2}
            maxLength={120}
            onChange={(event) => setQuery(event.target.value)}
          />
          <button disabled={busy || query.trim().length < 2}>Search</button>
        </form>
        {busy && <p role="status">Searching…</p>}
        {error && <p className="message-search-error" role="alert">{error}</p>}
        {results && (
          <>
            <p role="status">{results.length === 0 ? 'No matching messages.'
              : results.length === 30 ? 'Showing the latest 30 matches.'
              : results.length + (results.length === 1 ? ' matching message' : ' matching messages')}</p>
            <ul className="message-search-results">
              {results.map((hit) => (
                <li key={hit.room.kind + ':' + hit.room.id + ':' + hit.messageId}>
                  <button type="button" onClick={() => {
                    dialog.current?.close()
                    onOpenMessage(hit)
                  }}>
                    <span className="message-search-result-title">
                      <strong>{hit.room.kind === 'direct' ? 'DM with ' : ''}{hit.room.title}</strong>
                      <time dateTime={hit.sentAt}>{displayTime(hit.sentAt)}</time>
                    </span>
                    <span>{hit.senderName}: {hit.snippet}</span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </dialog>
    </>
  )
}

interface ContextProps {
  roomKey: string
  messageId: string
  ownUserId: string
  onBack: () => void
  onSessionEnded: () => void
}

export function MessageContext({ roomKey, messageId, ownUserId, onBack, onSessionEnded }: ContextProps) {
  const [messages, setMessages] = useState<ChatMessage[] | null>(null)
  const [error, setError] = useState('')
  const target = useRef<HTMLElement>(null)

  useEffect(() => {
    const controller = new AbortController()

    async function load() {
      try {
        const params = new URLSearchParams({ roomKey, messageId })
        const response = await fetch(endpoint + '/context?' + params.toString(), {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
        })

        if (controller.signal.aborted) return
        if (response.status === 401) {
          onSessionEnded()
          return
        }
        if (response.status === 404) {
          setError('This message is unavailable.')
          return
        }
        if (!response.ok) throw new Error()
        const data = await response.json() as { messages: ChatMessage[] }
        if (!controller.signal.aborted) setMessages(data.messages)
      } catch {
        if (!controller.signal.aborted) setError('Could not open this message.')
      }
    }

    void load()
    return () => controller.abort()
  }, [roomKey, messageId, onSessionEnded])

  useEffect(() => {
    if (messages && target.current) {
      target.current.focus({ preventScroll: true })
      target.current.scrollIntoView({ block: 'center', inline: 'nearest' })
    }
  }, [messages])

  return (
    <>
      <div className="history-actions">
        <button type="button" onClick={onBack}>Back to latest</button>
      </div>
      <div className="chat-feed message-context" role="region" aria-label="Message and surrounding history">
        {error && <p role="alert">{error}</p>}
        {!messages && !error && <p role="status">Opening message…</p>}
        {messages?.map((message) => (
          <MessageBubble
            key={message.id}
            message={message}
            own={message.senderId === ownUserId}
            highlighted={message.id === messageId}
            targetRef={message.id === messageId ? target : undefined}
          />
        ))}
      </div>
    </>
  )
}