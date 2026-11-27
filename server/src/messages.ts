import { MongoClient } from 'mongodb'
import type { Request, Response } from 'express'
import { sendMessagePage } from './history.js'
import type { ChatMessage } from '../../shared/chat.js'

const uri = process.env.MONGODB_URI
if (!uri) throw new Error('MONGODB_URI is missing from server/.env')

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 })
const db = client.db('ascylla_chat')

interface StoredMessage {
  _id: string
  room: string
  senderId: string
  senderName?: string
  text: string
  sentAt: string
}

const messages = db.collection<StoredMessage>('messages')

export async function connectDatabase() {
  await client.connect()
  await messages.createIndex({ room: 1, sentAt: -1, _id: -1 })
  return db
}

export async function saveMessage(message: ChatMessage) {
  const { id, ...fields } = message
  await messages.insertOne({ _id: id, room: 'general', ...fields })
}

export async function sendGeneralHistory(req: Request, res: Response) {
  await sendMessagePage(req, res, (range) => messages.find({ room: 'general', ...range }))
}