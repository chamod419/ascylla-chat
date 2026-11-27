import { createServer } from 'node:http'
import type { Request } from 'express'
import cookieParser from 'cookie-parser'
import { Server } from 'socket.io'
import { createSpacesRouter } from './spaces.js'
import { createDirectRouter } from './direct.js'
import { app } from './app.js'
import { createAccountEmailRouter } from './account-email.js'
import { createAuth, type ChatSession } from './auth.js'
import { connectDatabase, saveMessage, sendGeneralHistory } from './messages.js'
import { writeMessage, type StoredMessage } from './message-write.js'
import { createUnreadRouter } from './unread.js'
import { createTyping } from './typing.js'
import { createSearchRouter } from './search.js'
import type { ClientToServerEvents, ServerToClientEvents } from '../../shared/chat.js'

const onRender = process.env.RENDER === 'true'
const production = onRender || process.env.NODE_ENV === 'production'
const host = production ? '0.0.0.0' : '127.0.0.1'
const port = Number(process.env.PORT ?? (onRender ? 10000 : 4100))

const configuredOrigins = process.env.APP_ORIGINS
  ?.split(',')
  .map((origin) => origin.trim())
  .filter(Boolean)

const allowedOrigins = new Set(configuredOrigins ?? (production
  ? []
  : ['http://localhost:5173', 'http://127.0.0.1:5173']))

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535.')
}

if (production && !allowedOrigins.size) {
  throw new Error('APP_ORIGINS is required in production.')
}

if (onRender) app.set('trust proxy', 1)

const server = createServer(app)

const io = new Server<ClientToServerEvents, ServerToClientEvents, {}, { session: ChatSession }>(server, {
  path: '/api/realtime/socket.io',
  maxHttpBufferSize: 16_384,
  transports: production ? ['websocket'] : ['polling', 'websocket'],
  allowRequest(req, done) {
    const origin = req.headers.origin
    done(null, origin === undefined || allowedOrigins.has(origin))
  },
})

app.use(cookieParser())
io.engine.use(cookieParser())

async function start() {
  const db = await connectDatabase()
  const generalMessages = db.collection<StoredMessage & { room: string }>('messages')
  const auth = await createAuth(db, (key) => io.in('session:' + key).disconnectSockets(true))

  app.use('/api/auth', auth.router)
  app.use('/api/account/email', createAccountEmailRouter(db, auth.lookup))
  app.use('/api/search', await createSearchRouter(db, auth.lookup))

  app.use('/api/unread', createUnreadRouter(db, auth.lookup, (userId, roomKey) => {
    io.to('user:' + userId).emit('read:updated', roomKey)
  }))

  const attachTyping = createTyping(db)
  const memberRooms = (ids: string[]) => ids.map((id) => 'user:' + id)

  app.use('/api/direct', await createDirectRouter(db, auth.lookup, {
    listChanged: (ids) => io.to(memberRooms(ids)).emit('direct:list-changed'),
    messageCreated: (ids, event) => io.to(memberRooms(ids)).emit('direct:created', event),
  }))

  app.use('/api/spaces', await createSpacesRouter(db, auth.lookup, {
    listChanged: (ids) => io.to(memberRooms(ids)).emit('space:list-changed'),
    messageCreated: (ids, event) => io.to(memberRooms(ids)).emit('space:created', event),
  }))

  app.get('/api/rooms/general/messages', async (req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      if (!(await auth.lookup(req.cookies))) {
        res.status(401).json({ error: 'Please sign in.' })
        return
      }
      await sendGeneralHistory(req, res)
    } catch {
      res.status(503).json({ error: 'History is temporarily unavailable.' })
    }
  })

  io.use(async (socket, next) => {
    try {
      const ticket: unknown = socket.handshake.auth?.ticket

      if (socket.handshake.auth?.ticketUnavailable === true) {
        return next(new Error('TICKET_UNAVAILABLE'))
      }

      const session = production || ticket !== undefined
        ? await auth.consumeSocketTicket(ticket)
        : await auth.lookup((socket.request as Request).cookies)

      if (!session) return next(new Error('SIGN_IN_REQUIRED'))

      socket.data.session = session
      next()
    } catch {
      next(new Error('Service unavailable.'))
    }
  })

  io.on('connection', async (socket) => {
    const { key, user, expiresAt } = socket.data.session
    const timer = setTimeout(() => socket.disconnect(true), Math.max(0, expiresAt.getTime() - Date.now()))
    socket.once('disconnect', () => clearTimeout(timer))

    try {
      await socket.join('session:' + key)

      if (!(await auth.lookupSessionKey(key)) || !socket.connected) {
        socket.disconnect(true)
        return
      }

      await socket.join(['general', 'user:' + user.id])
      attachTyping(socket)

      socket.on('message:send', async (input, reply) => {
        if (typeof reply !== 'function') return

        try {
          if (!(await auth.lookupSessionKey(key)) || !socket.connected) {
            reply({ ok: false, error: 'Please sign in again.', retryable: false })
            socket.disconnect(true)
            return
          }

          const result = await writeMessage(input, user, 'general', saveMessage, (id) =>
            generalMessages.findOne({ _id: id, room: 'general', senderId: user.id }),
          )

          if (!result.ok) {
            reply({ ok: false, error: result.error, retryable: result.retryable })
            return
          }

          io.to('general').emit('message:created', result.message)
          reply({ ok: true, message: result.message })
        } catch {
          reply({
            ok: false,
            error: 'Send unconfirmed. Retry this message.',
            retryable: true,
          })
        }
      })

      socket.emit('room:ready')
    } catch {
      socket.disconnect(true)
    }
  })

  server.on('error', (error) => {
    console.error('API listener failed:', error.message)
    process.exitCode = 1
  })

  server.listen(port, host, () => {
    console.log(`Ascylla Chat API listening on ${host}:${port}`)
  })
}

start().catch((error: unknown) => {
  console.error('Startup failed:', error instanceof Error ? error.name : 'Unknown error')
  process.exit(1)
})