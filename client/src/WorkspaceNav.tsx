import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { socket } from './socket'
import { Hash, Layers, Plus } from 'lucide-react'
import { initials } from './MessageBubble'
import type { DirectConversation, DirectEvent, Space, SpaceEvent } from '../../shared/chat.js'

export type Room =
  | { kind: 'general'; id: 'general'; title: string }
  | { kind: 'direct'; id: string; title: string }
  | { kind: 'space'; id: string; title: string; members: string[] }

export const general: Room = { kind: 'general', id: 'general', title: 'General' }

export function roomKey(room: Room) {
  return room.kind === 'general' ? 'general' : room.kind + '/' + room.id
}

function directRoom(dm: DirectConversation): Room {
  return { kind: 'direct', id: dm.id, title: dm.peer.username }
}

function teamRoom(space: Space): Room {
  return { kind: 'space', id: space.id, title: space.name, members: space.members.map((u) => u.username) }
}

function useUnreadCounts(ready: boolean, keys: string[], onSessionEnded: () => void) {
  const [counts, setCounts] = useState<Record<string, number>>({})
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    if (!ready) return

    const controller = new AbortController()
    const known = new Set(keys)
    const pending = new Set<string>()
    let timer: number | undefined
    let running = false

    async function refresh() {
      timer = undefined
      if (controller.signal.aborted || running) return
      running = true
      let batch: string[] = []

      try {
        while (pending.size > 0 && !controller.signal.aborted) {
          batch = [...pending].slice(0, 25)
          for (const key of batch) pending.delete(key)

          const response = await fetch('/api/unread/counts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ keys: batch }),
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
          })

          if (controller.signal.aborted) return
          if (response.status === 401) {
            onSessionEnded()
            return
          }
          if (!response.ok) throw new Error('Unread counts unavailable')

          const data: { counts: Record<string, number> } = await response.json()
          if (controller.signal.aborted) return

          const updated = Object.fromEntries(batch.map((key) => [key, data.counts[key] ?? 0]))
          setCounts((current) => ({ ...current, ...updated }))
          setFailed(false)
        }
      } catch {
        if (!controller.signal.aborted) {
          for (const key of batch) pending.add(key)
          setFailed(true)
        }
      } finally {
        running = false
      }
    }

    function schedule(key: string) {
      if (!known.has(key)) return
      pending.add(key)
      if (!running && timer === undefined) timer = window.setTimeout(refresh, 150)
    }

    function refreshAll() {
      for (const key of keys) schedule(key)
    }

    function onGeneral() {
      schedule('general')
    }

    function onDirect(event: DirectEvent) {
      schedule('direct/' + event.conversationId)
    }

    function onSpace(event: SpaceEvent) {
      schedule('space/' + event.spaceId)
    }

    socket.on('message:created', onGeneral)
    socket.on('direct:created', onDirect)
    socket.on('space:created', onSpace)
    socket.on('read:updated', schedule)
    window.addEventListener('focus', refreshAll)
    refreshAll()

    return () => {
      controller.abort()
      window.clearTimeout(timer)
      socket.off('message:created', onGeneral)
      socket.off('direct:created', onDirect)
      socket.off('space:created', onSpace)
      socket.off('read:updated', schedule)
      window.removeEventListener('focus', refreshAll)
    }
  }, [ready, keys, onSessionEnded, retry])

  return { counts, failed, retry: () => setRetry((value) => value + 1) }
}

interface Props {
  ready: boolean
  room: Room
  select: (room: Room) => void
  onSessionEnded: () => void
}

