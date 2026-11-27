import type { Request, Response } from 'express'
import type { FindCursor } from 'mongodb'
import type { ChatMessage, MessagePage } from '../../shared/chat.js'

type StoredMessage = Omit<ChatMessage, 'id'> & { _id: string }
type HistoryRange = {
  $or?: [
    { sentAt: { $lt: string } },
    { sentAt: string; _id: { $lt: string } },
  ]
}

const pageSize = 50

function decodeCursor(value: unknown): [string, string] | null {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,1200}$/.test(value)) {
    return null
  }

  try {
    const bytes = Buffer.from(value, 'base64url')
    if (bytes.toString('base64url') !== value) return null
    const pair: unknown = JSON.parse(bytes.toString('utf8'))
    if (!Array.isArray(pair) || pair.length !== 2) return null
    const [sentAt, id] = pair
    if (typeof sentAt !== 'string' || new Date(sentAt).toISOString() !== sentAt) return null
    if (typeof id !== 'string' || !id || id.length > 128) return null
    return [sentAt, id]
  } catch {
    return null
  }
}

export async function sendMessagePage<T extends StoredMessage>(
  req: Request,
  res: Response,
  find: (range: HistoryRange) => FindCursor<T>,
) {
  const range: HistoryRange = {}
  if (req.query.before !== undefined) {
    const cursor = decodeCursor(req.query.before)
    if (!cursor) {
      res.status(400).json({ error: 'Invalid message history cursor.' })
      return
    }
    const [sentAt, id] = cursor
    range.$or = [
      { sentAt: { $lt: sentAt } },
      { sentAt, _id: { $lt: id } },
    ]
  }

  const rows = await find(range).sort({ sentAt: -1, _id: -1 }).limit(pageSize + 1).toArray()
  const hasOlder = rows.length > pageSize
  const page = rows.slice(0, pageSize)
  const oldest = page.at(-1)

  const result: MessagePage = {
    messages: page.reverse().map(({ _id, senderId, senderName, text, sentAt }) => ({
      id: _id, senderId, senderName, text, sentAt,
    })),
    nextCursor: hasOlder && oldest
      ? Buffer.from(JSON.stringify([oldest.sentAt, oldest._id]), 'utf8').toString('base64url')
      : null,
  }
  res.json(result)
}