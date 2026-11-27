import { io, type Socket } from 'socket.io-client'
import type {
  ClientToServerEvents,
  ServerToClientEvents,
} from '../../shared/chat.js'

export const socket: Socket<ServerToClientEvents, ClientToServerEvents> = io({
  path: '/api/realtime/socket.io',
  transports: ['websocket'],
  autoConnect: false,
})