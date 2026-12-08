import type { MailboxHeader, MailboxMessage } from '@nivaro/extension-kit'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The whole inbound path on a real (in-memory SQLite) database with migration 608 applied: a fake
// mailbox message in, the send records / address status / inbound log out. Posting is a stub that
// records what it was asked to post (the comment + chat services have their own tests) and, like
// the real one, finds an earlier write by its emailKey; the posting stub's target is checked
// against the matched send. No real mail, no real mailbox. Fixtures are anonymised.

const state = vi.hoisted(() => ({ db: null as unknown }))
vi.mock('../../../db/index.js', () => {
  const pick = () => {
    if (!state.db) throw new Error('no test database')
    return state.db as Knex
  }
  const db = new Proxy(() => {}, {
    apply: (_t, _this, args: unknown[]) =>
      (pick() as unknown as (...a: unknown[]) => unknown)(...args),
    get: (_t, prop) => {
      const d = pick() as unknown as Record<string | symbol, unknown>
      const v = d[prop]
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(d) : v
    }
  })
  return { db, _backgroundDb: null, _staticDb: null, resolveDb: () => db }
})

const knex = (await import('knex')).default
const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
const { up: up608 } = await import('../../../db/migrations/608_inbound_mail.js')
const { resetColumnProbes } = await import('../../../lib/column-probe.js')
const { handleInboundMessage, emailKey, InboundFrozenError } = await import(
  '../../../services/inbound-mail/handle.js'
)
type HandleDeps = import('../../../services/inbound-mail/handle.js').HandleDeps
const { INBOUND_MAIL_DEFAULTS } = await import('../../../services/inbound-mail/settings.js')
type InboundMailState = import('../../../services/inbound-mail/settings.js').InboundMailState
const { clearBouncedAddress, bounceFlagFor } = await import(
  '../../../services/inbound-mail/addresses.js'
)
const { ndrMime } = await import('./ndr-fixture.js')

sqliteCompat()

const MAILBOX = 'app-mailbox@example.com'
const PAT = 'pat.person@example.com'
const PAT_ID = '11111111-1111-4111-8111-111111111111'
const id = (n: number, ext = false) =>
  `<nvr.${ext ? 'ext.' : ''}${String(n).padStart(32, '0')}@example.com>`
const INTERNAL: MailboxHeader = { name: 'X-MS-Exchange-Organization-AuthAs', value: 'Internal' }
/** Exchange Online's own stamp (topmost, mx.microsoft.com) with a DMARC pass for `domain`. */
const proof = (domain: string, dmarc = 'pass'): MailboxHeader => ({
  name: 'Authentication-Results',
  value: `mx.microsoft.com 1; spf=pass (sender IP is 192.0.2.7) smtp.mailfrom=${domain}; dkim=pass (signature was verified) header.d=${domain};dmarc=${dmarc} action=none header.from=${domain};compauth=${dmarc === 'pass' ? 'pass' : 'none'} reason=100`
})
/** A proven person's reply to `messageId` (the one proof: DMARC pass, sender = From). */
const replyTo = (messageId: string, domain = 'example.com'): MailboxHeader[] => [
  proof(domain),
  { name: 'In-Reply-To', value: messageId },
  INTERNAL
]
/** What our own Exchange stamps on its non-delivery report (MicrosoftExchange… sender): the
 *  envelope null sender, Exchange's organisation headers and a DMARC pass for our domain. */
const EXCHANGE_NDR: MailboxHeader[] = [
  { name: 'Return-Path', value: '<>' },
  // Our mailbox server took it from the server that wrote the report (its Reporting-MTA).
  {
    name: 'Received',
    value:
      'from MW2PR00MB0001.namprd00.prod.outlook.com (2603:10b6:303::1) by MBX1.namprd00.prod.outlook.com with Microsoft SMTP Server; Mon, 8 Dec 2026 10:00:00 +0000'
  },
  proof('example.com'),
  INTERNAL,
  { name: 'X-MS-Exchange-Organization-SCL', value: '-1' },
  {
    name: 'X-MS-Exchange-Organization-AuthSource',
    value: 'MW2PR00MB0001.namprd00.prod.outlook.com'
  },
  { name: 'X-MS-Exchange-Organization-MessageDirectionality', value: 'Originating' }
]
const IS_NDR: MailboxHeader = { name: 'X-MS-Exchange-Message-Is-Ndr', value: '' }
const NDR_FROM = 'microsoftexchange00@example.com'

let d: Knex
let seq = 0

beforeAll(async () => {
  d = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  state.db = d
  await d.schema.createTable('nivaro_mail_log', (t) => {
    t.increments('id')
    t.string('to', 1000)
    t.string('subject', 500)
    t.string('template', 120)
    t.string('collection', 255)
    t.string('item', 255)
    t.string('status', 20)
    t.text('error')
    t.text('body')
    t.dateTime('created_at')
  })
  await d.schema.createTable('nivaro_mail_suppressions', (t) => {
    t.increments('id')
    t.string('address', 320)
    t.string('reason', 500)
    t.dateTime('first_seen')
    t.dateTime('last_seen')
    t.integer('count')
    t.dateTime('notified_at')
  })
  await d.schema.createTable('nivaro_users', (t) => {
    t.uuid('id').primary()
    t.string('email', 320)
    t.string('first_name')
    t.string('last_name')
  })
  await up608(d)
})

afterAll(async () => {
  state.db = null
  await d.destroy()
})

beforeEach(async () => {
  resetColumnProbes()
  await d('nivaro_mail_inbound').del()
  await d('nivaro_mail_address_status').del()
  await d('nivaro_mail_sends').del()
  await d('nivaro_mail_log').del()
  await d('nivaro_mail_suppressions').del()
})

/** One send that went out: its mail-log row and, beside it, its send record (migration 608 never
 *  alters the mail log). */
