import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Router, json, type CookieOptions } from 'express'
import { argon2id, hash, verify } from 'argon2'
import { rateLimit } from 'express-rate-limit'
import { MongoServerError, type Db } from 'mongodb'
import type { ChatUser } from '../../shared/chat.js'

interface UserRecord {
  _id: string
  username: string
  passwordHash: string
  createdAt: Date
}

interface SessionRecord {
  _id: string
  userId: string
  expiresAt: Date
}

interface SocketTicketRecord {
  _id: string
  sessionKey: string
  expiresAt: Date
}

export interface ChatSession {
  key: string
  user: ChatUser
  expiresAt: Date
}

const cookieName = 'ascylla_session'
const lifetime = 7 * 24 * 60 * 60 * 1000
const ticketLifetime = 30_000

const options: CookieOptions = {
  httpOnly: true,
  sameSite: 'lax',
  secure: process.env.NODE_ENV === 'production' || process.env.RENDER === 'true',
  path: '/',
}

const passwordOptions = {
  type: argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

function getKey(cookies: unknown) {
  if (!cookies || typeof cookies !== 'object' || !(cookieName in cookies)) return

  const token = cookies[cookieName]
  if (typeof token === 'string' && /^[a-f0-9]{64}$/.test(token)) {
    return digest(token)
  }
}

function credentials(body: unknown) {
  if (!body || typeof body !== 'object' || !('username' in body) || !('password' in body)) return
  if (typeof body.username !== 'string' || typeof body.password !== 'string') return

  const username = body.username.trim().toLowerCase()
  if (!/^[a-z0-9_]{3,32}$/.test(username) || body.password.length === 0) return

  return { username, password: body.password }
}

export async function createAuth(db: Db, disconnectSession: (key: string) => void) {
  const users = db.collection<UserRecord>('users')
  const sessions = db.collection<SessionRecord>('sessions')
  const tickets = db.collection<SocketTicketRecord>('socket_tickets')

  await users.createIndex({ username: 1 }, { unique: true })
  await sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
  await tickets.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })

  const dummy = await hash(randomBytes(32).toString('hex'), passwordOptions)

  async function lookupSessionKey(key: string): Promise<ChatSession | null> {
    const session = await sessions.findOne({ _id: key, expiresAt: { $gt: new Date() } })
    if (!session) return null

    const user = await users.findOne({ _id: session.userId }, { projection: { username: 1 } })
    if (!user) return null

    return { key, expiresAt: session.expiresAt, user: { id: user._id, username: user.username } }
  }

  async function lookup(cookies: unknown) {
    const key = getKey(cookies)
    return key ? lookupSessionKey(key) : null
  }

  async function consumeSocketTicket(value: unknown) {
    if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) return null

    const ticket = await tickets.findOneAndDelete(
      { _id: digest(value), expiresAt: { $gt: new Date() } },
      { includeResultMetadata: false },
    )

    return ticket ? lookupSessionKey(ticket.sessionKey) : null
  }

  async function revoke(cookies: unknown) {
    const key = getKey(cookies)
    if (!key) return

    await sessions.deleteOne({ _id: key })
    disconnectSession(key)
  }

  const router = Router()
  const limit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many attempts. Try again later.' },
  })

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store')
    if (req.method === 'POST' && !req.is('application/json')) {
      res.status(415).json({ error: 'Use application/json.' })
      return
    }
    next()
  })

  router.use(json({ limit: '4kb' }))

  router.post('/register', limit, async (req, res) => {
    const input = credentials(req.body)

    if (!input) {
      res.status(400).json({
        error: 'Use 3–32 letters, digits or underscores for the username and enter a password.',
      })
      return
    }

    const id = randomUUID()

    try {
      await users.insertOne({
        _id: id,
        username: input.username,
        passwordHash: await hash(input.password, passwordOptions),
        createdAt: new Date(),
      })
    } catch (error) {
      if (!(error instanceof MongoServerError) || error.code !== 11000) throw error
      res.status(409).json({ error: 'Username is already in use.' })
      return
    }

    res.status(201).json({ user: { id, username: input.username } })
  })

  router.post('/login', limit, async (req, res) => {
    const input = credentials(req.body)
    const user = input && await users.findOne({ username: input.username })
    const valid = input && await verify(user?.passwordHash ?? dummy, input.password)

    if (!user || !valid) {
      res.status(401).json({ error: 'Invalid username or password.' })
      return
    }

    await revoke(req.cookies)

    const token = randomBytes(32).toString('hex')
    await sessions.insertOne({
      _id: digest(token),
      userId: user._id,
      expiresAt: new Date(Date.now() + lifetime),
    })

    res.cookie(cookieName, token, { ...options, maxAge: lifetime })
    res.json({ user: { id: user._id, username: user.username } })
  })

  const limitTickets = rateLimit({
    windowMs: 60_000,
    limit: 30,
    keyGenerator: (_req, res) => (res.locals.ticketSession as ChatSession).user.id,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many connection requests. Try again in a minute.' },
  })

  router.post('/socket-ticket', async (req, res, next) => {
    const session = await lookup(req.cookies)
    if (!session) {
      res.status(401).json({ error: 'Please sign in.' })
      return
    }

    res.locals.ticketSession = session
    next()
  }, limitTickets, async (_req, res) => {
    const session = res.locals.ticketSession as ChatSession
    const ticket = randomBytes(32).toString('hex')

    await tickets.insertOne({
      _id: digest(ticket),
      sessionKey: session.key,
      expiresAt: new Date(Math.min(Date.now() + ticketLifetime, session.expiresAt.getTime())),
    })

    res.status(201).json({ ticket })
  })

  router.get('/me', async (req, res) => {
    const session = await lookup(req.cookies)
    if (!session) {
      res.status(401).json({ error: 'Please sign in.' })
      return
    }

    res.json({ user: session.user })
  })

  router.post('/logout', async (req, res) => {
    await revoke(req.cookies)
    res.clearCookie(cookieName, options)
    res.sendStatus(204)
  })

  return { router, lookup, lookupSessionKey, consumeSocketTicket }
}