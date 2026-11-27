import { createHash, randomUUID } from 'node:crypto'
import { MongoServerError } from 'mongodb'
import type { ChatMessage, ChatUser } from '../../shared/chat.js'

export type StoredMessage = Omit<ChatMessage, 'id'> & { _id: string }

type WriteResult =
  | { ok: true; message: ChatMessage; created: boolean }
  | { ok: false; error: string; retryable: boolean; status: 400 | 409 | 503 }

const uuidV4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i

const unconfirmed = {
  ok: false,
  error: 'Send unconfirmed. Retry to check or finish sending this message.',
  retryable: true,
  status: 503,
} as const

export async function writeMessage(
  input: unknown,
  sender: ChatUser,
  roomKey: string,
  insert: (message: ChatMessage) => Promise<unknown>,
  findStored: (id: string) => Promise<StoredMessage | null>,
): Promise<WriteResult> {
  const data = typeof input === 'string' ? { text: input } : input
  const text = data && typeof data === 'object' && 'text' in data && typeof data.text === 'string'
    ? data.text.trim()
    : ''

  if (!text || text.length > 2000) {
    return { ok: false, error: 'Enter 1–2,000 characters.', retryable: false, status: 400 }
  }

  const clientId = data && typeof data === 'object' && 'clientMessageId' in data
    ? data.clientMessageId
    : undefined

  if (clientId !== undefined && (typeof clientId !== 'string' || !uuidV4.test(clientId))) {
    return { ok: false, error: 'Invalid message request ID.', retryable: false, status: 400 }
  }

  const id = typeof clientId === 'string'
    ? createHash('sha256')
      .update(JSON.stringify(['ascylla-message-v1', sender.id, roomKey, clientId.toLowerCase()]))
      .digest('hex')
    : randomUUID()

  const message: ChatMessage = {
    id,
    senderId: sender.id,
    senderName: sender.username,
    text,
    sentAt: new Date().toISOString(),
  }

  try {
    await insert(message)
    return { ok: true, message, created: true }
  } catch (error) {
    if (typeof clientId !== 'string' || !(error instanceof MongoServerError) || error.code !== 11000) {
      return unconfirmed
    }

    let saved: StoredMessage | null
    try {
      saved = await findStored(id)
    } catch {
      return unconfirmed
    }

    if (!saved) return unconfirmed

    if (saved.senderId !== sender.id || saved.text !== text) {
      return {
        ok: false,
        error: 'This request ID was already used for a different message.',
        retryable: false,
        status: 409,
      }
    }

    return {
      ok: true,
      created: false,
      message: {
        id: saved._id,
        senderId: saved.senderId,
        senderName: saved.senderName,
        text: saved.text,
        sentAt: saved.sentAt,
      },
    }
  }
}