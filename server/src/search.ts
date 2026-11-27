import { Router, json } from 'express'
import { rateLimit } from 'express-rate-limit'
import type { Collection, Db, Filter } from 'mongodb'
import type { ChatMessage, ChatUser, SearchHit, SearchRoom } from '../../shared/chat.js'
import type { ChatSession } from './auth.js'

interface StoredMessage extends Omit<ChatMessage, 'id'> {
  _id: string
  room?: string
  conversationId?: string
  spaceId?: string
}

interface DirectThread {
  _id: string
  memberIds: string[]
  members: ChatUser[]
}

interface SpaceRecord extends DirectThread {
  name: string
}

interface MessageScope {
  collection: Collection<StoredMessage>
  filter: Filter<StoredMessage>
}

const general: SearchRoom = { kind: 'general', id: 'general', title: 'General' }
const newestFirst = { sentAt: -1, _id: -1 } as const
const oldestFirst = { sentAt: 1, _id: 1 } as const
const pageSize = 30
const contextSize = 10
const timeout = { maxTimeMS: 5000 }

function toMessage(row: StoredMessage): ChatMessage {
  return {
    id: row._id,
    senderId: row.senderId,
    senderName: row.senderName,
    text: row.text,
    sentAt: row.sentAt,
  }
}

function makeSnippet(text: string, phrase: string) {
  const match = text.toLowerCase().indexOf(phrase.toLowerCase())
  const start = Math.max(0, match - 48)
  const excerpt = text.slice(start, start + 220)
  return (start > 0 ? '…' : '') + excerpt + (start + excerpt.length < text.length ? '…' : '')
}

function toHit(room: SearchRoom, row: StoredMessage, phrase: string): SearchHit {
  return {
    room,
    messageId: row._id,
    senderName: row.senderName ?? 'Guest',
    sentAt: row.sentAt,
    snippet: makeSnippet(row.text, phrase),
  }
}

function newestHitFirst(a: SearchHit, b: SearchHit) {
  if (a.sentAt !== b.sentAt) return a.sentAt > b.sentAt ? -1 : 1
  if (a.messageId !== b.messageId) return a.messageId > b.messageId ? -1 : 1
  return a.room.kind.localeCompare(b.room.kind)
}

