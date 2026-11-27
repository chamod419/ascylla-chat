export interface ChatUser {
  id: string
  username: string
}

export interface ChatMessage {
  id: string
  senderId: string
  senderName?: string
  text: string
  sentAt: string
}

export interface EmailSettings {
  verifiedAddress: string | null
  pending: { id: string; address: string; expiresAt: string } | null
}

export interface MessagePage {
  messages: ChatMessage[]
  nextCursor: string | null
}

export interface DirectConversation {
  id: string
  peer: ChatUser
}

export interface DirectEvent {
  conversationId: string
  message: ChatMessage
}

export interface Space {
  id: string
  name: string
  ownerId: string
  members: ChatUser[]
}

export interface SpaceEvent {
  spaceId: string
  message: ChatMessage
}

export type SearchRoom =
  | { kind: 'general'; id: 'general'; title: string }
  | { kind: 'direct'; id: string; title: string }
  | { kind: 'space'; id: string; title: string; members: string[] }

export interface SearchHit {
  room: SearchRoom
  messageId: string
  senderName: string
  sentAt: string
  snippet: string
}

export interface TypingActivity {
  roomKey: string
  active: boolean
}

export interface TypingUpdate extends TypingActivity {
  sourceId: string
  userId: string
  username: string
}

export interface SendMessageInput {
  clientMessageId: string
  text: string
}

export type SendResult =
  | { ok: true; message: ChatMessage }
  | { ok: false; error: string; retryable: boolean }

export interface ClientToServerEvents {
  'typing:watch': (roomKey: string, reply: (accepted: boolean) => void) => void
  'typing:activity': (event: TypingActivity) => void
  'message:send': (input: SendMessageInput | string, reply: (result: SendResult) => void) => void
}

export interface ServerToClientEvents {
  'read:updated': (roomKey: string) => void
  'typing:changed': (event: TypingUpdate) => void
  'room:ready': () => void
  'message:created': (message: ChatMessage) => void
  'direct:created': (event: DirectEvent) => void
  'direct:list-changed': () => void
  'space:created': (event: SpaceEvent) => void
  'space:list-changed': () => void
}