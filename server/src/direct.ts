import { Router, json } from 'express'
import { MongoServerError, type Db } from 'mongodb'
import type { ChatSession } from './auth.js'
import { createDmEmail, type DmEmailJob } from './dm-email.js'
import { sendMessagePage } from './history.js'
import { writeMessage } from './message-write.js'
import type {
  ChatMessage, ChatUser, DirectConversation, DirectEvent,
} from '../../shared/chat.js'

interface ThreadRecord {
  _id: string
  memberIds: string[]
  members: ChatUser[]
  createdAt: Date
}

interface DirectRecord extends ChatMessage {
  _id: string
  conversationId: string
  emailJob?: DmEmailJob
}

interface Notifications {
  listChanged: (userIds: string[]) => void
  messageCreated: (userIds: string[], event: DirectEvent) => void
}

function describe(thread: ThreadRecord, userId: string): DirectConversation {
  const peer = thread.members.find((member) => member.id !== userId)
  if (!peer) throw new Error('Direct conversation is missing its peer.')
  return { id: thread._id, peer }
}

export async function createDirectRouter(
  db: Db,
  lookup: (cookies: unknown) => Promise<ChatSession | null>,
  notify: Notifications,
) {
  const threads = db.collection<ThreadRecord>('direct_conversations')
  const messages = db.collection<DirectRecord>('direct_messages')
  const users = db.collection<{ _id: string; username: string }>('users')

  await threads.createIndex({ memberIds: 1, createdAt: -1 })
  await messages.createIndex({ conversationId: 1, sentAt: -1, _id: -1 })
  const email = await createDmEmail(db)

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
  router.use('/email-settings', email.router)

  router.get('/', async (_req, res) => {
    const me: ChatUser = res.locals.user
    const rows = await threads.find({ memberIds: me.id })
      .sort({ createdAt: -1, _id: -1 }).toArray()
    res.json({ conversations: rows.map((thread) => describe(thread, me.id)) })
  })

  router.post('/', async (req, res) => {
    const me: ChatUser = res.locals.user
    const input: unknown = req.body?.username
    const username = typeof input === 'string' ? input.trim().toLowerCase() : ''

    if (!/^[a-z0-9_]{3,32}$/.test(username) || username === me.username) {
      res.status(400).json({ error: 'Enter another member’s username.' })
      return
    }

    const peer = await users.findOne({ username }, { projection: { username: 1 } })
    if (!peer) {
      res.status(404).json({ error: 'User unavailable.' })
      return
    }

    const memberIds = [me.id, peer._id].sort()
    const id = memberIds.join(':')
    const thread: ThreadRecord = {
      _id: id,
      memberIds,
      members: [me, { id: peer._id, username: peer.username }],
      createdAt: new Date(),
    }

    try {
      await threads.updateOne({ _id: id }, { $setOnInsert: thread }, { upsert: true })
    } catch (error) {
      if (!(error instanceof MongoServerError && error.code === 11000)) throw error
    }

    notify.listChanged(memberIds)
    res.status(201).json({ conversation: describe(thread, me.id) })
  })

  router.get('/:id/messages', async (req, res) => {
    const me: ChatUser = res.locals.user
    const thread = await threads.findOne(
      { _id: req.params.id, memberIds: me.id },
      { projection: { _id: 1 } },
    )

    if (!thread) {
      res.status(404).json({ error: 'Conversation unavailable.' })
      return
    }

    await sendMessagePage(req, res, (range) => messages.find({
      conversationId: thread._id,
      ...range,
    }))
  })

  router.post('/:id/messages', async (req, res) => {
    const me: ChatUser = res.locals.user
    const thread = await threads.findOne({ _id: req.params.id, memberIds: me.id })

    if (!thread) {
      res.status(404).json({ error: 'Conversation unavailable.' })
      return
    }

    const recipientId = thread.memberIds.find((id) => id !== me.id)
    const result = await writeMessage(
      req.body,
      me,
      'direct/' + thread._id,
      (message) => {
        const emailJob = recipientId ? email.newJob(recipientId) : undefined

        return messages.insertOne({
          ...message,
          _id: message.id,
          conversationId: thread._id,
          ...(emailJob ? { emailJob } : {}),
        })
      },
      (id) => messages.findOne({ _id: id, conversationId: thread._id, senderId: me.id }),
    )

    if (!result.ok) {
      res.status(result.status).json({ error: result.error, retryable: result.retryable })
      return
    }

    notify.messageCreated(thread.memberIds, {
      conversationId: thread._id,
      message: result.message,
    })
    res.status(result.created ? 201 : 200).json({ message: result.message })
  })

  email.start()
  return router
}