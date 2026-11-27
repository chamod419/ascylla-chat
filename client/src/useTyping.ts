import { useEffect, useRef, useState } from 'react'
import { socket } from './socket'
import type { TypingUpdate } from '../../shared/chat.js'

const localIdleMs = 2200
const pulseIntervalMs = 1000
const remoteExpiryMs = 6000

interface ComposerActivity {
  changed: (draft: string) => void
  stop: () => void
}

export default function useTyping(
  roomKey: string, ready: boolean, ownUserId: string, connectionVersion: number,
) {
  const [remote, setRemote] = useState<TypingUpdate[]>([])
  const composer = useRef<ComposerActivity | null>(null)

  useEffect(() => {
    if (!ready) return

    let disposed = false
    let watching = false
    let active = false
    let announced = false
    let lastPulseAt = Number.NEGATIVE_INFINITY
    let idleTimer: number | undefined
    let pulseTimer: number | undefined
    const sources = new Map<string, TypingUpdate>()
    const expiryTimers = new Map<string, number>()

    function publish() {
      setRemote([...sources.values()])
    }

    function remove(sourceId: string) {
      window.clearTimeout(expiryTimers.get(sourceId))
      expiryTimers.delete(sourceId)
      if (sources.delete(sourceId)) publish()
    }

    function receive(event: TypingUpdate) {
      if (event.roomKey !== roomKey || event.userId === ownUserId) return
      if (!event.active) {
        remove(event.sourceId)
        return
      }

      const isNew = !sources.has(event.sourceId)
      sources.set(event.sourceId, event)
      window.clearTimeout(expiryTimers.get(event.sourceId))
      expiryTimers.set(event.sourceId, window.setTimeout(() => remove(event.sourceId), remoteExpiryMs))
      if (isNew) publish()
    }

    function pulse() {
      window.clearTimeout(pulseTimer)
      if (!active || !watching || !socket.connected || document.hidden) return
      const now = performance.now()
      const wait = pulseIntervalMs - (now - lastPulseAt)
      if (wait > 0) {
        pulseTimer = window.setTimeout(pulse, Math.ceil(wait))
        return
      }

      lastPulseAt = now
      announced = true
      socket.volatile.emit('typing:activity', { roomKey, active: true })
      pulseTimer = window.setTimeout(pulse, pulseIntervalMs)
    }

    function stop() {
      window.clearTimeout(idleTimer)
      window.clearTimeout(pulseTimer)
      active = false
      if (announced && watching && socket.connected) {
        socket.volatile.emit('typing:activity', { roomKey, active: false })
      }
      announced = false
    }

    function changed(draft: string) {
      if (!draft.trim() || document.hidden) {
        stop()
        return
      }

      active = true
      window.clearTimeout(idleTimer)
      idleTimer = window.setTimeout(stop, localIdleMs)
      pulse()
    }

    function visibilityChanged() {
      if (document.hidden) stop()
    }

    composer.current = { changed, stop }
    socket.on('typing:changed', receive)
    document.addEventListener('visibilitychange', visibilityChanged)

    async function subscribe() {
      try {
        const accepted = await socket.timeout(4000).emitWithAck('typing:watch', roomKey)
        if (!disposed && accepted) {
          watching = true
          pulse()
        }
      } catch {
        // The room will be subscribed again after a reconnect or room change.
      }
    }
    void subscribe()

    return () => {
      disposed = true
      stop()
      composer.current = null
      socket.off('typing:changed', receive)
      document.removeEventListener('visibilitychange', visibilityChanged)
      for (const timer of expiryTimers.values()) window.clearTimeout(timer)
      setRemote((previous) => previous.length > 0 ? [] : previous)
    }
  }, [ready, roomKey, ownUserId, connectionVersion])

  const names = ready
    ? [...new Map(remote.filter((event) => event.roomKey === roomKey)
      .map((event) => [event.userId, event.username])).values()]
    : []

  return {
    names,
    changed: (draft: string) => composer.current?.changed(draft),
    stop: () => composer.current?.stop(),
  }
}