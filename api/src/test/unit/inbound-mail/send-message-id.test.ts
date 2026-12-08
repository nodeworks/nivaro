import { beforeEach, describe, expect, it, vi } from 'vitest'

// Migration 608: every send that really goes out carries a Message-ID we chose and the
// mail-log row stores it, so a reply / bounce / auto-reply naming it finds the exact send.
// Core sends get <nvr.{hex}@domain>, extension sends (ctx.mail.send) <nvr.ext.{hex}@domain>.
// The transport is a fake — nothing leaves the process.

const inserts = vi.hoisted(() => [] as Array<Record<string, unknown>>)
const sent = vi.hoisted(() => [] as Array<Record<string, unknown>>)
const columns = vi.hoisted(() => ({ present: true }))
vi.hoisted(() => {
  process.env.SMTP_HOST = 'relay.example.test'
  process.env.SMTP_PORT = '25'
  process.env.MAIL_FROM = 'Portal <portal@example.test>'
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
      sendMail: async (msg: Record<string, unknown>) => {
        sent.push(msg)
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
            inserts.push(row)
            return { returning: async () => [{ id: 700 + inserts.length }] }
          }
        }
      if (table !== 'nivaro_settings') throw new Error('no db in test')
      const q = { select: () => q, orderBy: () => q, first: async () => ({}) }
      return q
    }),
    {
      raw: vi.fn(),
      schema: { hasColumn: vi.fn(async () => columns.present) }
    }
  )
}))
vi.mock('../../../services/mail-suppressions.js', () => ({
  filterSuppressed: async (to: string[]) => ({ kept: to, dropped: [] }),
  recordBouncesFromError: async () => undefined
}))

import { resetColumnProbes } from '../../../lib/column-probe.js'
import { sendRawMail } from '../../../services/mail.js'

beforeEach(() => {
  inserts.length = 0
  sent.length = 0
  columns.present = true
  resetColumnProbes()
})

const mail = { to: 'x@example.test', subject: 'Hi', html: '<p>x</p>', skipDigest: true }

describe('Message-ID on our sends', () => {
  it('a core send carries <nvr.hex@domain> and its log row stores the same id', async () => {
    const r = await sendRawMail(mail)
    expect(r.status).toBe('sent')
    expect(sent).toHaveLength(1)
    const id = String(sent[0].messageId)
    expect(id).toMatch(/^<nvr\.[0-9a-f]{32}@[a-z0-9.-]+>$/)
    expect(id).not.toContain('nvr.ext.')
    expect(inserts).toHaveLength(1)
    expect(inserts[0]).toMatchObject({ status: 'sent', message_id: id })
    expect((r as { message_id?: string }).message_id).toBe(id)
  })

  it('an extension send gets an nvr.ext. id', async () => {
    await sendRawMail({ ...mail, messageIdKind: 'ext' })
    const id = String(sent[0].messageId)
    expect(id).toMatch(/^<nvr\.ext\.[0-9a-f]{32}@[a-z0-9.-]+>$/)
    expect(inserts[0].message_id).toBe(id)
  })

  it('two sends never share an id', async () => {
    await sendRawMail(mail)
    await sendRawMail(mail)
    expect(sent[0].messageId).not.toBe(sent[1].messageId)
  })

  it('before migration 608 the send still goes out and logs, without the column', async () => {
    columns.present = false
    await sendRawMail(mail)
    expect(sent).toHaveLength(1)
    expect(sent[0].messageId).toBeTruthy()
    expect(inserts).toHaveLength(1)
    expect('message_id' in inserts[0]).toBe(false)
  })
})