async function send(
  over: {
    to?: string
    intended?: string | null
    collection?: string | null
    item?: string | null
    template?: string
    ext?: boolean
  } = {}
) {
  const n = ++seq
  const messageId = id(n, over.ext)
  const collection = over.collection === undefined ? 'invoices' : over.collection
  const item = over.item === undefined ? '42' : over.item
  await d('nivaro_mail_log').insert({
    to: over.to ?? PAT,
    subject: 'SE26INV-1 changed state',
    template: over.template ?? 'notification',
    collection,
    item,
    status: 'sent',
    created_at: new Date()
  })
  const row = await d('nivaro_mail_log').orderBy('id', 'desc').first()
  await d('nivaro_mail_sends').insert({
    message_id: messageId,
    mail_log_id: row.id,
    recipients: over.to ?? PAT,
    intended: over.intended ?? null,
    collection,
    item,
    template: over.template ?? 'notification',
    created_at: new Date()
  })
  return { id: Number(row.id), messageId }
}

/** The send record of a mail-log row (where the delivery status lives). */
const sendOf = (logId: number) => d('nivaro_mail_sends').where({ mail_log_id: logId }).first()

function msg(over: {
  from?: string
  /** Graph's sender; defaults to the From address. */
  sender?: string | null
  subject?: string
  headers?: MailboxHeader[]
  body?: string
  mailbox?: string
  graphId?: string
  attachments?: boolean
  mime?: Buffer | null
}): MailboxMessage {
  const graphId = over.graphId ?? `AAMk-${++seq}`
  const from = over.from ?? PAT
  return {
    id: graphId,
    internetMessageId: `<${graphId}@mail.example.com>`,
    conversationId: null,
    mailbox: over.mailbox ?? MAILBOX,
    subject: over.subject ?? 'RE: SE26INV-1 changed state',
    from: { name: 'Pat', address: from },
    sender: over.sender === null ? null : { name: 'Pat', address: over.sender ?? from },
    to: [{ name: null, address: MAILBOX }],
    cc: [],
    receivedAt: new Date().toISOString(),
    bodyText: over.body ?? 'Approved.\n\nFrom: App\nSent: today\nTo: Pat',
    hasAttachments: !!over.attachments,
    attachments: async () => [],
    mime: async () => over.mime ?? null,
    headers: async () => over.headers ?? []
  }
}

function deps(over: Partial<InboundMailState> = {}, extra: Partial<HandleDeps> = {}) {
  /** Every WRITE the stub made (a retry that finds its earlier write adds nothing). */
  const posted: Array<{
    user: string
    collection: string | null
    item: string | null
    text: string
    key: string
  }> = []
  const written = new Map<string, string>()
  const suppressed: string[] = []
  const settings: InboundMailState = {
    ...INBOUND_MAIL_DEFAULTS,
    enabled: true,
    mode: 'live',
    source: 'setting',
    active: true,
    locked: false,
    ...over
  }
  const dep: HandleDeps = {
    k: d,
    app: {} as never,
    now: () => new Date(),
    state: async () => settings,
    senderAddress: async () => MAILBOX,
    personByEmail: async (a) =>
      a === PAT
        ? { user: { id: PAT_ID, email: PAT } as never, isAdmin: false }
        : { refusal: 'No active person has this email address' },
    check: async (_who, sendRow) =>
      sendRow.collection === '__chat__'
        ? { ok: true, action: 'chat' }
        : { ok: true, action: 'comment' },
    frozen: async () => false,
    post: async (_app, who, sendRow, text, key) => {
      const target =
        sendRow.collection === '__chat__'
          ? `chat:${sendRow.item}`
          : `${sendRow.collection}:${sendRow.item}`
      const action = sendRow.collection === '__chat__' ? 'chat' : 'comment'
      const prior = written.get(key)
      if (prior) return { ok: true, action, target, ref: prior }
      const ref = action === 'chat' ? '901' : 'c-1'
      written.set(key, ref)
      posted.push({
        user: String(who.user.id),
        collection: sendRow.collection,
        item: sendRow.item,
        text,
        key
      })
      return { ok: true, action, target, ref }
    },
    suppress: async (a) => {
      suppressed.push(a)
      await d('nivaro_mail_suppressions').insert({
        address: a,
        reason: 'address bounced',
        count: 1
      })
    },
    ...extra
  }
  return { dep, posted, suppressed, written }
}

const inbound = () => d('nivaro_mail_inbound').orderBy('id', 'asc')

const ndr = (
  messageId: string,
  recipients: Parameters<typeof ndrMime>[0]['recipients'],
  over: Parameters<typeof msg>[0] = {}
) =>
  msg({
    from: NDR_FROM,
    subject: 'Undeliverable: SE26INV-1 changed state',
    headers: [
      { name: 'Content-Type', value: 'multipart/report; report-type=delivery-status' },
      { name: 'In-Reply-To', value: messageId },
      ...EXCHANGE_NDR
    ],
    body: "Delivery has failed to these recipients or groups:\n\nThe email address you entered couldn't be found.",
    mime: ndrMime({ returnedMessageId: messageId, recipients }),
    ...over
  })

