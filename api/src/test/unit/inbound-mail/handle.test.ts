import type { MailboxHeader, MailboxMessage } from '@nivaro/extension-kit'
import type { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The whole inbound path on a real (in-memory SQLite) database with migration 608 applied: a fake
// mailbox message in, the mail log / address status / inbound log out. Posting is a stub that
// records what it was asked to post (the comment + chat services have their own tests); the
// posting stub's target is checked against the matched send. No real mail, no real mailbox.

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
const { handleInboundMessage } = await import('../../../services/inbound-mail/handle.js')
type HandleDeps = import('../../../services/inbound-mail/handle.js').HandleDeps
const { INBOUND_MAIL_DEFAULTS } = await import('../../../services/inbound-mail/settings.js')
type InboundMailState = import('../../../services/inbound-mail/settings.js').InboundMailState
const { clearBouncedAddress, bounceFlagFor } = await import(
  '../../../services/inbound-mail/addresses.js'
)
const { messageIdFields } = await import('../../../services/inbound-mail/message-id.js')
const { ndrMime } = await import('./ndr-fixture.js')

sqliteCompat()

const MAILBOX = 'app-mailbox@example.com'
const PAT = 'pat.person@example.com'
const id = (n: number, ext = false) =>
  `<nvr.${ext ? 'ext.' : ''}${String(n).padStart(32, '0')}@example.com>`
const INTERNAL: MailboxHeader = { name: 'X-MS-Exchange-Organization-AuthAs', value: 'Internal' }
/** What our own Exchange stamps on its non-delivery report (MicrosoftExchange… sender). */
const EXCHANGE_NDR: MailboxHeader[] = [
  INTERNAL,
  { name: 'X-MS-Exchange-Organization-SCL', value: '-1' },
  {
    name: 'X-MS-Exchange-Organization-AuthSource',
    value: 'MW2PR00MB0001.namprd00.prod.outlook.com'
  }
]
const IS_NDR: MailboxHeader = { name: 'X-MS-Exchange-Message-Is-Ndr', value: '' }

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
  await d('nivaro_mail_log').del()
  await d('nivaro_mail_suppressions').del()
})

async function send(
  over: {
    to?: string
    collection?: string | null
    item?: string | null
    template?: string
    ext?: boolean
  } = {}
) {
  const n = ++seq
  const messageId = id(n, over.ext)
  await d('nivaro_mail_log').insert({
    to: over.to ?? PAT,
    subject: 'SE26INV-1 changed state',
    template: over.template ?? 'notification',
    collection: over.collection === undefined ? 'invoices' : over.collection,
    item: over.item === undefined ? '42' : over.item,
    status: 'sent',
    created_at: new Date(),
    ...(await messageIdFields(messageId))
  })
  const row = await d('nivaro_mail_log').orderBy('id', 'desc').first()
  return { id: Number(row.id), messageId }
}

