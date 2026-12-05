import { afterEach, describe, expect, it, vi } from 'vitest'

// Partner workspaces: a flow mail op addressed to `{{actor_email}}` or an owner list must never
// mail internal text to a partner account (a partner's allowed move runs the record's flows).
// An address that belongs to a partner account (partnerAccountState not null; 'unknown' too) is
// dropped unless the op's category is 'partner'. Staff addresses and unknown addresses (no
// account) are unchanged.

vi.mock('../../../services/chain-columns.js', () => ({ chainFields: vi.fn(async () => ({})) }))
const sendRawMail = vi.fn(async (_o: Record<string, unknown>) => ({ status: 'sent', log_id: 1 }))
vi.mock('../../../services/mail.js', () => ({
  sendRawMail: (o: Record<string, unknown>) => sendRawMail(o),
  renderMailTemplate: vi.fn(async () => '<p>x</p>'),
  whyContext: vi.fn(async () => ({}))
}))
const notifyUser = vi.fn(async (_app: unknown, _id: string, _o: unknown) => undefined)
vi.mock('../../../services/notification-channels.js', async (orig) => ({
  ...((await orig()) as object),
  notifyUser: (app: unknown, id: string, o: unknown) => notifyUser(app, id, o)
}))
const USERS: Record<string, string> = {
  'owner1@x.com': 'U1',
  'owner2@x.com': 'U2',
  'partner@acme.test': 'UP',
  'unknown@acme.test': 'UQ'
}
const VERDICTS: Record<string, unknown> = { UP: 'active', UQ: 'unknown' }
vi.mock('../../../services/partner-accounts.js', () => ({
  partnerAccountState: vi.fn(async (id: string) => VERDICTS[id] ?? null),
  partnerAccountsActive: vi.fn(async () => true)
}))
vi.mock('../../../services/app-links.js', () => ({
  userIdForEmail: vi.fn(async (e: string) => USERS[String(e).toLowerCase()] ?? null),
  // The strict lookup the partner filter uses: a failed read throws (never "no account").
  userIdForEmailStrict: vi.fn(async (e: string) => {
    if (String(e).toLowerCase() === 'broken@x.com') throw new Error('connection reset')
    return USERS[String(e).toLowerCase()] ?? null
  }),
  recordLink: vi.fn(async () => 'https://portal.test/r')
}))

import { db } from '../../../db/index.js'
import { executeFlow } from '../../../services/flow-executor.js'

function chainFor(table: string, ops: unknown[]) {
  const chain: Record<string, unknown> = {
    select: vi
      .fn()
      .mockResolvedValue(table === 'nivaro_users' ? [{ id: 'UA', email: 'actor@x.com' }] : []),
    insert: vi.fn(() => {
      const r = Promise.resolve([1]) as Promise<unknown> & { returning?: unknown }
      r.returning = vi.fn().mockResolvedValue([{ id: 1 }])
      return r
    }),
    update: vi.fn().mockResolvedValue(1),
    first: vi.fn(async () => null),
    count: vi.fn().mockResolvedValue([{ total: 0 }])
  }
  for (const m of ['where', 'orderBy', 'limit', 'offset', 'whereIn', 'whereNull']) {
    chain[m] = vi.fn(() => chain)
  }
  if (table === 'nivaro_flow_operations') {
    // biome-ignore lint/suspicious/noThenProperty: a knex builder is a thenable
    chain.then = (resolve: (v: unknown[]) => void) => resolve(ops)
  }
  return chain
}
const op = (type: string, options: Record<string, unknown>) => ({
  id: 'op-1',
  flow: 'flow-1',
  name: 'Op',
  key: 'op',
  type,
  position_x: 0,
  position_y: 0,
  options: JSON.stringify(options),
  resolve: null,
  reject: null
})
async function run(ops: unknown[], payload: Record<string, unknown>) {
  vi.mocked(db as unknown as (t: string) => unknown).mockImplementation((t: string) =>
    chainFor(t, ops)
  )
  return executeFlow({
    flowId: 'flow-1',
    flowName: 'Test',
    trigger: 'test',
    payload,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never
  })
}
const payload = {
  collection: 'workflows',
  item: '1',
  owner_emails: 'owner1@x.com,Partner@acme.test,owner2@x.com,unknown@acme.test,typed@shared.test',
  actor_email: 'partner@acme.test',
  friendly_id: 'CR26-1'
}

afterEach(() => {
  sendRawMail.mockClear()
  vi.mocked(db as unknown as (t: string) => unknown).mockReset()
})