export async function createSearchRouter(
  db: Db,
  lookup: (cookies: unknown) => Promise<ChatSession | null>,
) {
  const generalMessages = db.collection<StoredMessage>('messages')
  const directMessages = db.collection<StoredMessage>('direct_messages')
  const spaceMessages = db.collection<StoredMessage>('space_messages')
  const directThreads = db.collection<DirectThread>('direct_conversations')
  const spaces = db.collection<SpaceRecord>('spaces')

  await Promise.all([generalMessages, directMessages, spaceMessages].map((collection) =>
    collection.createIndex({ text: 'text' }, { default_language: 'none' }),
  ))

  async function scopeFor(key: string, userId: string): Promise<MessageScope | null> {
    if (key === 'general') {
      return { collection: generalMessages, filter: { room: 'general' } }
    }

    const match = /^(direct|space)\/([a-zA-Z0-9:_-]{1,128})$/.exec(key)
    if (!match) return null

    const [, kind, id] = match
    const isDirect = kind === 'direct'
    const records = isDirect ? directThreads : spaces
    const member = await records.findOne({ _id: id, memberIds: userId }, {
      ...timeout, projection: { _id: 1 },
    })
    if (!member) return null

    return isDirect
      ? { collection: directMessages, filter: { conversationId: id } }
      : { collection: spaceMessages, filter: { spaceId: id } }
  }

  const router = Router()
  router.use(async (req, res, next) => {
    res.set('Cache-Control', 'no-store')
    const session = await lookup(req.cookies)
    if (!session) {
      res.status(401).json({ error: 'Please sign in.' })
      return
    }
    res.locals.user = session.user
    next()
  })

  const searchLimit = rateLimit({
    windowMs: 60_000,
    limit: 30,
    keyGenerator: (_req, res) => (res.locals.user as ChatUser).id,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many searches. Try again in a minute.' },
  })

  router.post('/', searchLimit, json({ limit: '2kb' }), async (req, res) => {
    const raw: unknown = req.body?.q
    const phrase = typeof raw === 'string' ? raw.replace(/"/g, '').trim() : ''
    if (phrase.length < 2 || phrase.length > 120 || !/[\p{L}\p{N}]/u.test(phrase)) {
      res.status(400).json({ error: 'Enter a word or phrase of 2–120 characters.' })
      return
    }

    const me = res.locals.user as ChatUser
    try {
      const [myThreads, mySpaces] = await Promise.all([
        directThreads.find({ memberIds: me.id }, { ...timeout, projection: { members: 1 } }).toArray(),
        spaces.find({ memberIds: me.id }, { ...timeout, projection: { members: 1, name: 1 } }).toArray(),
      ])

      const directRooms = new Map<string, SearchRoom>()
      for (const thread of myThreads) {
        const peer = thread.members.find((member) => member.id !== me.id)
        if (peer) directRooms.set(thread._id, { kind: 'direct', id: thread._id, title: peer.username })
      }

      const spaceRooms = new Map<string, SearchRoom>(mySpaces.map((space) => [space._id, {
        kind: 'space', id: space._id, title: space.name, members: space.members.map((member) => member.username),
      }]))

      const textQuery = { $text: { $search: '"' + phrase + '"', $language: 'none' } }
      function find(collection: Collection<StoredMessage>, filter: Filter<StoredMessage>) {
        return collection.find({ ...filter, ...textQuery }, timeout)
          .sort(newestFirst).limit(pageSize).toArray()
      }

      const [generalRows, directRows, spaceRows] = await Promise.all([
        find(generalMessages, { room: 'general' }),
        directRooms.size > 0 ? find(directMessages, { conversationId: { $in: [...directRooms.keys()] } }) : [],
        spaceRooms.size > 0 ? find(spaceMessages, { spaceId: { $in: [...spaceRooms.keys()] } }) : [],
      ])

      const matches = generalRows.map((row) => toHit(general, row, phrase))
      for (const row of directRows) {
        const room = row.conversationId && directRooms.get(row.conversationId)
        if (room) matches.push(toHit(room, row, phrase))
      }
      for (const row of spaceRows) {
        const room = row.spaceId && spaceRooms.get(row.spaceId)
        if (room) matches.push(toHit(room, row, phrase))
      }

      res.json({ results: matches.sort(newestHitFirst).slice(0, pageSize) })
    } catch {
      res.status(503).json({ error: 'Search is temporarily unavailable. Try a more specific phrase.' })
    }
  })

  router.get('/context', searchLimit, async (req, res) => {
    const { roomKey, messageId } = req.query
    if (typeof roomKey !== 'string' || roomKey.length > 135 ||
        typeof messageId !== 'string' || messageId.length === 0 || messageId.length > 128) {
      res.status(400).json({ error: 'Invalid conversation or message.' })
      return
    }

    const me = res.locals.user as ChatUser
    try {
      const scope = await scopeFor(roomKey, me.id)
      const anchor = scope && await scope.collection.findOne({ ...scope.filter, _id: messageId }, timeout)
      if (!scope || !anchor) {
        res.status(404).json({ error: 'Message unavailable.' })
        return
      }

      const [before, after] = await Promise.all([
        scope.collection.find({
          ...scope.filter,
          $or: [
            { sentAt: { $lt: anchor.sentAt } },
            { sentAt: anchor.sentAt, _id: { $lt: anchor._id } },
          ],
        }, timeout).sort(newestFirst).limit(contextSize).toArray(),
        scope.collection.find({
          ...scope.filter,
          $or: [
            { sentAt: { $gt: anchor.sentAt } },
            { sentAt: anchor.sentAt, _id: { $gt: anchor._id } },
          ],
        }, timeout).sort(oldestFirst).limit(contextSize).toArray(),
      ])

      res.json({ messages: [...before.reverse(), anchor, ...after].map(toMessage) })
    } catch {
      res.status(503).json({ error: 'Message context is temporarily unavailable.' })
    }
  })

  return router
}