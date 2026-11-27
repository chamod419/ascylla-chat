import type { Db } from 'mongodb'
import type { Socket } from 'socket.io'
import type {
  ClientToServerEvents, ServerToClientEvents, TypingActivity, TypingUpdate,
} from '../../shared/chat.js'
import type { ChatSession } from './auth.js'

type ChatSocket = Socket<ClientToServerEvents, ServerToClientEvents, {}, { session: ChatSession }>
type WatchRequest = { roomKey: string; reply: (accepted: boolean) => void }
type Members = { _id: string; memberIds: string[] }

const typingLifetimeMs = 5000
const minPulseIntervalMs = 750

function channel(key: string) {
  return 'typing:' + key
}

export function createTyping(db: Db) {
  const direct = db.collection<Members>('direct_conversations')
  const spaces = db.collection<Members>('spaces')

  async function canWatch(key: string, userId: string) {
    if (key === 'general') return true
    const match = /^(direct|space)\/([a-zA-Z0-9:_-]{1,128})$/.exec(key)
    if (!match) return false

    const [, kind, id] = match
    const collection = kind === 'direct' ? direct : spaces
    const membership = await collection.findOne(
      { _id: id, memberIds: userId },
      { projection: { _id: 1 }, maxTimeMS: 2500 },
    )
    return Boolean(membership)
  }

  return function attachTyping(socket: ChatSocket) {
    const { user } = socket.data.session
    let watched: string | null = null
    let pending: WatchRequest | undefined
    let switching = false
    let lastPulseAt = Number.NEGATIVE_INFINITY
    let expiry: NodeJS.Timeout | undefined

    function broadcast(roomKey: string, active: boolean) {
      const event: TypingUpdate = {
        roomKey,
        sourceId: socket.id,
        userId: user.id,
        username: user.username,
        active,
      }

      socket.to(channel(roomKey)).except('user:' + user.id).volatile.emit('typing:changed', event)
    }

    function stopTyping() {
      if (!expiry) return
      clearTimeout(expiry)
      expiry = undefined
      if (watched) broadcast(watched, false)
    }

    async function applyWatchRequests() {
      if (switching) return
      switching = true

      try {
        while (pending && socket.connected) {
          const request = pending
          pending = undefined

          try {
            if (watched !== request.roomKey) {
              stopTyping()
              if (watched) {
                const previous = watched
                watched = null
                await socket.leave(channel(previous))
              }

              const allowed = await canWatch(request.roomKey, user.id)
              if (!allowed || pending || !socket.connected) {
                request.reply(false)
                continue
              }

              await socket.join(channel(request.roomKey))
              watched = request.roomKey
            }

            request.reply(socket.connected && !pending)
          } catch {
            request.reply(false)
          }
        }
      } finally {
        switching = false
      }
    }

    socket.on('typing:watch', (roomKey, reply) => {
      if (typeof reply !== 'function') return
      if (typeof roomKey !== 'string' || roomKey.length > 135) {
        reply(false)
        return
      }
      pending?.reply(false)
      pending = { roomKey, reply }
      void applyWatchRequests()
    })

    socket.on('typing:activity', (event: TypingActivity) => {
      if (!watched || switching || !event ||
          event.roomKey !== watched || typeof event.active !== 'boolean') return

      if (!event.active) {
        stopTyping()
        return
      }

      const now = performance.now()
      if (now - lastPulseAt < minPulseIntervalMs) return
      lastPulseAt = now

      clearTimeout(expiry)
      expiry = setTimeout(stopTyping, typingLifetimeMs)
      broadcast(watched, true)
    })

    socket.once('disconnecting', () => {
      pending = undefined
      stopTyping()
    })
  }
}