describe('handleInboundMessage', () => {
  it('does nothing while off, or for another mailbox', async () => {
    const s = await send()
    const { dep } = deps({ active: false })
    expect((await handleInboundMessage(msg({ headers: replyTo(s.messageId) }), dep)).skipped).toBe(
      'off'
    )
    const on = deps()
    expect(
      (await handleInboundMessage(msg({ mailbox: 'other@example.com' }), on.dep)).skipped
    ).toBe('another mailbox')
    expect(await inbound()).toHaveLength(0)
  })

  it('leaves messages that answer none of OUR sends alone (recorded only with claim_unmatched)', async () => {
    const foreign = msg({ headers: replyTo(id(999_999)) })
    expect((await handleInboundMessage(foreign, deps().dep)).skipped).toBe('not ours')
    expect(await inbound()).toHaveLength(0)
    const r = await handleInboundMessage(
      msg({ from: MAILBOX, subject: 'copy' }),
      deps({ claim_unmatched: true }).dep
    )
    expect(r).toMatchObject({ kind: 'self_copy', action: 'none' })
    expect((await inbound())[0]).toMatchObject({
      kind: 'self_copy',
      action: 'none',
      mail_log_id: null
    })
  })

  it('L6: an unrelated message costs no headers read', async () => {
    let reads = 0
    const m = { ...msg({ subject: 'Lunch on Friday', body: 'See you there' }) }
    m.headers = async () => {
      reads++
      return []
    }
    expect((await handleInboundMessage(m, deps().dep)).skipped).toBe('not ours')
    expect(reads).toBe(0)
    const self = { ...msg({ from: MAILBOX, subject: 'RE: copy' }) }
    self.headers = m.headers
    await handleInboundMessage(self, deps().dep)
    expect(reads).toBe(0)
    // a reply-shaped subject is read
    const s = await send()
    const reply = { ...msg({ headers: replyTo(s.messageId) }) }
    const inner = reply.headers
    reply.headers = async () => {
      reads++
      return (await inner?.()) ?? []
    }
    expect((await handleInboundMessage(reply, deps().dep)).action).toBe('comment')
    expect(reads).toBe(1)
  })

  it('posts a proven staff reply to a record email as a comment, as the sender', async () => {
    const s = await send()
    const { dep, posted } = deps()
    const m = msg({ headers: replyTo(s.messageId), attachments: true })
    const r = await handleInboundMessage(m, dep)
    expect(r).toEqual({ kind: 'reply', action: 'comment' })
    expect(posted).toEqual([
      {
        user: PAT_ID,
        collection: 'invoices',
        item: '42',
        text: 'Approved.\n\n(The email had attachments; they were not added.)',
        key: emailKey(m)
      }
    ])
    expect(emailKey(m)).toMatch(/^email:[0-9a-f]{40}$/)
    expect((await inbound())[0]).toMatchObject({
      action: 'comment',
      target: 'invoices:42',
      result_ref: 'c-1',
      mail_log_id: s.id,
      preview: null
    })
  })

  it('L2: mailed @mentions are made quiet, except an explicit leading @handle', async () => {
    const s = await send()
    const { dep, posted } = deps()
    await handleInboundMessage(
      msg({ headers: replyTo(s.messageId), body: '@sam fine by me, cc @everyone and @[Lee]' }),
      dep
    )
    expect(posted[0].text).toBe('@sam fine by me, cc @⁠everyone and @⁠[Lee]')
  })

  it('posts a reply to a chat email into that room', async () => {
    const s = await send({ collection: '__chat__', item: 'dm:a:b' })
    const { dep, posted } = deps()
    const r = await handleInboundMessage(
      msg({
        headers: [proof('example.com'), { name: 'References', value: s.messageId }, INTERNAL]
      }),
      dep
    )
    expect(r.action).toBe('chat')
    expect(posted[0]).toMatchObject({ collection: '__chat__', item: 'dm:a:b' })
  })

  it('leaves a reply to an EXTENSION send to the extension (bid replies stay with efp-ops)', async () => {
    const s = await send({ ext: true, template: 'efp-ops:bid-request' })
    const { dep, posted } = deps()
    const r = await handleInboundMessage(msg({ headers: replyTo(s.messageId) }), dep)
    expect(r.action).toBe('extension')
    expect(posted).toHaveLength(0)
    expect((await inbound())[0]).toMatchObject({
      action: 'extension',
      target: 'efp-ops:bid-request'
    })
  })

  it('H1: AuthAs Internal alone, a DMARC none/fail, or a delegate sender is never proof', async () => {
    const s = await send()
    const { dep, posted } = deps()
    const cases: Array<Parameters<typeof msg>[0]> = [
      { headers: [{ name: 'In-Reply-To', value: s.messageId }, INTERNAL] },
      {
        headers: [
          proof('example.com', 'none'),
          { name: 'In-Reply-To', value: s.messageId },
          INTERNAL
        ]
      },
      {
        headers: [
          proof('example.com', 'fail'),
          { name: 'In-Reply-To', value: s.messageId },
          INTERNAL
        ]
      },
      { headers: replyTo(s.messageId), sender: 'assistant@example.com' },
      { headers: replyTo(s.messageId), sender: null }
    ]
    for (const m of cases) {
      const r = await handleInboundMessage(msg(m), dep)
      expect(r.action).toBe('refused')
      const row = await d('nivaro_mail_inbound').orderBy('id', 'desc').first()
      expect(row.refusal).toMatch(/could not be proven/)
      // unproven mail never keeps a preview (M3)
      expect(row.preview).toBeNull()
    }
    expect(posted).toHaveLength(0)
  })

  it('refuses a non-recipient, an empty reply and an unknown person — preview only for a proven record reply', async () => {
    const s = await send({ to: `${PAT}, boss@example.com` })
    const cases: Array<[Parameters<typeof msg>[0], RegExp]> = [
      [{ from: 'stranger@example.com', headers: replyTo(s.messageId) }, /not a recipient/],
      [{ body: '\n\nFrom: App\nSent: x\n', headers: replyTo(s.messageId) }, /Nothing was left/],
      [{ from: 'boss@example.com', headers: replyTo(s.messageId) }, /No active person/]
    ]
    const { dep, posted } = deps()
    for (const [m, why] of cases) {
      const r = await handleInboundMessage(msg(m), dep)
      expect(r.action).toBe('refused')
      const row = await d('nivaro_mail_inbound').orderBy('id', 'desc').first()
      expect(row.refusal).toMatch(why)
    }
    expect(posted).toHaveLength(0)
    expect((await inbound())[0].preview).toBe('Approved.')
    // a refused reply to a CHAT email keeps no preview
    const chat = await send({ collection: '__chat__', item: 'dm:a:b' })
    await handleInboundMessage(
      msg({ from: 'stranger@example.com', headers: replyTo(chat.messageId) }),
      dep
    )
    expect((await d('nivaro_mail_inbound').orderBy('id', 'desc').first()).preview).toBeNull()
  })

  it('L3: a test-mode send is answered only by who it was MEANT for, never the test inbox', async () => {
    const s = await send({ to: 'tester@example.com', intended: PAT })
    const { dep, posted } = deps(
      {},
      {
        personByEmail: async (a) =>
          a === PAT || a === 'tester@example.com'
            ? { user: { id: PAT_ID, email: a } as never, isAdmin: false }
            : { refusal: 'No active person has this email address' }
      }
    )
    const fromTester = await handleInboundMessage(
      msg({ from: 'tester@example.com', headers: replyTo(s.messageId) }),
      dep
    )
    expect(fromTester.action).toBe('refused')
    expect((await d('nivaro_mail_inbound').orderBy('id', 'desc').first()).refusal).toMatch(
      /not a recipient/
    )
    expect((await handleInboundMessage(msg({ headers: replyTo(s.messageId) }), dep)).action).toBe(
      'comment'
    )
    expect(posted).toHaveLength(1)
  })

  it('L4: a reply never lands on a system table', async () => {
    for (const collection of ['nivaro_tasks', 'directus_users', '__system']) {
      const s = await send({ collection, item: '7' })
      const { dep, posted } = deps()
      expect((await handleInboundMessage(msg({ headers: replyTo(s.messageId) }), dep)).action).toBe(
        'refused'
      )
      expect((await d('nivaro_mail_inbound').orderBy('id', 'desc').first()).refusal).toMatch(
        /not about a record or a chat/
      )
      expect(posted).toHaveLength(0)
    }
  })

  it('a refusal from the comments service is recorded, nothing posted', async () => {
    const s = await send()
    const { dep } = deps(
      {},
      { post: async () => ({ ok: false, refusal: 'They cannot open this record' }) }
    )
    const r = await handleInboundMessage(msg({ headers: replyTo(s.messageId) }), dep)
    expect(r.action).toBe('refused')
    expect((await inbound())[0].refusal).toBe('They cannot open this record')
  })

  it('bounces: send marked with a fixed phrase, address bad, suppressed only on a SECOND send; a sign-in clears it', async () => {
    const a = await send({ to: 'gone@example.com' })
    const b = await send({ to: 'gone@example.com' })
    const { dep, suppressed } = deps()
    const gone = [
      {
        address: 'gone@example.com',
        diagnostic: '550 5.1.10 <script>alert(1)</script> call 555-0100 to restore'
      }
    ]
    expect((await handleInboundMessage(ndr(a.messageId, gone), dep)).action).toBe('bounce')
    const sendA = await sendOf(a.id)
    expect(sendA).toMatchObject({ delivery_status: 'bounced' })
    expect(sendA.delivery_detail).toBe('gone@example.com: The recipient was not found (5.1.10)')
    expect(sendA.delivery_detail).not.toMatch(/script|555/)
    // the mail log itself is never written
    expect(await d('nivaro_mail_log').where({ id: a.id }).first()).toMatchObject({ status: 'sent' })
    const addr = () =>
      d('nivaro_mail_address_status').where({ address: 'gone@example.com' }).first()
    expect(await addr()).toMatchObject({ status: 'bad', hard_count: 1 })
    expect((await addr()).last_reason).toBe('The recipient was not found (5.1.10)')
    // M2: a second report about the SAME send counts nothing (one bounce per address per send)
    await handleInboundMessage(ndr(a.messageId, gone), dep)
    expect(await addr()).toMatchObject({ status: 'bad', hard_count: 1 })
    expect(suppressed).toEqual([])
    await handleInboundMessage(ndr(b.messageId, gone), dep)
    expect(await addr()).toMatchObject({ status: 'suppressed', hard_count: 2 })
    expect(suppressed).toEqual(['gone@example.com'])
    expect(await bounceFlagFor('Gone@Example.com')).toMatchObject({ status: 'suppressed' })
    const prev = await clearBouncedAddress('gone@example.com', 'sign_in', 'u-1')
    expect(prev?.status).toBe('suppressed')
    expect(await addr()).toMatchObject({ status: 'ok', cleared_how: 'sign_in', hard_count: 0 })
    expect(
      await d('nivaro_mail_suppressions').where({ address: 'gone@example.com' }).first()
    ).toBeUndefined()
    expect(await bounceFlagFor('gone@example.com')).toBeNull()
  })

  it('M2: one report listing the same address twice counts once; suppress_after 1 still needs two sends', async () => {
    const s = await send({ to: 'gone@example.com' })
    const { dep, suppressed } = deps({ suppress_after: 1 })
    await handleInboundMessage(
      ndr(s.messageId, [{ address: 'gone@example.com' }, { address: 'gone@example.com' }]),
      dep
    )
    expect(
      await d('nivaro_mail_address_status').where({ address: 'gone@example.com' }).first()
    ).toMatchObject({ status: 'bad', hard_count: 1 })
    expect(suppressed).toEqual([])
  })

  it('a delay, then an automatic reply: delayed → auto_reply; never posted', async () => {
    const s = await send()
    const { dep, posted } = deps()
    await handleInboundMessage(
      ndr(
        s.messageId,
        [{ address: PAT, action: 'delayed', status: '4.4.7', diagnostic: 'timeout' }],
        {
          subject: 'Delivery delayed: x',
          body: "Delivery is delayed to these recipients or groups:\n\nThis message hasn't been delivered yet."
        }
      ),
      dep
    )
    expect((await sendOf(s.id)).delivery_status).toBe('delayed')
    // S5: an automatic reply from an UNPROVEN sender never reads as "arrived".
    const unproven = await handleInboundMessage(
      msg({
        subject: 'Automatic reply: x',
        headers: [
          { name: 'Auto-Submitted', value: 'auto-replied' },
          { name: 'In-Reply-To', value: s.messageId },
          INTERNAL
        ]
      }),
      dep
    )
    expect(unproven.action).toBe('report_unverified')
    expect((await sendOf(s.id)).delivery_status).toBe('delayed')
    expect((await inbound()).at(-1)?.refusal).toMatch(/could not be proven/)
    const r = await handleInboundMessage(
      msg({
        subject: 'Automatic reply: x',
        headers: [
          { name: 'Auto-Submitted', value: 'auto-replied' },
          { name: 'In-Reply-To', value: s.messageId },
          proof('example.com'),
          INTERNAL
        ]
      }),
      dep
    )
    expect(r.action).toBe('auto_reply')
    expect((await sendOf(s.id)).delivery_status).toBe('auto_reply')
    expect(posted).toHaveLength(0)
    expect(await d('nivaro_mail_address_status')).toHaveLength(0)
  })

  it('the report’s own delivery-status part decides failed vs delayed, never its subject', async () => {
    const s = await send({ to: 'gone@example.com' })
    const { dep } = deps()
    // "Delivery delayed" subject, but the part says failed
    const r = await handleInboundMessage(
      ndr(s.messageId, [{ address: 'gone@example.com', action: 'failed', status: '5.1.1' }], {
        subject: 'Delivery delayed: x'
      }),
      dep
    )
    expect(r.action).toBe('bounce')
  })

  describe('forged delivery reports never touch an address', () => {
    const eop = (pass: string) => ({
      name: 'Authentication-Results',
      value: `mx.microsoft.com 1; spf=pass (sender IP is 192.0.2.7) smtp.mailfrom=${pass}; dkim=none (message not signed) header.d=none;dmarc=pass action=none header.from=${pass};compauth=pass reason=100`
    })
    const ANON: MailboxHeader = { name: 'X-MS-Exchange-Organization-AuthAs', value: 'Anonymous' }
    const NULL_RP: MailboxHeader = { name: 'Return-Path', value: '<>' }
    /** Our inbound edge took it from `host` (an outside server): the top of our Received run. */
    const edge = (host: string): MailboxHeader => ({
      name: 'Received',
      value: `from ${host} (192.0.2.9) by BN8NAM00FT001.mail.protection.outlook.com (10.0.0.1) with Microsoft SMTP Server; Mon, 8 Dec 2026 10:00:00 +0000`
    })
    /** A remote postmaster's report the way it really arrives: null sender, our edge took it from
     *  its Reporting-MTA, Exchange's trusted pass for its domain. */
    const remote = (domain: string, mta: string): MailboxHeader[] => [
      NULL_RP,
      edge(mta),
      eop(domain),
      ANON
    ]
    const untouched = async (logId: number) => {
      expect(await d('nivaro_mail_address_status')).toHaveLength(0)
      expect(await d('nivaro_mail_suppressions')).toHaveLength(0)
      return sendOf(logId)
    }
    const report = (
      s: { messageId: string },
      from: string,
      headers: MailboxHeader[],
      over: Partial<Parameters<typeof ndrMime>[0]> = {}
    ) =>
      msg({
        from,
        subject: 'Undeliverable: x',
        headers: [{ name: 'In-Reply-To', value: s.messageId }, ...headers],
        mime: ndrMime({
          returnedMessageId: s.messageId,
          recipients: [{ address: 'gone@example.com' }],
          ...over
        })
      })

    it('a real report naming an outside address counts only the send’s own recipient', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep } = deps()
      const r = await handleInboundMessage(
        ndr(s.messageId, [{ address: 'gone@example.com' }, { address: 'ceo@victim.example' }]),
        dep
      )
      expect(r.action).toBe('bounce')
      expect((await d('nivaro_mail_address_status')).map((x) => x.address)).toEqual([
        'gone@example.com'
      ])
      const forgedOnly = await send({ to: 'gone@example.com' })
      await handleInboundMessage(
        ndr(forgedOnly.messageId, [{ address: 'ceo@victim.example' }]),
        dep
      )
      expect(
        await d('nivaro_mail_address_status').where({ address: 'ceo@victim.example' }).first()
      ).toBeUndefined()
    })

    it('a report from an outside sender (not our Exchange) is unverified: shown, never counted', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep, suppressed } = deps()
      const r = await handleInboundMessage(
        report(s, 'attacker@evil.example', [ANON, eop('evil.example')]),
        dep
      )
      expect(r.action).toBe('report_unverified')
      const row = await untouched(s.id)
      expect(row.delivery_status).toBe('unverified')
      expect(row.delivery_detail).toMatch(/not counted/)
      expect(suppressed).toEqual([])
      expect((await inbound())[0]).toMatchObject({
        action: 'report_unverified',
        result_ref: 'mta:mw2pr00mb0001.namprd00.prod.outlook.com'
      })
    })

    it('M1: a From without @ is never the null sender; Return-Path <> is', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep } = deps()
      const noAt = report(s, 'MAILER-DAEMON', [ANON, eop('example.com')])
      noAt.from = { name: 'Mail Delivery System', address: 'MAILER-DAEMON' }
      expect((await handleInboundMessage(noAt, dep)).action).toBe('report_unverified')
      expect((await d('nivaro_mail_inbound').orderBy('id', 'desc').first()).refusal).toMatch(
        /null sender/
      )
      await untouched(s.id)
    })

    it('M1: our own domain without the null envelope sender is unverified', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep } = deps()
      const headers = EXCHANGE_NDR.filter((h) => h.name !== 'Return-Path')
      expect((await handleInboundMessage(report(s, NDR_FROM, headers), dep)).action).toBe(
        'report_unverified'
      )
      expect((await d('nivaro_mail_inbound').orderBy('id', 'desc').first()).refusal).toMatch(
        /null sender/
      )
      await untouched(s.id)
    })

    it('M1: our own Exchange’s report without a DMARC pass (the on-prem shape) is unverified; Is-Ndr never helps', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep } = deps()
      const headers = [
        ...EXCHANGE_NDR.filter((h) => h.name !== 'Authentication-Results'),
        proof('example.com', 'fail'),
        IS_NDR
      ]
      expect((await handleInboundMessage(report(s, NDR_FROM, headers), dep)).action).toBe(
        'report_unverified'
      )
      await untouched(s.id)
    })

    it('an outside postmaster whose domain is not a recipient’s is unverified', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep } = deps()
      const r = await handleInboundMessage(
        report(s, 'postmaster@evil.example', [ANON, eop('evil.example')]),
        dep
      )
      expect(r.action).toBe('report_unverified')
      await untouched(s.id)
    })

    it('the recipient domain’s own postmaster, with a trusted pass, counts', async () => {
      const s = await send({ to: 'gone@partner.example' })
      const { dep } = deps()
      const r = await handleInboundMessage(
        report(s, 'postmaster@partner.example', remote('partner.example', 'mx1.partner.example'), {
          recipients: [{ address: 'gone@partner.example' }],
          reportingMta: 'mx1.partner.example'
        }),
        dep
      )
      expect(r.action).toBe('bounce')
      expect(
        await d('nivaro_mail_address_status').where({ address: 'gone@partner.example' }).first()
      ).toMatchObject({ status: 'bad' })
    })

    it('S1: postmaster@vendor-a naming a vendor-b and an own-domain recipient counts neither', async () => {
      const s = await send({
        to: 'gone@vendor-a.example, x@vendor-b.example, staff@example.com'
      })
      const { dep, suppressed } = deps()
      const r = await handleInboundMessage(
        report(
          s,
          'postmaster@vendor-a.example',
          remote('vendor-a.example', 'mx1.vendor-a.example'),
          {
            recipients: [{ address: 'x@vendor-b.example' }, { address: 'staff@example.com' }],
            reportingMta: 'mx1.vendor-a.example'
          }
        ),
        dep
      )
      expect(r.action).toBe('report_unverified')
      const row = await untouched(s.id)
      expect(row.delivery_status).toBe('unverified')
      expect(suppressed).toEqual([])
      expect((await inbound()).at(-1)?.refusal).toMatch(/no failed recipient at vendor-a\.example/)

      // Its own domain's recipient in the same report counts, and only that one.
      const s2 = await send({ to: 'gone@vendor-a.example, x@vendor-b.example, staff@example.com' })
      const r2 = await handleInboundMessage(
        report(
          s2,
          'postmaster@vendor-a.example',
          remote('vendor-a.example', 'mx1.vendor-a.example'),
          {
            recipients: [
              { address: 'gone@vendor-a.example' },
              { address: 'x@vendor-b.example' },
              { address: 'staff@example.com' }
            ],
            reportingMta: 'mx1.vendor-a.example'
          }
        ),
        dep
      )
      expect(r2.action).toBe('bounce')
      expect((await d('nivaro_mail_address_status')).map((x) => x.address)).toEqual([
        'gone@vendor-a.example'
      ])
      expect((await sendOf(s2.id)).delivery_status).toBe('bounced')
    })

    it('S1: a null-sender report (no From) counts only the domain that actually passed', async () => {
      const s = await send({ to: 'gone@vendor-a.example, x@vendor-b.example' })
      const { dep } = deps()
      const m = report(
        s,
        'postmaster@vendor-a.example',
        remote('vendor-a.example', 'mx1.vendor-a.example'),
        {
          recipients: [{ address: 'gone@vendor-a.example' }, { address: 'x@vendor-b.example' }],
          reportingMta: 'mx1.vendor-a.example'
        }
      )
      m.from = null
      expect((await handleInboundMessage(m, dep)).action).toBe('bounce')
      expect((await d('nivaro_mail_address_status')).map((x) => x.address)).toEqual([
        'gone@vendor-a.example'
      ])
    })

    it('S2: a remote postmaster report without the null envelope sender is unverified', async () => {
      const s = await send({ to: 'gone@partner.example' })
      const { dep } = deps()
      const headers = remote('partner.example', 'mx1.partner.example').filter(
        (x) => x.name !== 'Return-Path'
      )
      const r = await handleInboundMessage(
        report(s, 'postmaster@partner.example', headers, {
          recipients: [{ address: 'gone@partner.example' }],
          reportingMta: 'mx1.partner.example'
        }),
        dep
      )
      expect(r.action).toBe('report_unverified')
      expect((await inbound()).at(-1)?.refusal).toMatch(/null sender/)
      await untouched(s.id)
    })

    it('S3: with no relay list set, a Reporting-MTA outside our Received run is still unverified', async () => {
      const s = await send({ to: 'gone@partner.example' })
      const { dep } = deps()
      const r = await handleInboundMessage(
        report(s, 'postmaster@partner.example', remote('partner.example', 'mx1.partner.example'), {
          recipients: [{ address: 'gone@partner.example' }],
          reportingMta: 'mx9.partner.example'
        }),
        dep
      )
      expect(r.action).toBe('report_unverified')
      expect((await inbound()).at(-1)?.refusal).toMatch(/Received headers our servers added/)
      await untouched(s.id)
    })

    it('a report whose returned headers lack the send’s Message-ID is unverified', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep } = deps()
      const r = await handleInboundMessage(
        report(s, NDR_FROM, EXCHANGE_NDR, { returnedMessageId: null }),
        dep
      )
      expect(r.action).toBe('report_unverified')
      expect((await inbound())[0].refusal).toMatch(/Message-ID/)
      await untouched(s.id)
    })

    it('a subject-only "Undeliverable:" (no multipart/report) never changes an address', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep } = deps()
      const m = report(s, NDR_FROM, EXCHANGE_NDR)
      m.mime = async () => null
      m.bodyText =
        'Delivery has failed to these recipients or groups:\n\ngone@example.com\nuser unknown'
      const r = await handleInboundMessage(m, dep)
      expect(r.action).toBe('report_unverified')
      await untouched(s.id)
    })

    it('L5 relays: the Reporting-MTA must be listed AND in the Received headers our servers added', async () => {
      const relay = 'relay01.example.net'
      const chain = (by: string, fromHost: string): MailboxHeader => ({
        name: 'Received',
        value: `from ${fromHost} (192.0.2.1) by ${by} with Microsoft SMTP Server; Mon, 8 Dec 2026 10:00:00 +0000`
      })
      vi.stubEnv('INBOUND_MAIL_REPORTING_MTAS', 'example.net')
      try {
        const { dep } = deps()
        // not listed
        const s1 = await send({ to: 'gone@example.com' })
        expect(
          (
            await handleInboundMessage(
              report(s1, NDR_FROM, [chain('mbx1.prod.outlook.com', relay), ...EXCHANGE_NDR], {
                reportingMta: 'relay.evil.example'
              }),
              dep
            )
          ).action
        ).toBe('report_unverified')
        // listed, but only named in a Received header BELOW one somebody else wrote
        const s2 = await send({ to: 'gone@example.com' })
        expect(
          (
            await handleInboundMessage(
              report(
                s2,
                NDR_FROM,
                [
                  chain('mbx1.prod.outlook.com', 'smtp.evil.example'),
                  chain('smtp.evil.example', relay),
                  ...EXCHANGE_NDR
                ],
                { reportingMta: relay }
              ),
              dep
            )
          ).action
        ).toBe('report_unverified')
        await untouched(s2.id)
        // listed and in our servers' run of Received headers (below the topmost): counts
        const s3 = await send({ to: 'gone@example.com' })
        expect(
          (
            await handleInboundMessage(
              report(
                s3,
                NDR_FROM,
                [
                  chain('mbx1.prod.outlook.com', 'edge1.prod.outlook.com'),
                  chain('edge1.prod.outlook.com', relay),
                  ...EXCHANGE_NDR
                ],
                { reportingMta: relay }
              ),
              dep
            )
          ).action
        ).toBe('bounce')
      } finally {
        vi.unstubAllEnvs()
      }
    })

    it('an internal person’s forged report (AuthAs Internal, NDR marks, a human From) is refused', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep, suppressed } = deps()
      const r = await handleInboundMessage(report(s, PAT, [...EXCHANGE_NDR, IS_NDR]), dep)
      expect(r.action).toBe('report_unverified')
      expect(suppressed).toEqual([])
      await untouched(s.id)
    })

    it('an internal system sender without Exchange’s NDR evidence is refused', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep } = deps()
      const r = await handleInboundMessage(
        report(s, 'mailer-daemon@example.com', [
          { name: 'Return-Path', value: '<>' },
          proof('example.com'),
          INTERNAL
        ]),
        dep
      )
      expect(r.action).toBe('report_unverified')
      await untouched(s.id)
    })

    it('a postmaster report from OUR domain with an SPF/DMARC pass is refused unless it came the Exchange way', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep } = deps()
      const r = await handleInboundMessage(
        report(s, 'postmaster@example.com', [ANON, eop('example.com')]),
        dep
      )
      expect(r.action).toBe('report_unverified')
      await untouched(s.id)

      const again = await send({ to: 'gone@example.com' })
      const viaExchange = await handleInboundMessage(
        report(again, 'postmaster@example.com', EXCHANGE_NDR),
        dep
      )
      expect(viaExchange.action).toBe('bounce')
    })

    it('a postmaster on a recipient’s SUBDOMAIN of our domain never verifies by SPF', async () => {
      const s = await send({ to: 'gone@mail.example.com' })
      const { dep } = deps()
      const r = await handleInboundMessage(
        report(s, 'postmaster@mail.example.com', [ANON, eop('mail.example.com')], {
          recipients: [{ address: 'gone@mail.example.com' }]
        }),
        dep
      )
      expect(r.action).toBe('report_unverified')
      await untouched(s.id)
    })

    it('the real Exchange NDR shape counts', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep } = deps()
      const r = await handleInboundMessage(
        report(s, 'microsoftexchange329e71ec88ae4615bbc36ab6ce41109e@example.com', [
          ...EXCHANGE_NDR,
          IS_NDR
        ]),
        dep
      )
      expect(r.action).toBe('bounce')
      expect((await sendOf(s.id)).delivery_status).toBe('bounced')
    })
  })

  it('dry run records what it WOULD do (after the same read-only checks) and changes nothing', async () => {
    const s = await send({ to: 'gone@example.com' })
    const r2 = await send()
    const { dep, posted, suppressed } = deps(
      { mode: 'dry_run' },
      {
        check: async (_who, sendRow) =>
          sendRow.item === 'locked'
            ? { ok: false, refusal: 'They cannot open this record' }
            : { ok: true, action: 'comment' }
      }
    )
    await handleInboundMessage(ndr(s.messageId, [{ address: 'gone@example.com' }]), dep)
    await handleInboundMessage(msg({ headers: replyTo(r2.messageId) }), dep)
    await handleInboundMessage(
      msg({ headers: [{ name: 'In-Reply-To', value: r2.messageId }, INTERNAL] }),
      dep
    )
    const locked = await send({ item: 'locked' })
    await handleInboundMessage(msg({ headers: replyTo(locked.messageId) }), dep)
    const rows = await inbound()
    expect(rows.map((r) => r.action)).toEqual([
      'would_bounce',
      'would_comment',
      'would_refuse',
      'would_refuse'
    ])
    expect(rows[3].refusal).toBe('They cannot open this record')
    expect((await sendOf(s.id)).delivery_status).toBeNull()
    expect(await d('nivaro_mail_address_status')).toHaveLength(0)
    expect(posted).toHaveLength(0)
    expect(suppressed).toHaveLength(0)
  })

  it('I1: a retry after a partial success never posts twice, and the posted reply stays in the log', async () => {
    const s = await send()
    const m = msg({ headers: replyTo(s.messageId) })
    const base = deps()
    let first = true
    const flaky: HandleDeps = {
      ...base.dep,
      post: async (...args) => {
        const r = await base.dep.post(...args)
        // the write landed, then the process lost its database before recording it
        if (first) {
          first = false
          throw new Error('database went away')
        }
        return r
      }
    }
    await expect(handleInboundMessage(m, flaky)).rejects.toThrow('database went away')
    // the claim is kept ('working'), never released
    expect((await inbound()).map((r) => r.action)).toEqual(['working'])
    expect(base.posted).toHaveLength(1)
    // the reader's retry resumes the same claim; the write finds itself by its emailKey
    expect((await handleInboundMessage(m, flaky)).action).toBe('comment')
    expect(base.posted).toHaveLength(1)
    expect(base.written.get(emailKey(m))).toBe('c-1')
    const rows = await inbound()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ action: 'comment', result_ref: 'c-1' })
    expect((await handleInboundMessage(m, flaky)).skipped).toBe('seen')
  })

  it('M4: the maintenance write freeze holds a reply (thrown → retried), never refuses it', async () => {
    const s = await send()
    const m = msg({ headers: replyTo(s.messageId) })
    let frozen = true
    const { dep, posted } = deps({}, { frozen: async () => frozen })
    await expect(handleInboundMessage(m, dep)).rejects.toBeInstanceOf(InboundFrozenError)
    expect(posted).toHaveLength(0)
    expect((await inbound())[0].action).toBe('working')
    frozen = false
    expect((await handleInboundMessage(m, dep)).action).toBe('comment')
    expect(posted).toHaveLength(1)
  })

  it('a database behind 608 does nothing', async () => {
    const empty = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true
    })
    const { dep } = deps({}, { k: empty })
    expect((await handleInboundMessage(msg({}), dep)).skipped).toBe('tables missing')
    await empty.destroy()
  })
})

