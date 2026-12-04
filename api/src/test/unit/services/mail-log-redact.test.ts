import { beforeEach, describe, expect, it, vi } from 'vitest'

// MailOptions.logRedact: a mail that carries a one-time secret (a sign-in code, a reset link's
// token) goes out whole, but every copy the mail log keeps has the secret masked.
const sent = vi.hoisted(() => [] as Array<Record<string, unknown>>)
const logged = vi.hoisted(() => [] as Array<Record<string, unknown>>)
vi.hoisted(() => {
  process.env.SMTP_HOST = 'relay.example.test'
  process.env.SMTP_PORT = '25'
  for (const k of [
    'SMTP_USER',
    'SMTP_PASSWORD',
    'NIVARO_SETTINGS_OVERRIDES',
    'MAIL_TEST_MODE',
    'MAIL_TEST_RECIPIENT',
    'MAIL_CATCH_HOST',
    'MAIL_CATCH_PORT'
  ])
    process.env[k] = ''
})
vi.mock('nodemailer', () => ({
  default: {
    createTransport: () => ({
      sendMail: async (m: Record<string, unknown>) => {
        sent.push(m)
      }
    })
  }
}))
vi.mock('../../../db/index.js', () => ({
  db: Object.assign(
    vi.fn((table: string) => {
      if (table === 'nivaro_mail_log')
        return {
          insert: (row: Record<string, unknown>) => {
            logged.push(row)
            return { returning: async () => [{ id: logged.length }] }
          }
        }
      throw new Error('no db in test')
    }),
    { raw: vi.fn() }
  )
}))
vi.mock('../../../services/mail-suppressions.js', () => ({
  filterSuppressed: async (to: string[]) => ({ kept: to, dropped: [] }),
  recordBouncesFromError: async () => undefined
}))

import { redactLoggedBody, sendMail } from '../../../services/mail.js'
import { noResendParts } from '../../../services/mail-no-resend.js'

beforeEach(() => {
  sent.length = 0
  logged.length = 0
})

describe('mail log redaction', () => {
  it('redactLoggedBody masks every occurrence, ignores empty entries', () => {
    expect(redactLoggedBody('a 123456 b 123456', ['123456'])).toBe('a •••••• b ••••••')
    expect(redactLoggedBody('keep', ['', undefined as never])).toBe('keep')
    expect(redactLoggedBody('keep', undefined)).toBe('keep')
  })

  it('the recipient gets the code; the mail log row does not', async () => {
    const res = await sendMail({
      to: 'pat@supplier.test',
      subject: 'Your sign-in code',
      template: 'partner-sign-in-code',
      data: { code: '482913', host: 'portal.test', minutes: 10, purpose: 'signin' },
      skipDigest: true,
      logRedact: ['482913']
    })
    expect(res.status).toBe('sent')
    expect(String(sent[0]?.html)).toContain('482913')
    await vi.waitFor(() => expect(logged).toHaveLength(1))
    expect(String(logged[0].body)).not.toContain('482913')
    expect(String(logged[0].body)).toContain('••••••')
    // Marked: the Resend route and the automatic retry refuse it (RESEND_LOSES_PARTS).
    expect(noResendParts(logged[0].body)).toEqual(['secret'])
    expect(String(sent[0]?.html)).not.toContain('nvr:no-resend')
  })

  it('the reset mail carries the link (token in the fragment); the log masks the token', async () => {
    const token = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-xyzQ'
    await sendMail({
      to: 'pat@supplier.test',
      subject: 'Reset your password',
      template: 'partner-password-reset',
      data: {
        host: 'portal.test',
        reset_url: `https://portal.test/reset#token=${token}`,
        minutes: 30
      },
      skipDigest: true,
      logRedact: [token]
    })
    expect(String(sent[0]?.html)).toContain(`href="https://portal.test/reset#token=${token}"`)
    await vi.waitFor(() => expect(logged).toHaveLength(1))
    expect(String(logged[0].body)).not.toContain(token)
  })
})
