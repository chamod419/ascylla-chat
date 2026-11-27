import { Router, json } from 'express'
import { MongoServerError, type Db, type Filter } from 'mongodb'
import type { ChatSession } from './auth.js'

interface StoredMessage {
  _id: string
  room?: string
  conversationId?: string
  spaceId?: string
  senderId: string
  sentAt: string
}

interface ReadState {
  _id: string
  cursor: string
}

interface MemberRoom {
  _id: string
  memberIds: string[]
}

interface RoomScope {
  key: string
  kind: 'general' | 'direct' | 'space'
  id: string
}

const batchSize = 25
const countLimit = 100

function parseRoomKey(value: unknown): RoomScope | null {
  if (value === 'general') return { key: value, kind: 'general', id: value }
  if (typeof value !== 'string' || value.length > 135) return null

  const [kind, id, extra] = value.split('/')
  if (extra !== undefined || (kind !== 'direct' && kind !== 'space')) return null
  if (!id || !/^[a-zA-Z0-9:_-]{1,128}$/.test(id)) return null

  return { key: value, kind, id }
}

function stateId(userId: string, key: string) {
  return userId + '/' + key
}

function messageScope(room: RoomScope): Filter<StoredMessage> {
  if (room.kind === 'direct') return { conversationId: room.id }
  if (room.kind === 'space') return { spaceId: room.id }
  return { room: 'general' }
}

function afterCursor(cursor: string | undefined): Filter<StoredMessage> {
  if (!cursor) return {}
  const separator = cursor.indexOf('|')
  const sentAt = cursor.slice(0, separator)
  const id = cursor.slice(separator + 1)

  return {
    $or: [
      { sentAt: { $gt: sentAt } },
      { sentAt, _id: { $gt: id } },
    ],
  }
}

export function createUnreadRouter(
  db: Db,
  lookup: (cookies: unknown) => Promise<ChatSession | null>,
  notify: (userId: string, roomKey: string) => void,
) {
  const messages = {
    general: db.collection<StoredMessage>('messages'),
    direct: db.collection<StoredMessage>('direct_messages'),
    space: db.collection<StoredMessage>('space_messages'),
  }

  const memberships = {
    direct: db.collection<MemberRoom>('direct_conversations'),
    space: db.collection<MemberRoom>('spaces'),
  }

  const reads = db.collection<ReadState>('chat_read_states')
  const router = Router()

  async function allowedRooms(rooms: RoomScope[], userId: string) {
    async function findMembers(kind: 'direct' | 'space') {
      const ids = rooms.filter((room) => room.kind === kind).map((room) => room.id)
      if (ids.length === 0) return new Set<string>()

      const rows = await memberships[kind].find(
        { _id: { $in: ids }, memberIds: userId },
        { projection: { _id: 1 } },
      ).toArray()

      return new Set(rows.map((row) => row._id))
    }

    const [direct, space] = await Promise.all([findMembers('direct'), findMembers('space')])
    const allowed = { direct, space }
    return rooms.filter((room) => room.kind === 'general' || allowed[room.kind].has(room.id))
  }

  router.use(async (req, res, next) => {
    res.set('Cache-Control', 'no-store')

    const session = await lookup(req.cookies)
    if (!session) {
      res.status(401).json({ error: 'Please sign in.' })
      return
    }

    if (req.method === 'POST' && !req.is('application/json')) {
      res.status(415).json({ error: 'Use application/json.' })
      return
    }

    res.locals.userId = session.user.id
    next()
  })

  router.use(json({ limit: '8kb' }))

  router.get('/receipts', async (req, res) => {
    const room = parseRoomKey(req.query.roomKey)
    if (!room || room.kind === 'general') {
      res.status(400).json({ error: 'Choose a direct message or a space.' })
      return
    }

    const userId: string = res.locals.userId
    const thread = await memberships[room.kind].findOne(
      { _id: room.id, memberIds: userId },
      { projection: { memberIds: 1 } },
    )

    if (!thread) {
      res.status(404).json({ error: 'Conversation unavailable.' })
      return
    }

    const ids = thread.memberIds
      .filter((memberId) => memberId !== userId)
      .map((memberId) => stateId(memberId, room.key))

    const states = await reads.find(
      { _id: { $in: ids } },
      { projection: { _id: 0, cursor: 1 }, maxTimeMS: 5000 },
    ).toArray()

    res.json({ cursors: states.map((state) => state.cursor) })
  })

  router.post('/counts', async (req, res) => {
    const keys: unknown = req.body?.keys
    if (!Array.isArray(keys) || keys.length === 0 || keys.length > batchSize) {
      res.status(400).json({ error: 'Send 1–25 conversation keys.' })
      return
    }

    const rooms: RoomScope[] = []
    for (const key of new Set<unknown>(keys)) {
      const room = parseRoomKey(key)
      if (!room) {
        res.status(400).json({ error: 'Invalid conversation key.' })
        return
      }
      rooms.push(room)
    }

    const userId: string = res.locals.userId
    const allowed = await allowedRooms(rooms, userId)
    const states = await reads.find({
      _id: { $in: allowed.map((room) => stateId(userId, room.key)) },
    }).toArray()
    const cursors = new Map(states.map((state) => [state._id, state.cursor]))

    const counts = await Promise.all(allowed.map(async (room) => {
      const count = await messages[room.kind].countDocuments({
        ...messageScope(room),
        ...afterCursor(cursors.get(stateId(userId, room.key))),
        senderId: { $ne: userId },
      }, { limit: countLimit, maxTimeMS: 5000 })

      return [room.key, count] as const
    }))

    res.json({ counts: Object.fromEntries(counts) })
  })

  router.post('/mark', async (req, res) => {
    const room = parseRoomKey(req.body?.roomKey)
    const messageId: unknown = req.body?.messageId

    if (!room || typeof messageId !== 'string' || !messageId || messageId.length > 128) {
      res.status(400).json({ error: 'Invalid conversation or message.' })
      return
    }

    const userId: string = res.locals.userId
    if ((await allowedRooms([room], userId)).length === 0) {
      res.status(404).json({ error: 'Conversation unavailable.' })
      return
    }

    const message = await messages[room.kind].findOne(
      { ...messageScope(room), _id: messageId },
      { projection: { sentAt: 1 } },
    )

    if (!message) {
      res.status(404).json({ error: 'Message unavailable.' })
      return
    }

    const filter = { _id: stateId(userId, room.key) }
    const update = { $max: { cursor: message.sentAt + '|' + message._id } }

    let changed: boolean
    try {
      const result = await reads.updateOne(filter, update, { upsert: true })
      changed = result.upsertedCount > 0 || result.modifiedCount > 0
    } catch (error) {
      if (!(error instanceof MongoServerError && error.code === 11000)) throw error
      const result = await reads.updateOne(filter, update)
      changed = result.modifiedCount > 0
    }

    if (changed) notify(userId, room.key)
    res.sendStatus(204)
  })

  return router
}