const { coreTakesReply } = await import('../../../services/inbound-mail/listener.js')
const { saveInboundSettings, bustInboundSettingsCache } = await import(
  '../../../services/inbound-mail/settings.js'
)

describe('ctx.mailboxes.coreTakesReply (the efp-ops / core split)', () => {
  const configure = async (patch: Record<string, unknown>) => {
    await saveInboundSettings({ enabled: true, mailbox: MAILBOX, ...patch })
    bustInboundSettingsCache()
  }

  beforeAll(async () => {
    if (!(await d.schema.hasTable('nivaro_settings_overrides')))
      await d.schema.createTable('nivaro_settings_overrides', (t) => {
        t.increments('id')
        t.string('instance_key', 255)
        t.text('data')
        t.dateTime('updated_at')
        t.dateTime('created_at')
      })
  })

  it('true only when core WILL post: live, posting, a CORE send, and every check passes (L7)', async () => {
    const { dep } = deps()
    const takes = (m: MailboxMessage) => coreTakesReply(m, dep)
    const core = await send()
    const ext = await send({ ext: true })
    await configure({ mode: 'live', post_replies: true })
    expect(await takes(msg({ headers: replyTo(core.messageId) }))).toBe(true)
    expect(await takes(msg({ headers: replyTo(ext.messageId) }))).toBe(false)
    expect(await takes(msg({ headers: replyTo(id(999_999)) }))).toBe(false)
    expect(
      await takes(msg({ mailbox: 'other@example.com', headers: replyTo(core.messageId) }))
    ).toBe(false)
    // core would refuse it → false, so the extension keeps its own filing
    expect(
      await takes(msg({ headers: [{ name: 'In-Reply-To', value: core.messageId }, INTERNAL] }))
    ).toBe(false)
    expect(await takes(msg({ from: 'vendor@example.com', headers: replyTo(core.messageId) }))).toBe(
      false
    )
    expect(
      await coreTakesReply(msg({ headers: replyTo(core.messageId) }), {
        ...dep,
        check: async () => ({ ok: false, refusal: 'They cannot open this record' })
      })
    ).toBe(false)
    await configure({ mode: 'dry_run' })
    expect(await takes(msg({ headers: replyTo(core.messageId) }))).toBe(false)
    await configure({ mode: 'live', post_replies: false })
    expect(await takes(msg({ headers: replyTo(core.messageId) }))).toBe(false)
    await configure({ enabled: false, mode: 'live', post_replies: true })
    expect(await takes(msg({ headers: replyTo(core.messageId) }))).toBe(false)
  })
})

