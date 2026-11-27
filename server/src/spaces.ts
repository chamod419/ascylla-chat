import { randomUUID } from 'node:crypto'
import { Router, json } from 'express'
import type { Db } from 'mongodb'
import type { ChatSession } from './auth.js'
import { sendMessagePage } from './history.js'
import { writeMessage } from './message-write.js'
import type { ChatUser, ChatMessage, Space, SpaceEvent } from '../../shared/chat.js'

interface SpaceRecord {
  _id: string
  name: string
  ownerId: string
  memberIds: string[]
  members: ChatUser[]
  createdAt: Date
}

interface StoredSpaceMessage extends ChatMessage {
  _id: string
  spaceId: string
}

interface Notifications {
  listChanged: (userIds: string[]) => void
  messageCreated: (userIds: string[], event: SpaceEvent) => void
}

function describe(space: SpaceRecord): Space {
  return { id: space._id, name: space.name, ownerId: space.ownerId, members: space.members }
}

export async function createSpacesRouter(
  db: Db,
  lookup: (cookies: unknown) => Promise<ChatSession | null>,
  notify: Notifications,
) {
  const spaces = db.collection<SpaceRecord>('spaces')
  const messages = db.collection<StoredSpaceMessage>('space_messages')
  const users = db.collection<{ _id: string; username: string }>('users')

  await spaces.createIndex({ memberIds: 1, createdAt: -1 })
  await messages.createIndex({ spaceId: 1, sentAt: -1, _id: -1 })

  const router = Router()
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

    res.locals.user = session.user
    next()
  })

  router.use(json({ limit: '16kb' }))

  router.get('/', async (_req, res) => {
    const me: ChatUser = res.locals.user
    const rows = await spaces.find({ memberIds: me.id })
      .sort({ createdAt: -1, _id: -1 }).toArray()
    res.json({ spaces: rows.map(describe) })
  })

  router.post('/', async (req, res) => {
    const me: ChatUser = res.locals.user
    const rawName: unknown = req.body?.name
    const input: unknown = req.body?.usernames
    const name = typeof rawName === 'string' ? rawName.trim() : ''

    if (!name || name.length > 80 || !Array.isArray(input) || !input.every((value) => typeof value === 'string')) {
      res.status(400).json({ error: 'Enter a space name (up to 80 characters) and a list of usernames.' })
      return
    }

    const names = [...new Set<string>(input.map((value: string) => value.trim().toLowerCase()))]
      .filter((value) => value !== me.username)

    if (!names.length || names.length > 99 || names.some((value) => !/^[a-z0-9_]{3,32}$/.test(value))) {
      res.status(400).json({ error: 'Choose 1–99 other registered usernames.' })
      return
    }

    const rows = await users.find({ username: { $in: names } }, {
      projection: { username: 1 },
    }).toArray()

    const found = new Set(rows.map((row) => row.username))
    const missing = names.filter((username) => !found.has(username))

    if (missing.length) {
      res.status(400).json({ error: 'Unknown usernames: ' + missing.join(', ') })
      return
    }

    const members = [me, ...rows.map((row) => ({ id: row._id, username: row.username }))]
    const record: SpaceRecord = {
      _id: randomUUID(),
      name,
      ownerId: me.id,
      members,
      memberIds: members.map((member) => member.id),
      createdAt: new Date(),
    }

    await spaces.insertOne(record)
    notify.listChanged(record.memberIds)
    res.status(201).json({ space: describe(record) })
  })

  router.get('/:id/messages', async (req, res) => {
    const me: ChatUser = res.locals.user
    const space = await spaces.findOne(
      { _id: req.params.id, memberIds: me.id },
      { projection: { _id: 1 } },
    )

    if (!space) {
      res.status(404).json({ error: 'Space unavailable.' })
      return
    }

    await sendMessagePage(req, res, (range) => messages.find({ spaceId: space._id, ...range }))
  })

  router.post('/:id/messages', async (req, res) => {
    const me: ChatUser = res.locals.user
    const space = await spaces.findOne({ _id: req.params.id, memberIds: me.id })

    if (!space) {
      res.status(404).json({ error: 'Space unavailable.' })
      return
    }

    const result = await writeMessage(
      req.body,
      me,
      'space/' + space._id,
      (message) => messages.insertOne({ ...message, _id: message.id, spaceId: space._id }),
      (id) => messages.findOne({ _id: id, spaceId: space._id, senderId: me.id }),
    )

    if (!result.ok) {
      res.status(result.status).json({ error: result.error, retryable: result.retryable })
      return
    }

    notify.messageCreated(space.memberIds, { spaceId: space._id, message: result.message })
    res.status(result.created ? 201 : 200).json({ message: result.message })
  })

  return router
}