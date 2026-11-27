import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { socket } from './socket'
import type { Room } from './WorkspaceNav'
import { MessagesSquare } from 'lucide-react'
import MessageBubble, { messageDay } from './MessageBubble'
import useReadReceipts from './useReadReceipts'
import type { ChatMessage, DirectEvent, MessagePage, SpaceEvent } from '../../shared/chat.js'
import './history.css'

function compare(a: string, b: string) {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function compareMessages(a: ChatMessage, b: ChatMessage) {
  return compare(a.sentAt, b.sentAt) || compare(a.id, b.id)
}

function merge(current: ChatMessage[], incoming: ChatMessage[]) {
  const items = new Map(current.map((message) => [message.id, message]))
  for (const message of incoming) items.set(message.id, message)
  return [...items.values()].sort(compareMessages)
}

async function fetchPage(url: string, before: string | null, signal: AbortSignal) {
  const query = before === null ? '' : '?' + new URLSearchParams({ before }).toString()
  const response = await fetch(url + query, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  })
  if (response.status === 401) return null
  if (!response.ok) throw new Error('History unavailable')
  return await response.json() as MessagePage
}

async function recoverMessages(
  url: string,
  checkpoint: string | null | undefined,
  signal: AbortSignal,
) {
  const latest = await fetchPage(url, null, signal)
  if (!latest) return null

  const messages = [...latest.messages]
  let current = latest
  // Continue through ties so a page boundary cannot hide an equal-timestamp message.
  while (checkpoint !== undefined && current.nextCursor &&
    (checkpoint === null || current.messages[0]?.sentAt >= checkpoint)) {
    const next = await fetchPage(url, current.nextCursor, signal)
    if (!next) return null
    messages.push(...next.messages)
    current = next
  }

  return { latest, messages }
}

interface Props {
  room: Room
  url: string
  ready: boolean
  connectionVersion: number
  ownUserId: string
  postedMessage?: ChatMessage
  onSessionEnded: () => void
}