function msg(over: {
  from?: string
  subject?: string
  headers?: MailboxHeader[]
  body?: string
  mailbox?: string
  graphId?: string
  attachments?: boolean
  mime?: Buffer | null
}): MailboxMessage {
  const graphId = over.graphId ?? `AAMk-${++seq}`
  return {
    id: graphId,
    internetMessageId: `<${graphId}@mail.example.com>`,
    conversationId: null,
    mailbox: over.mailbox ?? MAILBOX,
    subject: over.subject ?? 'RE: SE26INV-1 changed state',
    from: { name: 'Pat', address: over.from ?? PAT },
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
  const posted: Array<{
    user: string
    collection: string | null
    item: string | null
    text: string
  }> = []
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
        ? {
            user: { id: '11111111-1111-4111-8111-111111111111', email: PAT } as never,
            isAdmin: false
          }
        : { refusal: 'No active person has this email address' },
    post: async (_app, who, sendRow, text) => {
      posted.push({
        user: String(who.user.id),
        collection: sendRow.collection,
        item: sendRow.item,
        text
      })
      return sendRow.collection === '__chat__'
        ? { ok: true, action: 'chat', target: `chat:${sendRow.item}`, ref: '901' }
        : {
            ok: true,
            action: 'comment',
            target: `${sendRow.collection}:${sendRow.item}`,
            ref: 'c-1'
          }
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
  return { dep, posted, suppressed }
}

const inbound = () => d('nivaro_mail_inbound').orderBy('id', 'asc')

describe('handleInboundMessage', () => {
  it('does nothing while off, or for another mailbox', async () => {
    const s = await send()
    const { dep } = deps({ active: false })
    expect(
      (
        await handleInboundMessage(
          msg({ headers: [{ name: 'In-Reply-To', value: s.messageId }, INTERNAL] }),
          dep
        )
      ).skipped
    ).toBe('off')
    const on = deps()
    expect(
      (await handleInboundMessage(msg({ mailbox: 'other@example.com' }), on.dep)).skipped
    ).toBe('another mailbox')
    expect(await inbound()).toHaveLength(0)
  })

  it('leaves messages that answer none of OUR sends alone (recorded only with claim_unmatched)', async () => {
    const foreign = msg({ headers: [{ name: 'In-Reply-To', value: id(999_999) }, INTERNAL] })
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

  it('posts a staff reply to a record email as a comment, as the sender', async () => {
    const s = await send()
    const { dep, posted } = deps()
    const r = await handleInboundMessage(
      msg({ headers: [{ name: 'In-Reply-To', value: s.messageId }, INTERNAL], attachments: true }),
      dep
    )
    expect(r).toEqual({ kind: 'reply', action: 'comment' })
    expect(posted).toEqual([
      {
        user: '11111111-1111-4111-8111-111111111111',
        collection: 'invoices',
        item: '42',
        text: 'Approved.\n\n(The email had attachments; they were not added.)'
      }
    ])
    expect((await inbound())[0]).toMatchObject({
      action: 'comment',
      target: 'invoices:42',
      result_ref: 'c-1',
      mail_log_id: s.id,
      preview: null
    })
  })

  it('posts a reply to a chat email into that room', async () => {
    const s = await send({ collection: '__chat__', item: 'dm:a:b' })
    const { dep, posted } = deps()
    const r = await handleInboundMessage(
      msg({ headers: [{ name: 'References', value: s.messageId }, INTERNAL] }),
      dep
    )
    expect(r.action).toBe('chat')
    expect(posted[0]).toMatchObject({ collection: '__chat__', item: 'dm:a:b' })
  })

  it('leaves a reply to an EXTENSION send to the extension (bid replies stay with efp-ops)', async () => {
    const s = await send({ ext: true, template: 'efp-ops:bid-request' })
    const { dep, posted } = deps()
    const r = await handleInboundMessage(
      msg({ headers: [{ name: 'In-Reply-To', value: s.messageId }, INTERNAL] }),
      dep
    )
    expect(r.action).toBe('extension')
    expect(posted).toHaveLength(0)
    expect((await inbound())[0]).toMatchObject({
      action: 'extension',
      target: 'efp-ops:bid-request'
    })
  })

  it('refuses a forged From, a non-recipient, an empty reply and an unknown person — with a preview', async () => {
    const s = await send({ to: `${PAT}, boss@example.com` })
    const cases: Array<[Parameters<typeof msg>[0], RegExp]> = [
      [
        {
          headers: [
            { name: 'In-Reply-To', value: s.messageId },
            { name: 'X-MS-Exchange-Organization-AuthAs', value: 'Anonymous' }
          ]
        },
        /could not be proven/
      ],
      [
        {
          from: 'stranger@example.com',
          headers: [{ name: 'In-Reply-To', value: s.messageId }, INTERNAL]
        },
        /not a recipient/
      ],
      [
        {
          body: '\n\nFrom: App\nSent: x\n',
          headers: [{ name: 'In-Reply-To', value: s.messageId }, INTERNAL]
        },
        /Nothing was left/
      ],
      [
        {
          from: 'boss@example.com',
          headers: [{ name: 'In-Reply-To', value: s.messageId }, INTERNAL]
        },
        /No active person/
      ]
    ]
    const { dep, posted } = deps()
    for (const [m, why] of cases) {
      const r = await handleInboundMessage(msg(m), dep)
      expect(r.action).toBe('refused')
      const row = await d('nivaro_mail_inbound').orderBy('id', 'desc').first()
      expect(row.refusal).toMatch(why)
    }
    expect(posted).toHaveLength(0)
    const first = (await inbound())[0]
    expect(first.preview).toBe('Approved.')
  })

  it('a refusal from the comments service is recorded, nothing posted', async () => {
    const s = await send()
    const { dep } = deps(
      {},
      { post: async () => ({ ok: false, refusal: 'They cannot open this record' }) }
    )
    const r = await handleInboundMessage(
      msg({ headers: [{ name: 'In-Reply-To', value: s.messageId }, INTERNAL] }),
      dep
    )
    expect(r.action).toBe('refused')
    expect((await inbound())[0].refusal).toBe('They cannot open this record')
  })

  it('bounces: send marked, address bad, then suppressed on the second hard bounce; a sign-in clears it', async () => {
    // A real Exchange NDR: our Exchange's internal stamp, multipart/report, the returned
    // headers carry the send's exact Message-ID.
    const ndr = (messageId: string) =>
      msg({
        from: 'microsoftexchange00@example.com',
        subject: 'Undeliverable: SE26INV-1 changed state',
        headers: [
          { name: 'Content-Type', value: 'multipart/report; report-type=delivery-status' },
          { name: 'In-Reply-To', value: messageId },
          ...EXCHANGE_NDR
        ],
        body: "Delivery has failed to these recipients or groups:\n\ngone@example.com\nThe email address you entered couldn't be found.\n\n\nRemote Server returned '550 5.1.10 RESOLVER.ADR.RecipientNotFound'",
        mime: ndrMime({
          returnedMessageId: messageId,
          recipients: [{ address: 'gone@example.com' }]
        })
      })
    const a = await send({ to: 'gone@example.com' })
    const b = await send({ to: 'gone@example.com' })
    const { dep, suppressed } = deps()
    expect((await handleInboundMessage(ndr(a.messageId), dep)).action).toBe('bounce')
    const logA = await d('nivaro_mail_log').where({ id: a.id }).first()
    expect(logA).toMatchObject({ status: 'sent', delivery_status: 'bounced' })
    expect(logA.delivery_detail).toMatch(/gone@example.com 5\.1\.10/)
    expect(
      await d('nivaro_mail_address_status').where({ address: 'gone@example.com' }).first()
    ).toMatchObject({
      status: 'bad',
      hard_count: 1
    })
    expect(suppressed).toEqual([])
    await handleInboundMessage(ndr(b.messageId), dep)
    expect(
      await d('nivaro_mail_address_status').where({ address: 'gone@example.com' }).first()
    ).toMatchObject({
      status: 'suppressed',
      hard_count: 2
    })
    expect(suppressed).toEqual(['gone@example.com'])
    expect(await bounceFlagFor('Gone@Example.com')).toMatchObject({ status: 'suppressed' })
    const prev = await clearBouncedAddress('gone@example.com', 'sign_in', 'u-1')
    expect(prev?.status).toBe('suppressed')
    expect(
      await d('nivaro_mail_address_status').where({ address: 'gone@example.com' }).first()
    ).toMatchObject({
      status: 'ok',
      cleared_how: 'sign_in',
      hard_count: 0
    })
    expect(
      await d('nivaro_mail_suppressions').where({ address: 'gone@example.com' }).first()
    ).toBeUndefined()
    expect(await bounceFlagFor('gone@example.com')).toBeNull()
  })

  it('a delay, then an automatic reply: delayed → auto_reply; never posted', async () => {
    const s = await send()
    const { dep, posted } = deps()
    await handleInboundMessage(
      msg({
        from: 'postmaster@example.com',
        subject: 'Delivery delayed: x',
        headers: [{ name: 'In-Reply-To', value: s.messageId }, INTERNAL, IS_NDR],
        body: "Delivery is delayed to these recipients or groups:\n\npat.person@example.com\nThis message hasn't been delivered yet.",
        mime: ndrMime({
          returnedMessageId: s.messageId,
          recipients: [{ address: PAT, action: 'delayed', status: '4.4.7', diagnostic: 'timeout' }]
        })
      }),
      dep
    )
    expect((await d('nivaro_mail_log').where({ id: s.id }).first()).delivery_status).toBe('delayed')
    const r = await handleInboundMessage(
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
    expect(r.action).toBe('auto_reply')
    expect((await d('nivaro_mail_log').where({ id: s.id }).first()).delivery_status).toBe(
      'auto_reply'
    )
    expect(posted).toHaveLength(0)
    expect(await d('nivaro_mail_address_status')).toHaveLength(0)
  })

  describe('forged delivery reports never touch an address', () => {
    const eop = (pass: string) => ({
      name: 'Authentication-Results',
      value: `mx.microsoft.com 1; spf=pass (sender IP is 192.0.2.7) smtp.mailfrom=${pass}; dkim=none (message not signed) header.d=none;dmarc=pass action=none header.from=${pass};compauth=pass reason=100`
    })
    const ANON: MailboxHeader = { name: 'X-MS-Exchange-Organization-AuthAs', value: 'Anonymous' }
    const untouched = async (sendId: number) => {
      expect(await d('nivaro_mail_address_status')).toHaveLength(0)
      expect(await d('nivaro_mail_suppressions')).toHaveLength(0)
      return d('nivaro_mail_log').where({ id: sendId }).first()
    }

    it('a real report naming an outside address counts only the send’s own recipient', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep } = deps()
      const r = await handleInboundMessage(
        msg({
          from: 'microsoftexchange00@example.com',
          subject: 'Undeliverable: x',
          headers: [{ name: 'In-Reply-To', value: s.messageId }, ...EXCHANGE_NDR],
          mime: ndrMime({
            returnedMessageId: s.messageId,
            recipients: [{ address: 'gone@example.com' }, { address: 'ceo@victim.example' }]
          })
        }),
        dep
      )
      expect(r.action).toBe('bounce')
      expect((await d('nivaro_mail_address_status')).map((x) => x.address)).toEqual([
        'gone@example.com'
      ])
      const forgedOnly = await send({ to: 'gone@example.com' })
      await handleInboundMessage(
        msg({
          from: 'microsoftexchange00@example.com',
          subject: 'Undeliverable: x',
          headers: [{ name: 'In-Reply-To', value: forgedOnly.messageId }, ...EXCHANGE_NDR],
          mime: ndrMime({
            returnedMessageId: forgedOnly.messageId,
            recipients: [{ address: 'ceo@victim.example' }]
          })
        }),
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
        msg({
          from: 'attacker@evil.example',
          subject: 'Undeliverable: SE26INV-1 changed state',
          headers: [{ name: 'In-Reply-To', value: s.messageId }, ANON, eop('evil.example')],
          mime: ndrMime({
            returnedMessageId: s.messageId,
            recipients: [{ address: 'gone@example.com' }]
          })
        }),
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

    it('an outside postmaster whose domain is not a recipient’s is unverified', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep } = deps()
      const r = await handleInboundMessage(
        msg({
          from: 'postmaster@evil.example',
          subject: 'Undeliverable: x',
          headers: [{ name: 'In-Reply-To', value: s.messageId }, ANON, eop('evil.example')],
          mime: ndrMime({
            returnedMessageId: s.messageId,
            recipients: [{ address: 'gone@example.com' }]
          })
        }),
        dep
      )
      expect(r.action).toBe('report_unverified')
      await untouched(s.id)
    })

    it('the recipient domain’s own postmaster, with a trusted pass, counts', async () => {
      const s = await send({ to: 'gone@partner.example' })
      const { dep } = deps()
      const r = await handleInboundMessage(
        msg({
          from: 'postmaster@partner.example',
          subject: 'Undeliverable: x',
          headers: [{ name: 'In-Reply-To', value: s.messageId }, eop('partner.example'), ANON],
          mime: ndrMime({
            returnedMessageId: s.messageId,
            recipients: [{ address: 'gone@partner.example' }],
            reportingMta: 'mx1.partner.example'
          })
        }),
        dep
      )
      expect(r.action).toBe('bounce')
      expect(
        await d('nivaro_mail_address_status').where({ address: 'gone@partner.example' }).first()
      ).toMatchObject({ status: 'bad' })
    })

    it('a report whose returned headers lack the send’s Message-ID is unverified', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep } = deps()
      const r = await handleInboundMessage(
        msg({
          from: 'microsoftexchange00@example.com',
          subject: 'Undeliverable: x',
          headers: [{ name: 'In-Reply-To', value: s.messageId }, ...EXCHANGE_NDR],
          mime: ndrMime({ returnedMessageId: null, recipients: [{ address: 'gone@example.com' }] })
        }),
        dep
      )
      expect(r.action).toBe('report_unverified')
      expect((await inbound())[0].refusal).toMatch(/Message-ID/)
      await untouched(s.id)
    })

    it('a subject-only "Undeliverable:" (no multipart/report) never changes an address', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep } = deps()
      const r = await handleInboundMessage(
        msg({
          from: 'microsoftexchange00@example.com',
          subject: 'Undeliverable: SE26INV-1 changed state',
          headers: [{ name: 'In-Reply-To', value: s.messageId }, ...EXCHANGE_NDR],
          body: 'Delivery has failed to these recipients or groups:\n\ngone@example.com\nuser unknown'
        }),
        dep
      )
      expect(r.action).toBe('report_unverified')
      await untouched(s.id)
    })

    it('where the relays are named, a report from another Reporting-MTA is unverified', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep } = deps()
      vi.stubEnv('INBOUND_MAIL_REPORTING_MTAS', 'outlook.com')
      try {
        const r = await handleInboundMessage(
          msg({
            from: 'microsoftexchange00@example.com',
            subject: 'Undeliverable: x',
            headers: [{ name: 'In-Reply-To', value: s.messageId }, ...EXCHANGE_NDR],
            mime: ndrMime({
              returnedMessageId: s.messageId,
              recipients: [{ address: 'gone@example.com' }],
              reportingMta: 'relay.evil.example'
            })
          }),
          dep
        )
        expect(r.action).toBe('report_unverified')
        await untouched(s.id)
      } finally {
        vi.unstubAllEnvs()
      }
    })

    it('an internal person’s forged report (AuthAs Internal, NDR marks, a human From) is refused', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep, suppressed } = deps()
      const r = await handleInboundMessage(
        msg({
          from: PAT,
          subject: 'Undeliverable: x',
          headers: [{ name: 'In-Reply-To', value: s.messageId }, ...EXCHANGE_NDR, IS_NDR],
          mime: ndrMime({
            returnedMessageId: s.messageId,
            recipients: [{ address: 'gone@example.com' }]
          })
        }),
        dep
      )
      expect(r.action).toBe('report_unverified')
      expect(suppressed).toEqual([])
      await untouched(s.id)
    })

    it('an internal system sender without a Microsoft NDR mark is refused', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep } = deps()
      const r = await handleInboundMessage(
        msg({
          from: 'mailer-daemon@example.com',
          subject: 'Undeliverable: x',
          headers: [{ name: 'In-Reply-To', value: s.messageId }, INTERNAL],
          mime: ndrMime({
            returnedMessageId: s.messageId,
            recipients: [{ address: 'gone@example.com' }]
          })
        }),
        dep
      )
      expect(r.action).toBe('report_unverified')
      await untouched(s.id)
    })

    it('a postmaster report from OUR domain with an SPF/DMARC pass is refused unless it came the Exchange way', async () => {
      const s = await send({ to: 'gone@example.com' })
      const { dep } = deps()
      const r = await handleInboundMessage(
        msg({
          from: 'postmaster@example.com',
          subject: 'Undeliverable: x',
          headers: [{ name: 'In-Reply-To', value: s.messageId }, ANON, eop('example.com')],
          mime: ndrMime({
            returnedMessageId: s.messageId,
            recipients: [{ address: 'gone@example.com' }]
          })
        }),
        dep
      )
      expect(r.action).toBe('report_unverified')
      await untouched(s.id)

      const again = await send({ to: 'gone@example.com' })
      const viaExchange = await handleInboundMessage(
        msg({
          from: 'postmaster@example.com',
          subject: 'Undeliverable: x',
          headers: [{ name: 'In-Reply-To', value: again.messageId }, INTERNAL, IS_NDR],
          mime: ndrMime({
            returnedMessageId: again.messageId,
            recipients: [{ address: 'gone@example.com' }]
          })
        }),
        dep
      )
      expect(viaExchange.action).toBe('bounce')
    })

    it('a postmaster on a recipient’s SUBDOMAIN of our domain never verifies by SPF', async () => {
      const s = await send({ to: 'gone@mail.example.com' })
      const { dep } = deps()
      const r = await handleInboundMessage(
        msg({
          from: 'postmaster@mail.example.com',
          subject: 'Undeliverable: x',
          headers: [{ name: 'In-Reply-To', value: s.messageId }, ANON, eop('mail.example.com')],
          mime: ndrMime({
            returnedMessageId: s.messageId,
            recipients: [{ address: 'gone@mail.example.com' }]
          })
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
        msg({
          from: 'microsoftexchange329e71ec88ae4615bbc36ab6ce41109e@example.com',
          subject: 'Undeliverable: x',
          headers: [{ name: 'In-Reply-To', value: s.messageId }, ...EXCHANGE_NDR, IS_NDR],
          mime: ndrMime({
            returnedMessageId: s.messageId,
            recipients: [{ address: 'gone@example.com', status: '5.1.10' }]
          })
        }),
        dep
      )
      expect(r.action).toBe('bounce')
      expect((await d('nivaro_mail_log').where({ id: s.id }).first()).delivery_status).toBe(
        'bounced'
      )
    })
  })

  it('dry run records what it WOULD do and changes nothing', async () => {
    const s = await send({ to: 'gone@example.com' })
    const r2 = await send()
    const { dep, posted, suppressed } = deps({ mode: 'dry_run' })
    await handleInboundMessage(
      msg({
        from: 'mailer-daemon@example.com',
        subject: 'Undeliverable: x',
        headers: [{ name: 'In-Reply-To', value: s.messageId }, INTERNAL, IS_NDR],
        body: 'Delivery has failed to these recipients or groups:\n\ngone@example.com\nuser unknown',
        mime: ndrMime({
          returnedMessageId: s.messageId,
          recipients: [{ address: 'gone@example.com' }]
        })
      }),
      dep
    )
    await handleInboundMessage(
      msg({ headers: [{ name: 'In-Reply-To', value: r2.messageId }, INTERNAL] }),
      dep
    )
    await handleInboundMessage(
      msg({ headers: [{ name: 'In-Reply-To', value: r2.messageId }] }),
      dep
    )
    expect((await inbound()).map((r) => r.action)).toEqual([
      'would_bounce',
      'would_comment',
      'would_refuse'
    ])
    expect((await d('nivaro_mail_log').where({ id: s.id }).first()).delivery_status).toBeNull()
    expect(await d('nivaro_mail_address_status')).toHaveLength(0)
    expect(posted).toHaveLength(0)
    expect(suppressed).toHaveLength(0)
  })

  it('acts once per message; a failure lets go of the claim so the reader retries', async () => {
    const s = await send()
    const m = msg({ headers: [{ name: 'In-Reply-To', value: s.messageId }, INTERNAL] })
    const boom = deps(
      {},
      {
        post: async () => {
          throw new Error('database went away')
        }
      }
    )
    await expect(handleInboundMessage(m, boom.dep)).rejects.toThrow('database went away')
    expect(await inbound()).toHaveLength(0)
    const ok = deps()
    expect((await handleInboundMessage(m, ok.dep)).action).toBe('comment')
    expect((await handleInboundMessage(m, ok.dep)).skipped).toBe('seen')
    expect(ok.posted).toHaveLength(1)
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

  it('true only for a person’s reply to a CORE send while inbound mail is live and posting', async () => {
    const core = await send()
    const ext = await send({ ext: true })
    const reply = (to: string) => msg({ headers: [{ name: 'In-Reply-To', value: to }, INTERNAL] })
    await configure({ mode: 'live', post_replies: true })
    expect(await coreTakesReply(reply(core.messageId))).toBe(true)
    expect(await coreTakesReply(reply(ext.messageId))).toBe(false)
    expect(await coreTakesReply(reply(id(999_999)))).toBe(false)
    expect(
      await coreTakesReply(
        msg({
          mailbox: 'other@example.com',
          headers: [{ name: 'In-Reply-To', value: core.messageId }]
        })
      )
    ).toBe(false)
    await configure({ mode: 'dry_run' })
    expect(await coreTakesReply(reply(core.messageId))).toBe(false)
    await configure({ mode: 'live', post_replies: false })
    expect(await coreTakesReply(reply(core.messageId))).toBe(false)
    await configure({ enabled: false, mode: 'live', post_replies: true })
    expect(await coreTakesReply(reply(core.messageId))).toBe(false)
  })
})