describe('pruning (M3: previews 7 days)', () => {
  it('sends + inbound rows go at 30 days, unmatched mail at 7, previews are blanked at 7', async () => {
    const { pruneInboundMail } = await import('../../../services/inbound-mail/store.js')
    const now = new Date('2026-12-08T12:00:00Z')
    const ago = (days: number) => new Date(now.getTime() - days * 86_400_000)
    const row = (n: number, over: Record<string, unknown>) => ({
      graph_id: `g${n}`,
      kind: 'reply',
      action: 'refused',
      created_at: now,
      ...over
    })
    await d('nivaro_mail_inbound').insert([
      row(1, { created_at: ago(31), mail_log_id: 1 }),
      row(2, { created_at: ago(8), mail_log_id: 1, preview: 'what they wrote' }),
      row(3, { created_at: ago(6), mail_log_id: 1, preview: 'kept' }),
      row(4, { created_at: ago(8), action: 'none', mail_log_id: null }),
      row(5, { created_at: ago(6), action: 'none', mail_log_id: null })
    ])
    await d('nivaro_mail_sends').insert([
      { message_id: '<a@example.com>', created_at: ago(31) },
      { message_id: '<b@example.com>', created_at: ago(29) }
    ])
    await pruneInboundMail(d, now)
    const left = await d('nivaro_mail_inbound').orderBy('graph_id').select('graph_id', 'preview')
    expect(left).toEqual([
      { graph_id: 'g2', preview: null },
      { graph_id: 'g3', preview: 'kept' },
      { graph_id: 'g5', preview: null }
    ])
    expect(await d('nivaro_mail_sends').pluck('message_id')).toEqual(['<b@example.com>'])
  })
})

describe('mail log chips come from nivaro_mail_sends (I3: the mail log is never altered)', () => {
  it('withDelivery adds each row’s status by mail_log_id; rows without one get nulls', async () => {
    const { withDelivery } = await import('../../../services/inbound-mail/message-id.js')
    await d('nivaro_mail_sends').insert([
      {
        message_id: '<s1@example.com>',
        mail_log_id: 41,
        delivery_status: 'bounced',
        delivery_detail: 'gone@example.org: The mailbox does not exist (5.1.1)',
        delivery_at: new Date('2026-12-08T10:00:00Z'),
        created_at: new Date()
      },
      { message_id: '<s2@example.com>', mail_log_id: 42, created_at: new Date() }
    ])
    const out = await withDelivery([{ id: 41 }, { id: 42 }, { id: 43 }])
    expect(out[0]).toMatchObject({ id: 41, delivery_status: 'bounced' })
    expect(String(out[0].delivery_detail)).toMatch(/5\.1\.1/)
    expect(out[1]).toMatchObject({ id: 42, delivery_status: null })
    expect(out[2]).toMatchObject({ id: 43, delivery_status: null })
  })
})