describe('flow mail op: partner accounts get partner mail only', () => {
  it('a shared send drops partner addresses (and an unknown verdict), keeps staff and typed ones', async () => {
    await run([op('mail', { to: '{{owner_emails}}', subject: 's', body: 'b' })], payload)
    expect(sendRawMail).toHaveBeenCalledTimes(1)
    expect(sendRawMail.mock.calls[0][0].to).toEqual([
      'owner1@x.com',
      'owner2@x.com',
      'typed@shared.test'
    ])
  })

  it('a split send never renders a mail for the partner', async () => {
    await run(
      [op('mail', { to: '{{owner_emails}}', subject: 's', body: 'b', split: true })],
      payload
    )
    expect(sendRawMail.mock.calls.map((c) => c[0].to)).toEqual([
      'owner1@x.com',
      'owner2@x.com',
      'typed@shared.test'
    ])
  })

  it('mail to {{actor_email}} when the actor is a partner: nothing is sent', async () => {
    const res = await run([op('mail', { to: '{{actor_email}}', subject: 's', body: 'b' })], payload)
    expect(sendRawMail).not.toHaveBeenCalled()
    expect(JSON.stringify(res)).not.toContain('missing recipient')
  })

  it("category 'partner' reaches the partner", async () => {
    await run(
      [op('mail', { to: '{{actor_email}}', subject: 's', body: 'b', category: 'partner' })],
      payload
    )
    expect(sendRawMail.mock.calls.map((c) => c[0].to)).toEqual([['partner@acme.test']])
  })

  it('addresses are parsed the way the mailer parses them: display names, case, quoted commas, groups', async () => {
    const to =
      '"Pat Partner" <Partner@ACME.test>, "Acme, Inc" <partner@acme.test>, Team: partner@ACME.TEST, Owner1@x.com;, <owner2@x.com>'
    await run([op('mail', { to, subject: 's', body: 'b' })], payload)
    expect(sendRawMail).toHaveBeenCalledTimes(1)
    // Always rebuilt from the kept, normalised list.
    expect(sendRawMail.mock.calls[0][0].to).toEqual(['owner1@x.com', 'owner2@x.com'])
    sendRawMail.mockClear()
    await run([op('mail', { to, subject: 's', body: 'b', split: true })], payload)
    expect(sendRawMail.mock.calls.map((c) => c[0].to)).toEqual(['owner1@x.com', 'owner2@x.com'])
  })

  it('an address whose account lookup fails is dropped (fail closed)', async () => {
    await run([op('mail', { to: 'owner1@x.com, Broken@x.com', subject: 's', body: 'b' })], payload)
    expect(sendRawMail.mock.calls[0][0].to).toEqual(['owner1@x.com'])
  })

  it('an input the mailer parser and a plain splitter read differently cannot smuggle a partner through any path', async () => {
    const tricky = [
      // A plain splitter reads two addresses; the mailer parser reads one (the second is a name).
      'owner1@x.com partner@acme.test',
      // The partner address as a display name in front of a staff address.
      '"partner@acme.test" <owner1@x.com>',
      // Run together, a comment, a semicolon-joined pair, a stray bracket.
      'partner@acme.test<owner1@x.com>',
      'owner1@x.com (partner@acme.test)',
      'owner1@x.com;partner@acme.test',
      'partner@acme.test>, owner1@x.com'
    ]
    const leaks = (v: unknown) => JSON.stringify(v).toLowerCase().includes('partner@acme.test')
    for (const to of tricky) {
      for (const split of [false, true]) {
        sendRawMail.mockClear()
        await run([op('mail', { to, subject: 's', body: 'b', split })], payload)
        for (const c of sendRawMail.mock.calls) {
          expect(leaks(c[0].to), `${to} split=${split}`).toBe(false)
          expect(leaks(c[0].rolePicked), `${to} split=${split}`).toBe(false)
          // Handed to the mailer as an array (shared) or one address (split): never re-split text.
          if (!split) expect(Array.isArray(c[0].to)).toBe(true)
        }
      }
    }
  })

  it('the dry-run preview names only what would be sent', async () => {
    vi.mocked(db as unknown as (t: string) => unknown).mockImplementation((t: string) =>
      chainFor(t, [
        op('mail', {
          to: 'owner1@x.com partner@acme.test, "x" <Partner@ACME.test>, owner2@x.com',
          subject: 's',
          body: 'b'
        })
      ])
    )
    const trace: Array<{ preview?: unknown }> = []
    const out = (await executeFlow({
      flowId: 'flow-1',
      flowName: 'Test',
      trigger: 'test',
      payload,
      dryRun: true,
      trace: trace as never,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never
    })) as Record<string, unknown>
    const preview = out.$preview_op as { to: string }
    expect(preview.to).toBe('owner1@x.com, owner2@x.com')
    expect(sendRawMail).not.toHaveBeenCalled()
  })
})
