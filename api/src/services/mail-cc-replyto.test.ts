import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// sendRawMail cc / replyTo (bids vendor review, 2026-12-02): CC and Reply-To reach the transport,
// the mail log row names every recipient (To + CC) and the record the mail is about, and test
// mode treats a CC address exactly like a To address (never a real copy to a non-allowlisted CC).
// No real mail is sent: nodemailer is mocked.

const inserts = vi.hoisted(() => [] as Array<Record<string, unknown>>)
const smtp = vi.hoisted(() => ({
  error: null as Error | null,
  sent: [] as Array<Record<string, unknown>>,
  caught: [] as Array<Record<string, unknown>>,
  settings: {} as Record<string, unknown>,
  users: [] as Array<Record<string, unknown>>
}))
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
    'MAIL_CATCH_PORT',
    'CLOUD_META_DB_URL'
  ])
    process.env[k] = ''
})
vi.mock('nodemailer', () => ({
  default: {
    createTransport: (o: { host?: string }) => ({
      sendMail: async (message: Record<string, unknown>) => {
        if (o.host === 'catch.test') {
          smtp.caught.push(message)
          return
        }
        if (smtp.error) throw smtp.error
        smtp.sent.push(message)
      }
    })
  }
}))
vi.mock('../db/index.js', () => ({
  db: Object.assign(
    vi.fn((table: string) => {
      if (table === 'nivaro_mail_log')
        return {
          insert: (row: Record<string, unknown>) => {
            inserts.push(row)
            return { returning: async () => [{ id: 700 + inserts.length }] }
          }
        }
      if (table === 'nivaro_users') {
        const u = {
          whereIn: (_c: unknown, list: string[]) => ({
            select: async () =>
              smtp.users.filter((r) => list.includes(String(r.email).toLowerCase()))
          })
        }
        return u
      }
      if (table !== 'nivaro_settings') throw new Error('no db in test')
      const q = { select: () => q, orderBy: () => q, first: async () => smtp.settings }
      return q
    }),
    { raw: vi.fn(), schema: { hasColumn: vi.fn(async () => false) } }
  )
}))
vi.mock('./mail-suppressions.js', () => ({
  filterSuppressed: async (to: string[]) => ({
    kept: to.filter((a) => a !== 'bounced@vendor.test'),
    dropped: to
      .filter((a) => a === 'bounced@vendor.test')
      .map((address) => ({ address, reason: 'hard bounce' }))
  }),
  recordBouncesFromError: async () => undefined
}))

import { sendRawMail } from './mail.js'
import { noResendParts } from './mail-no-resend.js'

const send = (extra: Record<string, unknown> = {}) =>
  sendRawMail({
    to: 'quotes@vendor.test',
    subject: 'Bid BID-000011',
    html: '<p>Please review</p>',
    skipDigest: true,
    ...extra
  })

beforeEach(() => {
  inserts.length = 0
  smtp.error = null
  smtp.sent.length = 0
  smtp.caught.length = 0
  smtp.settings = {}
  smtp.users = []
  process.env.MAIL_TEST_MODE = ''
  process.env.MAIL_TEST_RECIPIENT = ''
  process.env.MAIL_CATCH_HOST = ''
})
afterEach(() => {
  process.env.MAIL_TEST_MODE = ''
  process.env.MAIL_TEST_RECIPIENT = ''
  process.env.MAIL_CATCH_HOST = ''
})

/** Test mode from the settings row: allowlist + test inbox. */
const testMode = (allowlist: string, recipient: string | null = 'inbox@test.local') => {
  smtp.settings = {
    mail_test_mode: 1,
    mail_test_recipient: recipient ?? '',
    mail_test_allowlist: allowlist
  }
}

