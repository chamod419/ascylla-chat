import { randomUUID } from 'node:crypto'
import { Router } from 'express'
import type { Db } from 'mongodb'
import type { ChatMessage, ChatUser } from '../../shared/chat.js'
import { sendEmail } from './mailer.js'

export interface DmEmailJob {
  recipientId: string
  runAt: Date
  attempts: number
  leaseId?: string
}

interface StoredDirectMessage extends ChatMessage {
  _id: string
  conversationId: string
  emailJob?: DmEmailJob
  emailResult?: 'accepted' | 'skipped' | 'failed'
}

interface Recipient {
  _id: string
  verifiedEmail?: { address: string }
  dmEmailEnabledAt?: Date
  dmEmailNextAt?: Date
  dmEmailReservedFor?: string
}

interface ReadState {
  _id: string
  cursor: string
}

interface DirectThread {
  _id: string
  memberIds: string[]
}

const delayMs = 60_000
const leaseMs = 120_000
const cooldownMs = 10 * 60_000
const maxAgeMs = 24 * 60 * 60_000
const maxAttempts = 3

function getPublicUrl() {
  const value = process.env.APP_PUBLIC_URL?.trim()
  if (!value) return null

  try {
    const url = new URL(value)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (url.username || url.password || url.hash || url.search) return null
    if (url.protocol === 'https:') return url.href
    if (url.protocol === 'http:' && local && process.env.NODE_ENV !== 'production') {
      return url.href
    }
    return null
  } catch {
    return null
  }
}

export async function createDmEmail(db: Db) {
  const publicUrl = getPublicUrl()
  const users = db.collection<Recipient>('users')
  const messages = db.collection<StoredDirectMessage>('direct_messages')
  const reads = db.collection<ReadState>('chat_read_states')
  const threads = db.collection<DirectThread>('direct_conversations')
  const router = Router()

  if (publicUrl) {
    await messages.createIndex(
      { 'emailJob.runAt': 1 },
      { partialFilterExpression: { 'emailJob.runAt': { $exists: true } } },
    )
  }

  async function preference(userId: string) {
    const user = await users.findOne({ _id: userId }, {
      projection: { dmEmailEnabledAt: 1 },
    })

    return {
      available: publicUrl !== null,
      enabled: Boolean(user?.dmEmailEnabledAt),
    }
  }

  // The parent direct-message router authenticates requests and parses JSON.
  router.get('/', async (_req, res) => {
    const me: ChatUser = res.locals.user
    res.json(await preference(me.id))
  })

  router.post('/', async (req, res) => {
    const me: ChatUser = res.locals.user
    const enabled: unknown = req.body?.enabled

    if (typeof enabled !== 'boolean') {
      res.status(400).json({ error: 'Choose whether to enable DM emails.' })
      return
    }

    if (enabled) {
      if (!publicUrl) {
        res.status(503).json({ error: 'DM email notifications are unavailable.' })
        return
      }

      const account = await users.findOneAndUpdate({
        _id: me.id,
        'verifiedEmail.address': { $type: 'string' },
      }, [
        {
          $set: {
            dmEmailEnabledAt: { $ifNull: ['$dmEmailEnabledAt', '$$NOW'] },
          },
        },
      ], { returnDocument: 'after', includeResultMetadata: false })

      if (!account) {
        res.status(409).json({ error: 'Verify your email address first.' })
        return
      }
    } else {
      await users.updateOne({ _id: me.id }, { $unset: { dmEmailEnabledAt: '' } })
    }

    res.json(await preference(me.id))
  })

  function newJob(recipientId: string): DmEmailJob | undefined {
    if (!publicUrl) return undefined
    return { recipientId, runAt: new Date(Date.now() + delayMs), attempts: 0 }
  }

  async function processJobs(link: string) {
    for (let index = 0; index < 12; index++) {
      const leaseId = randomUUID()
      const now = new Date()
      const message = await messages.findOneAndUpdate(
        { 'emailJob.runAt': { $lte: now } },
        {
          $set: {
            'emailJob.leaseId': leaseId,
            'emailJob.runAt': new Date(now.getTime() + leaseMs),
          },
          $inc: { 'emailJob.attempts': 1 },
        },
        {
          sort: { 'emailJob.runAt': 1 },
          returnDocument: 'after',
          includeResultMetadata: false,
        },
      )
      const job = message?.emailJob
      if (!message || !job) return

      const lease = { _id: message._id, 'emailJob.leaseId': leaseId }

      async function finish(result: NonNullable<StoredDirectMessage['emailResult']>) {
        await messages.updateOne(lease, {
          $set: { emailResult: result },
          $unset: { emailJob: '' },
        })
      }

      if (job.attempts > maxAttempts) {
        await finish('failed')
        continue
      }

      const sentAt = new Date(message.sentAt)
      if (now.getTime() - sentAt.getTime() > maxAgeMs) {
        await finish('skipped')
        continue
      }

      try {
        const [thread, read] = await Promise.all([
          threads.findOne({
            _id: message.conversationId,
            memberIds: { $all: [message.senderId, job.recipientId] },
          }, { projection: { _id: 1 } }),
          reads.findOne({ _id: job.recipientId + '/direct/' + message.conversationId }),
        ])

        const cursor = message.sentAt + '|' + message._id
        if (!thread || (read && read.cursor >= cursor)) {
          await finish('skipped')
          continue
        }

        const reservedAt = new Date()
        const recipient = await users.findOneAndUpdate({
          _id: job.recipientId,
          'verifiedEmail.address': { $type: 'string' },
          dmEmailEnabledAt: { $lte: sentAt },
          $or: [
            { dmEmailNextAt: { $exists: false } },
            { dmEmailNextAt: { $lte: reservedAt } },
            { dmEmailReservedFor: message._id },
          ],
        }, {
          $set: {
            dmEmailNextAt: new Date(reservedAt.getTime() + cooldownMs),
            dmEmailReservedFor: message._id,
          },
        }, {
          projection: { 'verifiedEmail.address': 1 },
          returnDocument: 'after',
          includeResultMetadata: false,
        })

        const address = recipient?.verifiedEmail?.address
        if (!address) {
          await finish('skipped')
          continue
        }

        await sendEmail({
          to: address,
          subject: 'You have an unread message in Ascylla Chat',
          text: [
            'You have an unread direct message in Ascylla Chat.',
            link,
            'You can turn off these notifications in Email settings.',
          ].join('\n\n'),
        })
      } catch {
        if (job.attempts >= maxAttempts) {
          await finish('failed')
        } else {
          await messages.updateOne(lease, {
            $set: {
              'emailJob.runAt': new Date(Date.now() + delayMs * job.attempts),
            },
            $unset: { 'emailJob.leaseId': '' },
          })
        }
        continue
      }

      await finish('accepted')
    }
  }

  function start() {
    if (!publicUrl) return
    const link = publicUrl
    let running = false

    async function tick() {
      if (running) return
      running = true
      try {
        await processJobs(link)
      } catch {
        console.error('DM email worker could not process notifications.')
      } finally {
        running = false
      }
    }

    setInterval(() => { void tick() }, 5000).unref()
  }

  return { router, newJob, start }
}