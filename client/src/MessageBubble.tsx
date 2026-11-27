import { Check, CheckCheck } from 'lucide-react'
import type { Ref } from 'react'
import type { ChatMessage } from '../../shared/chat.js'

const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const day = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })

export function messageDay(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : day.format(date)
}

export function initials(name: string) {
  return Array.from(name.trim())[0]?.toUpperCase() ?? '?'
}

interface Props {
  message: ChatMessage
  own: boolean
  showSender?: boolean
  status?: string
  highlighted?: boolean
  targetRef?: Ref<HTMLElement>
}

export default function MessageBubble({
  message, own, showSender = true, status, highlighted, targetRef,
}: Props) {
  const sender = message.senderName ?? 'Guest'
  const date = new Date(message.sentAt)
  const timestamp = Number.isNaN(date.getTime()) ? '' : time.format(date)
  const seen = status?.startsWith('Seen')
  const StatusIcon = seen ? CheckCheck : Check

  return (
    <article
      className={own ? 'message-row message-row-own' : 'message-row'}
      data-message
      ref={targetRef}
      tabIndex={highlighted ? -1 : undefined}
      aria-current={highlighted ? 'true' : undefined}
    >
      {!own && showSender && <span className="message-avatar" aria-hidden="true">{initials(sender)}</span>}
      <div className={highlighted ? 'message-bubble message-bubble-highlighted' : 'message-bubble'}>
        {!own && showSender && <span className="message-sender">{sender}</span>}
        <p className="message-text">{message.text}</p>
        <div className="message-meta">
          {timestamp && <time dateTime={message.sentAt}>{timestamp}</time>}
          {own && status && (
            <span className={seen ? 'receipt receipt-seen' : 'receipt'}>
              <StatusIcon size={15} aria-hidden="true" /> {status}
            </span>
          )}
        </div>
      </div>
    </article>
  )
}