describe('sendRawMail cc / replyTo', () => {
  it('passes cc and replyTo to the transport', async () => {
    const r = await send({
      cc: ['boss@vendor.test', 'pm@efp.test'],
      replyTo: 'engineer@efp.test'
    })
    expect(r.status).toBe('sent')
    expect(smtp.sent).toHaveLength(1)
    expect(smtp.sent[0].to).toEqual(['quotes@vendor.test'])
    expect(smtp.sent[0].cc).toEqual(['boss@vendor.test', 'pm@efp.test'])
    expect(smtp.sent[0].replyTo).toBe('engineer@efp.test')
  })

  it('accepts cc as a comma string and drops a cc that is already a To', async () => {
    await send({ cc: 'boss@vendor.test, quotes@vendor.test' })
    expect(smtp.sent[0].cc).toEqual(['boss@vendor.test'])
  })

  it('no cc / replyTo → none on the message', async () => {
    await send()
    expect(smtp.sent[0].cc).toBeUndefined()
    expect(smtp.sent[0].replyTo).toBeUndefined()
  })

  it('logs every recipient (To + CC) and the record the mail is about', async () => {
    const r = await send({
      cc: 'boss@vendor.test',
      collection: 'vendor_bids',
      item: 11,
      template: 'bid-vendor-review'
    })
    expect(inserts).toHaveLength(1)
    expect(inserts[0]).toMatchObject({
      status: 'sent',
      to: 'quotes@vendor.test, boss@vendor.test',
      collection: 'vendor_bids',
      item: '11',
      template: 'bid-vendor-review'
    })
    expect(r.log_id).toBe(701)
  })

  it('a failed send logs To + CC on the failed row and still throws', async () => {
    smtp.error = new Error('connect ECONNREFUSED')
    await expect(
      send({ cc: 'boss@vendor.test', collection: 'vendor_bids', item: 3 })
    ).rejects.toThrow('ECONNREFUSED')
    expect(inserts[0]).toMatchObject({
      status: 'failed',
      to: 'quotes@vendor.test, boss@vendor.test',
      collection: 'vendor_bids',
      item: '3'
    })
  })

  it('a bounced CC address is left off the message', async () => {
    await send({ cc: ['bounced@vendor.test', 'boss@vendor.test'] })
    expect(smtp.sent[0].cc).toEqual(['boss@vendor.test'])
  })

  it('test mode: a non-allowlisted CC never gets a copy; the test inbox does', async () => {
    process.env.MAIL_TEST_MODE = 'true'
    process.env.MAIL_TEST_RECIPIENT = 'inbox@test.local'
    await send({ cc: 'boss@vendor.test', replyTo: 'engineer@efp.test' })
    expect(smtp.sent).toHaveLength(1)
    const msg = smtp.sent[0]
    expect(msg.to).toEqual(['inbox@test.local'])
    expect(msg.cc).toBeUndefined()
    expect(String(msg.subject)).toContain('quotes@vendor.test')
    expect(String(msg.subject)).toContain('boss@vendor.test')
    // Reply-To is a header, never a recipient: kept as given.
    expect(msg.replyTo).toBe('engineer@efp.test')
  })

  it('test mode: an allowlisted CC keeps its copy beside the redirected To', async () => {
    testMode('@corp.test')
    await send({ cc: 'pm@corp.test' })
    expect(smtp.sent).toHaveLength(1)
    expect(smtp.sent[0].to).toEqual(['inbox@test.local'])
    expect(smtp.sent[0].cc).toEqual(['pm@corp.test'])
  })

  it('test mode: "evil@x.test allowed@corp.test" is not allowlisted — redirected, never sent to evil', async () => {
    testMode('@corp.test')
    await send({ to: 'evil@x.test allowed@corp.test', cc: 'evil2@x.test\nok@corp.test' })
    expect(smtp.sent).toHaveLength(1)
    expect(smtp.sent[0].to).toEqual(['inbox@test.local'])
    expect(smtp.sent[0].cc).toBeUndefined()
    expect(JSON.stringify(smtp.sent[0].to)).not.toContain('evil')
  })

  it('test mode with no test recipient: To dropped → the allowlisted CC is not sent alone', async () => {
    testMode('@corp.test', null)
    const r = await send({ cc: 'pm@corp.test' })
    expect(r.status).toBe('dropped')
    expect(smtp.sent).toHaveLength(0)
  })

  it('test mode: a CC that is also the test inbox gets the redirected mail as its To', async () => {
    testMode('')
    const r = await send({ cc: 'inbox@test.local' })
    expect(r.status).toBe('sent')
    expect(smtp.sent).toHaveLength(1)
    expect(smtp.sent[0].to).toEqual(['inbox@test.local'])
    expect(smtp.sent[0].cc).toBeUndefined()
  })

  it('an inactive CC is skipped and logged; the To still gets the mail', async () => {
    smtp.users = [{ email: 'gone@corp.test', status: 'suspended' }]
    const r = await send({ cc: ['gone@corp.test', 'boss@vendor.test'] })
    expect(r.status).toBe('sent')
    expect(smtp.sent[0].cc).toEqual(['boss@vendor.test'])
    expect(inserts.find((i) => i.to === 'gone@corp.test')).toMatchObject({
      status: 'dropped',
      error: 'skipped: account suspended'
    })
  })

  it('every To inactive → nothing sent; the CC addresses get a dropped row too', async () => {
    smtp.users = [{ email: 'quotes@vendor.test', status: 'suspended' }]
    const r = await send({ cc: 'boss@vendor.test', collection: 'vendor_bids', item: 4 })
    expect(r.status).toBe('dropped')
    expect(smtp.sent).toHaveLength(0)
    const cc = inserts.find((i) => String(i.to).includes('boss@vendor.test'))
    expect(cc).toMatchObject({ status: 'dropped', collection: 'vendor_bids', item: '4' })
    expect(String(cc?.error)).toMatch(/^skipped: no To recipient/)
  })

  it('a bounced To with a live CC → nothing sent, never the CC promoted to To', async () => {
    const r = await send({ to: 'bounced@vendor.test', cc: 'boss@vendor.test' })
    expect(r.status).toBe('dropped')
    expect(smtp.sent).toHaveLength(0)
    const cc = inserts.find((i) => String(i.to).includes('boss@vendor.test'))
    expect(cc).toMatchObject({ status: 'dropped' })
    expect(String(cc?.error)).toMatch(/^skipped: no To recipient/)
  })

  it('test mode with a catch host: the mail lands in the catch inbox and the result says caught', async () => {
    process.env.MAIL_TEST_MODE = 'true'
    process.env.MAIL_CATCH_HOST = 'catch.test'
    const r = await send({ cc: 'boss@vendor.test' })
    expect(smtp.sent).toHaveLength(0)
    expect(smtp.caught).toHaveLength(1)
    expect(r).toMatchObject({ status: 'dropped', caught: true })
  })

  it('a real drop is never flagged caught', async () => {
    const r = await send({ to: 'bounced@vendor.test' })
    expect(r.status).toBe('dropped')
    expect(r.caught).toBeUndefined()
  })

  it('several Reply-To addresses reach the transport as a list', async () => {
    await send({ replyTo: ['bids@efp.test', 'engineer@efp.test'] })
    expect(smtp.sent[0].replyTo).toEqual(['bids@efp.test', 'engineer@efp.test'])
  })
})

describe('the stored copy says what a resend would lose', () => {
  it('cc / reply-to / attachments mark the logged body; the sent html stays clean', async () => {
    await send({
      cc: 'boss@vendor.test',
      replyTo: 'engineer@efp.test',
      attachments: [{ filename: 'b.xlsx', content: Buffer.from('x') }]
    })
    const body = String(inserts[0].body)
    expect(noResendParts(body)).toEqual(['attachments', 'cc', 'reply-to'])
    expect(String(smtp.sent[0].html)).not.toContain('nvr:no-resend')
  })

  it('a plain send is not marked', async () => {
    await send()
    expect(noResendParts(String(inserts[0].body))).toEqual([])
  })
})
