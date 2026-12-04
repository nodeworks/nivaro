import { beforeEach, describe, expect, it, vi } from 'vitest'

// ctx.mail.send (bids vendor review, 2026-12-02): an extension sends one email to typed
// addresses through core sendRawMail — cc, reply-to, attachments, record-linked mail log — never
// stamped for an automatic retry, never deferred to a daily summary, and it answers
// {ok:false, error} instead of throwing when the mail server refuses.

vi.mock('../../../db/index.js', () => {
  const db = Object.assign(
    () => {
      throw new Error('no database in this test')
    },
    { raw: async () => [], schema: { hasTable: async () => false } }
  )
  return { db }
})

const mail = vi.hoisted(() => ({
  sendRawMail: vi.fn(async (_opts: Record<string, unknown>) => ({
    status: 'sent' as string,
    log_id: 41 as number | null
  }))
}))
vi.mock('../../../services/mail.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/mail.js')>()
  return { ...actual, sendRawMail: mail.sendRawMail }
})

import { registrationMembers } from '../../../extensions/loader.js'

function members() {
  const noted: string[] = []
  const ctx = {
    app: { cron: { schedule() {}, unschedule() {}, annotate() {} } } as never,
    logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
    database: {} as never
  }
  const m = registrationMembers('efp-ops', ctx, {
    note: (c) => noted.push(c),
    own: () => undefined,
    cronPrefix: 'ext:efp-ops:'
  })
  // The member is optional in the kit (older cores lack it); this core always has it.
  const send = m.mail.send as NonNullable<typeof m.mail.send>
  return { m, send, noted }
}

const opts = {
  to: ['quotes@vendor.test'],
  cc: 'boss@vendor.test',
  replyTo: 'engineer@efp.test',
  subject: 'Bid BID-000011',
  html: '<p>Please review</p>',
  attachments: [{ filename: 'BID-000011 aberdeen.xlsx', content: Buffer.from('x') }],
  collection: 'vendor_bids',
  item: 11,
  template: 'bid-vendor-review'
}

describe('ctx.mail.send', () => {
  beforeEach(() => {
    mail.sendRawMail.mockReset()
    mail.sendRawMail.mockResolvedValue({ status: 'sent', log_id: 41 })
  })

  it('exists and forwards to sendRawMail with cc, reply-to, attachments and the record', async () => {
    const { m, send, noted } = members()
    expect(typeof m.mail.send).toBe('function')
    const r = await send(opts)
    expect(r).toEqual({ ok: true, status: 'sent', logId: 41 })
    expect(mail.sendRawMail).toHaveBeenCalledTimes(1)
    const sent = mail.sendRawMail.mock.calls[0][0]
    expect(sent).toMatchObject({
      to: ['quotes@vendor.test'],
      cc: ['boss@vendor.test'],
      replyTo: 'engineer@efp.test',
      subject: 'Bid BID-000011',
      html: '<p>Please review</p>',
      attachments: opts.attachments,
      collection: 'vendor_bids',
      item: 11,
      template: 'bid-vendor-review',
      skipDigest: true
    })
    expect(noted).toContain('mail')
  })

  it('never sets autoRetry, whatever the caller passes', async () => {
    const { send } = members()
    await send({ ...opts, autoRetry: true } as never)
    const sent = mail.sendRawMail.mock.calls[0][0]
    expect(sent.autoRetry).toBeUndefined()
  })

  it('a mail-server failure answers {ok:false, error} instead of throwing', async () => {
    mail.sendRawMail.mockRejectedValue(
      Object.assign(new Error('connect ECONNREFUSED'), { mailLogId: 77 })
    )
    const { send } = members()
    const r = await send(opts)
    expect(r).toMatchObject({ ok: false, status: 'failed', logId: 77 })
    expect(r.error).toContain('ECONNREFUSED')
  })

  it('a send that did not go out (no SMTP / dropped) is not ok and says why', async () => {
    const { send } = members()
    mail.sendRawMail.mockResolvedValue({ status: 'unconfigured', log_id: null })
    const a = await send(opts)
    expect(a.ok).toBe(false)
    expect(a.error).toMatch(/not set up/i)
    mail.sendRawMail.mockResolvedValue({ status: 'dropped', log_id: 9 })
    const b = await send(opts)
    expect(b).toMatchObject({ ok: false, status: 'dropped', logId: 9 })
    expect(b.error).toBeTruthy()
  })

  it('no recipient → {ok:false} without calling sendRawMail', async () => {
    const { send } = members()
    const r = await send({ ...opts, to: [' '], cc: undefined })
    expect(r.ok).toBe(false)
    expect(mail.sendRawMail).not.toHaveBeenCalled()
  })

  it.each([
    ['a display name', { to: 'Quotes <quotes@vendor.test>' }],
    ['two addresses in one entry', { to: ['evil@x.test allowed@corp.test'] }],
    ['a comma list', { cc: 'a@vendor.test,b@vendor.test' }],
    ['a newline', { cc: ['a@vendor.test\nb@vendor.test'] }],
    ['no domain dot', { to: 'quotes@vendor' }],
    ['a non-ASCII (IDN) domain', { to: 'quotes@bücher.test' }],
    ['a bad reply-to', { replyTo: 'Engineer <e@efp.test>' }],
    ['a non-string', { to: [42] }]
  ])('%s → {ok:false, status:"invalid"} and nothing sent', async (_what, extra) => {
    const { send } = members()
    const r = await send({ ...opts, ...(extra as object) } as never)
    expect(r).toMatchObject({ ok: false, status: 'invalid', logId: null })
    expect(r.error).toMatch(/not an email address/)
    expect(mail.sendRawMail).not.toHaveBeenCalled()
  })

  it('several Reply-To addresses are forwarded as a list', async () => {
    const { send } = members()
    await send({ ...opts, replyTo: ['bids@efp.test', ' engineer@efp.test '] })
    expect(mail.sendRawMail.mock.calls[0][0].replyTo).toEqual([
      'bids@efp.test',
      'engineer@efp.test'
    ])
  })

  it('a mail caught by the test-mode catch inbox is ok, status caught', async () => {
    mail.sendRawMail.mockResolvedValue({ status: 'dropped', log_id: 5, caught: true } as never)
    const { send } = members()
    expect(await send(opts)).toEqual({ ok: true, status: 'caught', logId: 5 })
  })

  it('malformed options answer {ok:false} instead of throwing', async () => {
    const { send } = members()
    const r = await send(null as never)
    expect(r.ok).toBe(false)
    expect(mail.sendRawMail).not.toHaveBeenCalled()
  })

  it('passes logRedact (non-empty strings only) through to sendRawMail; none = no key', async () => {
    const { send } = members()
    await send({ ...opts, logRedact: ['secret-code', '', 7 as never] })
    expect(mail.sendRawMail.mock.calls[0][0]).toMatchObject({ logRedact: ['secret-code'] })
    await send(opts)
    expect(mail.sendRawMail.mock.calls[1][0]).not.toHaveProperty('logRedact')
  })
})
