import nodemailer from 'nodemailer'

interface EmailMessage {
  to: string
  subject: string
  text: string
}

function required(name: string) {
  const value = process.env[name]

  if (!value?.trim()) {
    throw new Error(`Missing environment variable: ${name}`)
  }

  return value
}

function createMailer() {
  const host = required('SMTP_HOST').trim()
  const from = required('SMTP_FROM').trim()
  const port = Number(required('SMTP_PORT'))
  const secure = port === 465

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('SMTP_PORT must be a valid TCP port.')
  }

  const transport = nodemailer.createTransport({
    host,
    port,
    secure,
    requireTLS: !secure,
    auth: {
      user: required('SMTP_USER'),
      pass: required('SMTP_PASS'),
    },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  })

  return { from, transport }
}

let mailer: ReturnType<typeof createMailer> | undefined

export async function sendEmail(message: EmailMessage) {
  mailer ??= createMailer()

  const result = await mailer.transport.sendMail({
    from: mailer.from,
    to: message.to,
    subject: message.subject,
    text: message.text,
  })

  return { messageId: result.messageId }
}