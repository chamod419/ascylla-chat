import { io, type Socket } from 'socket.io-client'
import type { ClientToServerEvents, ServerToClientEvents } from '../../shared/chat.js'

const realtimeUrl = import.meta.env.VITE_REALTIME_URL?.trim()
const options = { path: '/api/realtime/socket.io', autoConnect: false }

type TicketReply = (data: { ticket?: string; ticketUnavailable?: boolean }) => void

async function requestTicket(reply: TicketReply) {
  try {
    const response = await fetch('/api/auth/socket-ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(8000),
    })

    if (response.status === 401) {
      reply({})
      return
    }

    if (!response.ok) {
      reply({ ticketUnavailable: true })
      return
    }

    const data = await response.json() as { ticket?: string }
    reply(data.ticket ? { ticket: data.ticket } : { ticketUnavailable: true })
  } catch {
    reply({ ticketUnavailable: true })
  }
}

export const socket: Socket<ServerToClientEvents, ClientToServerEvents> = realtimeUrl
  ? io(realtimeUrl, { ...options, transports: ['websocket'], auth: requestTicket })
  : io(options)