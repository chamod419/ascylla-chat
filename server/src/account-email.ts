import { createHmac, randomInt, randomUUID } from 'node:crypto'
import { Router, json } from 'express'
import { rateLimit } from 'express-rate-limit'
import type { Db } from 'mongodb'
import type { EmailSettings } from '../../shared/chat.js'
import type { ChatSession } from './auth.js'
import { sendEmail } from './mailer.js'

interface Verification {
  id: string
  address: string
  codeHash: string
  expiresAt: Date
  attemptsLeft: number
}

interface AccountEmailRecord {
  _id: string
  verifiedEmail?: { address: string; verifiedAt: Date }
  emailVerification?: Verification
  nextEmailVerificationAt?: Date
}

const resendMs = 60_000
const expiryMs = 10 * 60_000
const attemptLimit = 5
const emailPattern = /^[a-z0-9!#$%&'*+\/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+\/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i

function normalizeAddress(value: unknown) {
  if (typeof value !== 'string') return null
  const address = value.trim()
  const at = address.indexOf('@')
  if (address.length > 254 || at > 64 || !emailPattern.test(address)) return null
  return address.slice(0, at + 1) + address.slice(at + 1).toLowerCase()
}

function codeHash(secret: string, id: string, address: string, code: string) {
  return createHmac('sha256', Buffer.from(secret, 'hex'))
    .update(JSON.stringify([id, address, code]))
    .digest('hex')
}

export function createAccountEmailRouter(
  db: Db,
  lookup: (cookies: unknown) => Promise<ChatSession | null>,
) {
  const users = db.collection<AccountEmailRecord>('users')
  const router = Router()
  const secret = process.env.EMAIL_VERIFICATION_SECRET ?? ''
  const canVerify = /^[a-f0-9]{64}$/i.test(secret)
  const sendLimit = rateLimit({
    windowMs: 15 * 60_000,
    limit: 12,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many email requests. Try again later.' },
  })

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
  router.use(json({ limit: '4kb' }))

  async function settings(userId: string): Promise<EmailSettings> {
    const user = await users.findOne({ _id: userId }, {
      projection: {
        'verifiedEmail.address': 1,
        'emailVerification.id': 1,
        'emailVerification.address': 1,
        'emailVerification.expiresAt': 1,
        'emailVerification.attemptsLeft': 1,
      },
    })
    const pending = user?.emailVerification
    return {
      verifiedAddress: user?.verifiedEmail?.address ?? null,
      pending: pending && pending.attemptsLeft > 0 && pending.expiresAt.getTime() > Date.now()
        ? { id: pending.id, address: pending.address, expiresAt: pending.expiresAt.toISOString() }
        : null,
    }
  }

  router.get('/', async (_req, res) => {
    const userId: string = res.locals.userId
    res.json(await settings(userId))
  })

  router.post('/request', sendLimit, async (req, res) => {
    if (!canVerify) {
      res.status(503).json({ error: 'Email verification is temporarily unavailable.' })
      return
    }
    const address = normalizeAddress(req.body?.email)
    if (!address) {
      res.status(400).json({ error: 'Enter one valid email address.' })
      return
    }
    const userId: string = res.locals.userId
    const now = new Date()
    const id = randomUUID()
    const code = randomInt(0, 100_000_000).toString().padStart(8, '0')
    const expiresAt = new Date(now.getTime() + expiryMs)
    const result = await users.updateOne({
      _id: userId,
      'verifiedEmail.address': { $ne: address },
      $or: [
        { nextEmailVerificationAt: { $exists: false } },
        { nextEmailVerificationAt: { $lte: now } },
      ],
    }, {
      $set: {
        emailVerification: {
          id, address, codeHash: codeHash(secret, id, address, code),
          expiresAt, attemptsLeft: attemptLimit,
        },
        nextEmailVerificationAt: new Date(now.getTime() + resendMs),
      },
    })

    if (!result.matchedCount) {
      const current = await settings(userId)
      if (current.verifiedAddress === address) {
        res.status(409).json({ error: 'This address is already verified.' })
      } else {
        res.status(429).set('Retry-After', '60').json({
          error: 'Wait up to a minute before requesting another code.',
        })
      }
      return
    }

    try {
      await sendEmail({
        to: address,
        subject: 'Verify your Ascylla Chat email',
        text: [
          'Enter this code in Ascylla Chat to verify your email address:',
          code,
          'The code expires in 10 minutes.',
          'If you did not request this code, you can ignore this email.',
        ].join('\n\n'),
      })
    } catch {
      // A timeout can happen after the provider accepts the message.
      res.status(503).json({
        error: 'Email delivery could not be confirmed. Check your inbox or request a new code in a minute.',
        settings: await settings(userId),
      })
      return
    }
    res.status(202).json(await settings(userId))
  })

  router.post('/verify', async (req, res) => {
    if (!canVerify) {
      res.status(503).json({ error: 'Email verification is temporarily unavailable.' })
      return
    }
    const { id, code } = req.body ?? {}
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) ||
        typeof code !== 'string' || !/^\d{8}$/.test(code)) {
      res.status(400).json({ error: 'Enter the eight-digit verification code.' })
      return
    }

    const userId: string = res.locals.userId
    const user = await users.findOne({ _id: userId, 'emailVerification.id': id }, {
      projection: { 'emailVerification.address': 1 },
    })
    const address = user?.emailVerification?.address
    if (!address) {
      res.status(400).json({ error: 'This code is invalid or expired.', settings: await settings(userId) })
      return
    }

    const expected = codeHash(secret, id, address, code)
    const active = {
      _id: userId,
      'emailVerification.id': id,
      'emailVerification.expiresAt': { $gt: new Date() },
      'emailVerification.attemptsLeft': { $gt: 0 },
    }
    const verified = await users.updateOne({ ...active, 'emailVerification.codeHash': expected }, {
      $set: { verifiedEmail: { address, verifiedAt: new Date() } },
      $unset: { emailVerification: '' },
    })

    if (!verified.matchedCount) {
      await users.updateOne({ ...active, 'emailVerification.codeHash': { $ne: expected } }, {
        $inc: { 'emailVerification.attemptsLeft': -1 },
      })
      res.status(400).json({ error: 'This code is invalid or expired.', settings: await settings(userId) })
      return
    }

    res.json(await settings(userId))
  })

  return router
}