export default function MessageHistory({
  room, url, ready, connectionVersion, ownUserId, postedMessage, onSessionEnded,
}: Props) {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [page, setPage] = useState<{ cursor: string | null; hadOlder: boolean } | null>(null)
  const [sync, setSync] = useState<{ version: number; complete: boolean } | null>(null)
  const [olderError, setOlderError] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [retry, setRetry] = useState(0)

  const feed = useRef<HTMLDivElement>(null)
  const readEdge = useRef<HTMLSpanElement>(null)
  const readThrough = useRef<string | undefined>(undefined)
  const checkpoint = useRef<string | null | undefined>(undefined)
  const followBottom = useRef(true)
  const anchor = useRef<{ node: HTMLElement; top: number } | null>(null)
  const olderRequest = useRef<AbortController | null>(null)
  const previouslyPosted = useRef(postedMessage)
  const { id, kind } = room
  const roomKey = kind === 'general' ? 'general' : kind + '/' + id
  const latestId = messages.at(-1)?.id
  const synchronized = ready && sync?.version === connectionVersion && sync.complete
  const syncFailed = ready && sync?.version === connectionVersion && !sync.complete
  const hasOwnMessages = messages.some((message) => message.senderId === ownUserId)
  const receipts = useReadReceipts(roomKey, synchronized && hasOwnMessages, onSessionEnded)

  function receiptFor(message: ChatMessage) {
    const cursor = message.sentAt + '|' + message.id
    const viewers = receipts.filter((position) => position >= cursor).length
    if (!viewers) return 'Sent'
    return kind === 'space' ? 'Seen by ' + viewers : 'Seen'
  }

  useEffect(() => {
    function append(message: ChatMessage) {
      setMessages((current) => merge(current, [message]))
    }
    function onGeneral(message: ChatMessage) {
      if (kind === 'general') append(message)
    }
    function onDirect(event: DirectEvent) {
      if (kind === 'direct' && event.conversationId === id) append(event.message)
    }
    function onSpace(event: SpaceEvent) {
      if (kind === 'space' && event.spaceId === id) append(event.message)
    }

    socket.on('message:created', onGeneral)
    socket.on('direct:created', onDirect)
    socket.on('space:created', onSpace)
    return () => {
      socket.off('message:created', onGeneral)
      socket.off('direct:created', onDirect)
      socket.off('space:created', onSpace)
    }
  }, [id, kind])

  useEffect(() => {
    if (!postedMessage || postedMessage === previouslyPosted.current) return
    previouslyPosted.current = postedMessage
    setMessages((current) => merge(current, [postedMessage]))
  }, [postedMessage])

  useEffect(() => {
    if (!ready) return
    const request = new AbortController()

    async function load() {
      try {
        const previousCheckpoint = checkpoint.current
        const recovered = await recoverMessages(url, previousCheckpoint, request.signal)
        if (request.signal.aborted) return
        if (!recovered) {
          onSessionEnded()
          return
        }

        const { latest, messages: incoming } = recovered
        // Keep the existing older-history cursor. Recovery fills the newer end.
        setPage((current) => current ?? {
          cursor: latest.nextCursor,
          hadOlder: Boolean(latest.nextCursor),
        })
        setMessages((current) => {
          const oldest = current[0]
          const relevant = previousCheckpoint && oldest
            ? incoming.filter((message) => compareMessages(message, oldest) >= 0)
            : incoming
          return merge(current, relevant)
        })
        checkpoint.current = latest.messages.at(-1)?.sentAt ?? null
        setSync({ version: connectionVersion, complete: true })
      } catch {
        if (!request.signal.aborted) setSync({ version: connectionVersion, complete: false })
      }
    }

    void load()
    return () => request.abort()
  }, [ready, connectionVersion, url, retry, onSessionEnded])

  useEffect(() => () => olderRequest.current?.abort(), [])

  useLayoutEffect(() => {
    const element = feed.current
    if (!element) return
    if (anchor.current) {
      const { node, top } = anchor.current
      element.scrollTop += node.getBoundingClientRect().top - top
      anchor.current = null
    } else if (followBottom.current) {
      element.scrollTop = element.scrollHeight
    }
  }, [messages])

  useEffect(() => {
    const edge = readEdge.current
    if (!synchronized || !latestId || !edge) return

    const request = new AbortController()
    let visible = false
    let sending = false
    let timer: number | undefined

    function schedule(delay = 200) {
      if (!visible || document.hidden || sending || timer !== undefined ||
          readThrough.current === latestId || request.signal.aborted) return

      timer = window.setTimeout(mark, delay)
    }

    function onVisibility() {
      schedule()
    }

    async function mark() {
      timer = undefined
      if (!visible || document.hidden || request.signal.aborted) return
      sending = true
      let retryLater = false

      try {
        const response = await fetch('/api/unread/mark', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomKey, messageId: latestId }),
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(10000)]),
        })

        if (request.signal.aborted) return
        if (response.status === 401) {
          onSessionEnded()
          return
        }
        if (response.ok) readThrough.current = latestId
        else retryLater = response.status >= 500
      } catch {
        retryLater = !request.signal.aborted
      } finally {
        sending = false
        if (retryLater) schedule(3000)
      }
    }

    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting
      schedule()
    })
    observer.observe(edge)
    document.addEventListener('visibilitychange', onVisibility)

    return () => {
      request.abort()
      window.clearTimeout(timer)
      observer.disconnect()
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [synchronized, roomKey, latestId, onSessionEnded])

  async function loadOlder() {
    if (!synchronized || !page?.cursor || olderRequest.current) return
    const request = new AbortController()
    olderRequest.current = request
    setLoadingOlder(true)
    setOlderError(false)
    try {
      const data = await fetchPage(url, page.cursor, request.signal)
      if (request.signal.aborted) return
      if (!data) {
        onSessionEnded()
        return
      }
      const first = feed.current?.querySelector<HTMLElement>('[data-message]')
      if (first) anchor.current = { node: first, top: first.getBoundingClientRect().top }
      setMessages((current) => merge(current, data.messages))
      setPage({ cursor: data.nextCursor, hadOlder: true })
    } catch {
      if (!request.signal.aborted) setOlderError(true)
    } finally {
      olderRequest.current = null
      if (!request.signal.aborted) setLoadingOlder(false)
    }
  }

  return (
    <>
      {syncFailed && (
        <div className="history-actions">
          <p role="alert">{page ? 'Could not recover missed messages.' : 'Could not load conversation history.'}</p>
          <button type="button" onClick={() => {
            setSync(null)
            setRetry((value) => value + 1)
          }}>{page ? 'Retry recovery' : 'Retry history'}</button>
        </div>
      )}
      {ready && page && !synchronized && !syncFailed && (
        <p className="history-loading" role="status">Recovering missed messages…</p>
      )}
      {page?.hadOlder && (
        <div className="history-actions">
          <button type="button" aria-disabled={!synchronized || loadingOlder || !page.cursor} onClick={loadOlder}>
            {loadingOlder ? 'Loading…' : page.cursor ? 'Load older messages' : 'Start of conversation'}
          </button>
          {olderError && <p role="alert">Could not load older messages. Try again.</p>}
        </div>
      )}
      <div
        ref={feed}
        role="log"
        aria-label="Conversation messages"
        tabIndex={0}
        className="chat-feed"
        onScroll={(event) => {
          const { scrollHeight, clientHeight, scrollTop } = event.currentTarget
          followBottom.current = scrollHeight - clientHeight - scrollTop < 56
        }}
      >
        {page && messages.length === 0 && (
          <div className="conversation-empty">
            <MessagesSquare size={29} aria-hidden="true" />
            <p>No messages yet</p>
            <span>Send a message to start the conversation.</span>
          </div>
        )}
        {messages.map((message, index) => {
          const previous = messages[index - 1]
          const date = messageDay(message.sentAt)
          const previousDate = previous && messageDay(previous.sentAt)
          const own = message.senderId === ownUserId
          const showDate = date && date !== previousDate

          return (
            <div className="message-entry" key={message.id}>
              {showDate && <div className="chat-date">{date}</div>}
              <MessageBubble
                message={message}
                own={own}
                showSender={Boolean(showDate) || !previous || previous.senderId !== message.senderId}
                status={own ? receiptFor(message) : undefined}
              />
            </div>
          )
        })}
        {latestId && <span ref={readEdge} className="chat-read-edge" aria-hidden="true" />}
      </div>
      {ready && !page && !syncFailed && <p className="history-loading" role="status">Loading history…</p>}
    </>
  )
}