export default function WorkspaceNav({ ready, room, select, onSessionEnded }: Props) {
  const [dms, setDms] = useState<DirectConversation[]>([])
  const [spaces, setSpaces] = useState<Space[]>([])
  const [peer, setPeer] = useState('')
  const [name, setName] = useState('')
  const [members, setMembers] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [listError, setListError] = useState('')
  const keys = useMemo(() => [
    'general',
    ...dms.map((dm) => 'direct/' + dm.id),
    ...spaces.map((space) => 'space/' + space.id),
  ], [dms, spaces])
  const unread = useUnreadCounts(ready, keys, onSessionEnded)

  useEffect(() => {
    if (!ready) return
    let controller: AbortController
    async function refresh() {
      controller?.abort()
      const request = new AbortController()
      controller = request
      try {
        const [dmRes, spaceRes] = await Promise.all(
          ['/api/direct', '/api/spaces'].map((url) => fetch(url, { signal: request.signal }))
        )
        if (request.signal.aborted) return
        if (dmRes.status === 401 || spaceRes.status === 401) { onSessionEnded(); return }
        if (!dmRes.ok || !spaceRes.ok) throw new Error()
        const [dmList, spaceList] = await Promise.all([dmRes.json(), spaceRes.json()])
        if (!request.signal.aborted) {
          setDms(dmList.conversations)
          setSpaces(spaceList.spaces)
          setListError('')
        }
      } catch {
        if (!request.signal.aborted) setListError('Conversation list unavailable. Refresh to retry.')
      }
    }
    socket.on('direct:list-changed', refresh)
    socket.on('space:list-changed', refresh)
    void refresh()
    return () => {
      controller?.abort()
      socket.off('direct:list-changed', refresh)
      socket.off('space:list-changed', refresh)
    }
  }, [ready, onSessionEnded])

  async function open(event: FormEvent<HTMLFormElement>, kind: 'direct' | 'space') {
    event.preventDefault()
    if (busy || !ready) return
    setBusy(true)
    setError('')
    const direct = kind === 'direct'
    try {
      const res = await fetch(direct ? '/api/direct' : '/api/spaces', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(direct ? { username: peer } : {
          name, usernames: members.split(',').map((v) => v.trim()).filter(Boolean),
        }),
      })
      if (res.status === 401) { onSessionEnded(); return }
      const data = await res.json()
      if (!res.ok) throw new Error(data.error ?? 'Request failed.')
      if (direct) {
        const dm: DirectConversation = data.conversation
        setDms((old) => [dm, ...old.filter((x) => x.id !== dm.id)])
        select(directRoom(dm))
        setPeer('')
      } else {
        const space: Space = data.space
        setSpaces((old) => [space, ...old.filter((x) => x.id !== space.id)])
        select(teamRoom(space))
        setName('')
        setMembers('')
      }
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'Could not open conversation.')
    } finally {
      setBusy(false)
    }
  }

  function button(target: Room) {
    const key = roomKey(target)
    const count = unread.counts[key] ?? 0
    const label = count >= 100 ? '99+' : String(count)

    return (
      <button type="button" key={key} className="nav-room"
        aria-pressed={key === roomKey(room)}
        aria-label={count ? target.title + ', ' + label + ' unread' : undefined}
        onClick={() => select(target)}>
        <span className={'nav-room-icon nav-room-icon-' + target.kind} aria-hidden="true">
          {target.kind === 'general' ? <Hash size={17} /> :
            target.kind === 'space' ? <Layers size={16} /> : initials(target.title)}
        </span>
        <span className="nav-room-name">{target.title}</span>
        {count > 0 && <span className="unread-badge" aria-hidden="true">{label}</span>}
      </button>
    )
  }

  return (
    <nav className="chat-nav" aria-label="Conversations">
      {button(general)}
      <h3>Direct messages</h3>
      {dms.map((dm) => button(directRoom(dm)))}
      <details><summary><Plus size={15} aria-hidden="true" /> New direct message</summary>
        <form onSubmit={(e) => open(e, 'direct')}>
          <label>Username<input required maxLength={32} value={peer} onChange={(e) => setPeer(e.target.value)} /></label>
          <button disabled={!ready || busy}>Open chat</button>
        </form>
      </details>
      <h3>Spaces</h3>
      {spaces.map((space) => button(teamRoom(space)))}
      <details><summary><Plus size={15} aria-hidden="true" /> New space</summary>
        <form onSubmit={(e) => open(e, 'space')}>
          <label>Space name<input required maxLength={80} value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label>Member usernames<input required placeholder="sahan, nimal" value={members} onChange={(e) => setMembers(e.target.value)} /></label>
          <button disabled={!ready || busy}>Create space</button>
        </form>
      </details>
      {error && <p role="alert">{error}</p>}
      {listError && <p role="alert">{listError}</p>}
      {unread.failed && <button type="button" onClick={unread.retry}>Retry unread counts</button>}
    </nav>
  )
}