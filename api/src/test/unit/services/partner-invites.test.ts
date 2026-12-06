import { createHash } from 'node:crypto'
import type { Knex } from 'knex'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Partner invites (services/partner/invites.ts): the code is 32 random bytes, kept only as its
// SHA-256, single use, 7 days, mailed in the URL FRAGMENT of a link built from the workspace's
// active partner host origin (never the request). An org admin's invite to an address off the
// organisation's domains (free mail never counts) waits for staff; one to an address that
// already has an account answers the same and sends nothing. Accepting works only on a partner
// host of the invite's workspace, at most 10 attempts per address per 15 minutes (Redis, fail
// closed), and every refusal answers NOT_FOUND.

const holder = vi.hoisted(() => ({ db: null as unknown }))

vi.mock('../../../db/index.js', () => {
  const pick = () => {
    if (!holder.db) throw new Error('no test database')
    return holder.db as Record<string | symbol, unknown> & ((...a: unknown[]) => unknown)
  }
  const db = new Proxy(() => {}, {
    apply: (_t, _this, args: unknown[]) => pick()(...args),
    get: (_t, prop) => {
      const d = pick()
      const v = d[prop]
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(d) : v
    }
  })
  return { db, _backgroundDb: null, _staticDb: null, resolveDb: () => db }
})
vi.mock('../../../services/activity.js', () => ({ logActivity: vi.fn(async () => 1) }))
vi.mock('../../../services/mail.js', () => ({
  sendMail: vi.fn(async () => ({ status: 'sent' }))
}))
vi.mock('../../../auth/session.js', async (orig) => ({
  ...(await orig<typeof import('../../../auth/session.js')>()),
  revokeUserSessions: vi.fn(async () => 0)
}))
vi.mock('../../../routes/partner-auth.js', () => ({
  startPartnerSetupSession: vi.fn(async () => undefined)
}))
// The Hub offboard guard (services/hub/people/block.ts): Hub mode only, so it answers "not
// blocked" here unless a test says otherwise.
const offboard = vi.hoisted(() => ({ blocked: new Set<string>(), asked: [] as unknown[] }))
vi.mock('../../../services/hub/people/block.js', async (orig) => ({
  ...(await orig<typeof import('../../../services/hub/people/block.js')>()),
  emailOffboarded: vi.fn(async (next: { email?: unknown }) => {
    offboard.asked.push(next)
    return offboard.blocked.has(String(next.email ?? ''))
  })
}))

const { sqliteAfterCreate, sqliteCompat } = await import('../../../db/sqlite.js')
const { up } = await import('../../../db/migrations/603_partner_workspaces.js')
const m604 = await import('../../../db/migrations/604_partner_invite_answer.js')
const accounts = await import('../../../services/partner-accounts.js')
const { forgetPartnerConfig } = await import('../../../services/partner/config.js')
const { sendMail } = await import('../../../services/mail.js')
const { startPartnerSetupSession } = await import('../../../routes/partner-auth.js')
const m = await import('../../../services/partner/membership.js')
const inv = await import('../../../services/partner/invites.js')
const fx = await import('./partner-member-fixtures.js')

sqliteCompat()

const mail = vi.mocked(sendMail)
const setup = vi.mocked(startPartnerSetupSession)
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex')
let d: Knex
let redis: ReturnType<typeof fx.fakeRedis>
const app = () => ({ redis }) as never
let ipSeq = 0
/** A request on `host` (a partner host of `workspace`), from its own client address. */
const onHost = (workspace: string | null, host = fx.HOST, ip = `203.0.113.${++ipSeq}`) =>
  ({
    partnerHost: workspace == null ? null : { host, workspace, routes: [] },
    ip,
    headers: {},
    log: { warn: () => {} }
  }) as never
const GOOD = 'correct horse battery'

beforeEach(async () => {
  redis = fx.fakeRedis()
  mail.mockClear()
  mail.mockImplementation(async () => ({ status: 'sent' }) as never)
  setup.mockClear()
  d = await fx.partnerDb(up, sqliteAfterCreate)
  await m604.up(d)
  holder.db = d
  inv.forgetPartnerInviteColumns()
  forgetPartnerConfig()
  m.forgetPartnerMembership()
  accounts.resetPartnerAccountsForTest()
  m.registerCorePartnerAccounts()
})
afterEach(() => {
  vi.restoreAllMocks()
})
afterAll(async () => {
  await fx.closeFixtureDbs()
})

/** The code a sent invite mail carries (from its link). */
function mailedCode(call = mail.mock.calls.length - 1): string {
  const data = mail.mock.calls[call][0].data as { accept_url: string }
  const hit = /#code=([A-Za-z0-9_-]+)$/.exec(data.accept_url)
  if (!hit) throw new Error(`no code in ${data.accept_url}`)
  return hit[1]
}

async function staffInvite(orgId: string, email = 'new@acme.example') {
  return inv.createPartnerInvite(app(), { orgId, email, by: fx.STAFF_ID, asStaff: true })
}

describe('createPartnerInvite', () => {
  it('stores the code only as SHA-256 and mails it in the fragment of the configured origin', async () => {
    const org = await fx.seedOrg(d)
    const out = await staffInvite(org)
    expect(out.needsStaffApproval).toBe(false)
    expect(mail).toHaveBeenCalledTimes(1)
    const sent = mail.mock.calls[0][0]
    const code = mailedCode()
    expect(Buffer.from(code, 'base64url')).toHaveLength(32)
    expect((sent.data as { accept_url: string }).accept_url).toBe(
      `${fx.HOST_ORIGIN}/accept#code=${code}`
    )
    expect(sent.to).toBe('new@acme.example')
    expect(sent.logRedact).toContain(code)
    const row = await d('nivaro_partner_invites').where({ id: out.inviteId }).first()
    expect(row.code_hash).toBe(sha256(code))
    expect(JSON.stringify(row)).not.toContain(code)
    const ttl = new Date(row.expires_at).getTime() - Date.now()
    expect(ttl).toBeGreaterThan(7 * 86400_000 - 60_000)
    expect(ttl).toBeLessThanOrEqual(7 * 86400_000)
  })

  it('an active host without an origin links to https://<hostname>', async () => {
    const org = await fx.seedOrg(d, { workspace: fx.WS_APP_ONLY })
    await staffInvite(org)
    expect((mail.mock.calls[0][0].data as { accept_url: string }).accept_url).toMatch(
      new RegExp(`^https://${fx.HOST_APP_ONLY.replace(/\./g, '\\.')}/accept#code=`)
    )
  })

  it("an org admin's off-domain invite waits for staff and sends nothing; free mail never counts", async () => {
    const org = await fx.seedOrg(d, { domains: ['acme.example', 'gmail.com'] })
    const admin = await fx.seedMember(d, org, { admin: true })
    const by = { orgId: org, by: admin, asStaff: false }
    const off = await inv.createPartnerInvite(app(), { ...by, email: 'pat@elsewhere.example' })
    expect(off.needsStaffApproval).toBe(true)
    const free = await inv.createPartnerInvite(app(), { ...by, email: 'pat@gmail.com' })
    expect(free.needsStaffApproval).toBe(true)
    expect(mail).not.toHaveBeenCalled()
    const on = await inv.createPartnerInvite(app(), { ...by, email: 'kim@ACME.example' })
    expect(on.needsStaffApproval).toBe(false)
    expect(mail).toHaveBeenCalledTimes(1)
  })

  it('an address that already has an account: the same answer, nothing sent, flagged for staff', async () => {
    const org = await fx.seedOrg(d, { domains: ['acme.example', 'internal.example'] })
    const admin = await fx.seedMember(d, org, { admin: true })
    const taken = await inv.createPartnerInvite(app(), {
      orgId: org,
      email: 'Staff@Internal.example',
      by: admin,
      asStaff: false
    })
    const normal = await inv.createPartnerInvite(app(), {
      orgId: org,
      email: 'fresh@internal.example',
      by: admin,
      asStaff: false
    })
    expect(Object.keys(taken)).toEqual(Object.keys(normal))
    expect(taken.needsStaffApproval).toBe(normal.needsStaffApproval)
    expect(mail).toHaveBeenCalledTimes(1)
    expect(mail.mock.calls[0][0].to).toBe('fresh@internal.example')
    const row = await d('nivaro_partner_invites').where({ id: taken.inviteId }).first()
    expect(Boolean(row.needs_staff_approval)).toBe(true)
    await expect(
      inv.approvePartnerInvite(app(), taken.inviteId, fx.STAFF_ID)
    ).rejects.toMatchObject({
      code: 'PARTNER_INVITE_EXISTING_ACCOUNT'
    })
    expect(mail).toHaveBeenCalledTimes(1)
  })

  it("an org admin's invite answers the same whatever the mailer does, and never waits for it", async () => {
    const org = await fx.seedOrg(d, { domains: ['acme.example', 'internal.example'] })
    const admin = await fx.seedMember(d, org, { admin: true })
    const by = { orgId: org, by: admin, asStaff: false }
    const shape = (r: { inviteId: number; needsStaffApproval: boolean }) => ({
      keys: Object.keys(r),
      needs: r.needsStaffApproval
    })
    const ok = await inv.createPartnerInvite(app(), { ...by, email: 'one@acme.example' })
    mail.mockImplementationOnce(async () => {
      throw new Error('smtp down')
    })
    const threw = await inv.createPartnerInvite(app(), { ...by, email: 'two@acme.example' })
    mail.mockImplementationOnce(async () => ({ status: 'failed' }) as never)
    const failed = await inv.createPartnerInvite(app(), { ...by, email: 'three@acme.example' })
    const taken = await inv.createPartnerInvite(app(), { ...by, email: 'staff@internal.example' })
    for (const r of [threw, failed, taken]) expect(shape(r)).toEqual(shape(ok))
    // A mail that never left leaves no live invite (revoked in the background).
    await vi.waitFor(async () => {
      const live = await d('nivaro_partner_invites')
        .whereIn('id', [threw.inviteId, failed.inviteId])
        .whereNull('revoked_at')
      expect(live).toHaveLength(0)
    })
    // An org admin's request is not refused for a missing host either.
    await d('nivaro_partner_hosts').update({ status: 'disabled' })
    forgetPartnerConfig()
    const nohost = await inv.createPartnerInvite(app(), { ...by, email: 'four@acme.example' })
    expect(shape(nohost)).toEqual(shape(ok))
  })

  it('a failing mailer is logged without the address, and the invite is revoked', async () => {
    const org = await fx.seedOrg(d, { domains: ['acme.example'] })
    const admin = await fx.seedMember(d, org, { admin: true })
    const warn = vi.fn()
    const logged = { redis, log: { warn } } as never
    mail.mockImplementationOnce(async () => {
      throw new Error('smtp down for secret@acme.example')
    })
    const out = await inv.createPartnerInvite(logged, {
      orgId: org,
      email: 'secret@acme.example',
      by: admin,
      asStaff: false
    })
    await vi.waitFor(async () => {
      const row = await d('nivaro_partner_invites').where({ id: out.inviteId }).first()
      expect(row.revoked_at).not.toBeNull()
    })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toEqual({ inviteId: out.inviteId, orgId: org })
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret@acme.example')
  })

  it("an org admin's invite answers without waiting for a mailer that never returns", async () => {
    const org = await fx.seedOrg(d, { domains: ['acme.example'] })
    const admin = await fx.seedMember(d, org, { admin: true })
    mail.mockImplementationOnce(() => new Promise(() => {}))
    const out = await Promise.race([
      inv.createPartnerInvite(app(), {
        orgId: org,
        email: 'slow@acme.example',
        by: admin,
        asStaff: false
      }),
      new Promise<string>((res) => setTimeout(() => res('waited'), 1000))
    ])
    expect(out).not.toBe('waited')
    expect(mail).toHaveBeenCalledTimes(1)
  })

  it('a staff invite to an address that already has an account says so (nothing sent)', async () => {
    const org = await fx.seedOrg(d)
    const out = await inv.createPartnerInvite(app(), {
      orgId: org,
      email: 'staff@internal.example',
      by: fx.STAFF_ID,
      asStaff: true
    })
    expect(out).toMatchObject({ needsStaffApproval: false, existingAccount: true })
    expect(mail).not.toHaveBeenCalled()
    const fresh = await staffInvite(org, 'brand-new@acme.example')
    expect('existingAccount' in fresh).toBe(false)
  })

  it('only an admin of that organisation invites; at most 10 a day per inviter (Redis down = BUSY)', async () => {
    const org = await fx.seedOrg(d)
    const admin = await fx.seedMember(d, org, { admin: true })
    const plain = await fx.seedMember(d, org)
    const otherAdmin = await fx.seedMember(d, await fx.seedOrg(d), { admin: true })
    for (const by of [plain, otherAdmin])
      await expect(
        inv.createPartnerInvite(app(), { orgId: org, email: 'x@acme.example', by, asStaff: false })
      ).rejects.toMatchObject({ code: 'NOT_ALLOWED' })
    for (let i = 0; i < 10; i++)
      await inv.createPartnerInvite(app(), {
        orgId: org,
        email: `p${i}@acme.example`,
        by: admin,
        asStaff: false
      })
    await expect(
      inv.createPartnerInvite(app(), {
        orgId: org,
        email: 'p11@acme.example',
        by: admin,
        asStaff: false
      })
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', statusCode: 429 })
    // Staff are not counted.
    await staffInvite(org, 'staff-sent@acme.example')
    redis.down = true
    const admin2 = await fx.seedMember(d, org, { admin: true })
    await expect(
      inv.createPartnerInvite(app(), {
        orgId: org,
        email: 'q@acme.example',
        by: admin2,
        asStaff: false
      })
    ).rejects.toMatchObject({ code: 'BUSY', statusCode: 503 })
  })

  it('no mailer configured: staff hear 503 PARTNER_MAIL_NOT_CONFIGURED (no live invite); an org admin hears the same as always', async () => {
    const org = await fx.seedOrg(d, { domains: ['acme.example'] })
    mail.mockImplementationOnce(async () => ({ status: 'unconfigured', log_id: null }) as never)
    const err = await staffInvite(org).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'PARTNER_MAIL_NOT_CONFIGURED', statusCode: 503 })
    expect(String((err as Error).message)).toMatch(/mail/i)
    expect(await d('nivaro_partner_invites').whereNull('revoked_at')).toHaveLength(0)

    const admin = await fx.seedMember(d, org, { admin: true })
    const by = { orgId: org, by: admin, asStaff: false }
    const ok = await inv.createPartnerInvite(app(), { ...by, email: 'one@acme.example' })
    mail.mockImplementationOnce(async () => ({ status: 'unconfigured', log_id: null }) as never)
    const none = await inv.createPartnerInvite(app(), { ...by, email: 'two@acme.example' })
    expect(Object.keys(none)).toEqual(Object.keys(ok))
    expect(none.needsStaffApproval).toBe(ok.needsStaffApproval)
  })

  it('a mail that could not be sent leaves no live invite', async () => {
    const org = await fx.seedOrg(d)
    mail.mockImplementationOnce(async () => ({ status: 'failed' }) as never)
    await expect(staffInvite(org)).rejects.toMatchObject({ code: 'BUSY' })
    const rows = await d('nivaro_partner_invites').whereNull('revoked_at')
    expect(rows).toHaveLength(0)
  })
})

describe('acceptPartnerInvite', () => {
  async function invited(workspace = fx.WS) {
    const org = await fx.seedOrg(d, { workspace })
    const out = await staffInvite(org)
    return { org, code: mailedCode(), id: out.inviteId }
  }

  it('makes the account (partner role, no account_kind), a pending member, the password and a setup session', async () => {
    const { org, code } = await invited()
    const req = onHost(fx.WS)
    await inv.acceptPartnerInvite(app(), req, { code, name: ' Robin  Q Public ', password: GOOD })
    const user = await d('nivaro_users').where({ email: 'new@acme.example' }).first()
    expect(user).toMatchObject({
      role: fx.PARTNER_ROLE,
      status: 'active',
      first_name: 'Robin',
      last_name: 'Q Public'
    })
    expect(user.account_kind).toBeNull()
    expect(user.password_hash).toBeTruthy()
    expect(user.password_hash).not.toContain(GOOD)
    const member = await d('nivaro_partner_members').where({ user_id: user.id }).first()
    expect(member).toMatchObject({ org_id: org, status: 'pending' })
    expect(Boolean(member.is_org_admin)).toBe(false)
    expect(await accounts.partnerAccountState(user.id, { fresh: true })).toBe('pending')
    expect(setup).toHaveBeenCalledWith(expect.anything(), req, user.id)
  })

  it("an org admin's invite works only while the inviter is still an active admin of that organisation", async () => {
    const org = await fx.seedOrg(d)
    const admin = await fx.seedMember(d, org, { admin: true })
    await inv.createPartnerInvite(app(), {
      orgId: org,
      email: 'kim@acme.example',
      by: admin,
      asStaff: false
    })
    const code = mailedCode()
    const accept = () =>
      inv.acceptPartnerInvite(app(), onHost(fx.WS), { code, name: 'Kim', password: GOOD })
    // Demoted (written straight to the row: the defence holds even if no revoke ran).
    await d('nivaro_partner_members').where({ user_id: admin }).update({ is_org_admin: false })
    await expect(accept()).rejects.toMatchObject({ code: 'NOT_FOUND' })
    // Disabled.
    await d('nivaro_partner_members')
      .where({ user_id: admin })
      .update({ is_org_admin: true, status: 'disabled' })
    await expect(accept()).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(await d('nivaro_users').where({ email: 'kim@acme.example' }).first()).toBeUndefined()
    expect(setup).not.toHaveBeenCalled()
    // An active admin again: the code was never spent.
    await d('nivaro_partner_members').where({ user_id: admin }).update({ status: 'active' })
    await accept()
    expect(await d('nivaro_users').where({ email: 'kim@acme.example' }).first()).toBeTruthy()
  })

  it('a staff-issued invite does not depend on any partner member', async () => {
    const { code } = await invited()
    await inv.acceptPartnerInvite(app(), onHost(fx.WS), { code, name: 'Robin', password: GOOD })
    expect(await d('nivaro_users').where({ email: 'new@acme.example' }).first()).toBeTruthy()
  })

  it('single use: a second accept of the same code is NOT_FOUND', async () => {
    const { code } = await invited()
    await inv.acceptPartnerInvite(app(), onHost(fx.WS), { code, name: 'Robin', password: GOOD })
    await expect(
      inv.acceptPartnerInvite(app(), onHost(fx.WS), { code, name: 'Robin', password: GOOD })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 })
  })

  it('expired, revoked, waiting for staff, unknown: NOT_FOUND', async () => {
    const a = await invited()
    await d('nivaro_partner_invites')
      .where({ id: a.id })
      .update({ expires_at: new Date(Date.now() - 1000) })
    const b = await invited()
    await inv.revokePartnerInvite(b.id, fx.STAFF_ID)
    const c = await invited()
    await d('nivaro_partner_invites').where({ id: c.id }).update({ needs_staff_approval: true })
    for (const code of [a.code, b.code, c.code, 'A'.repeat(43), 'short'])
      await expect(
        inv.acceptPartnerInvite(app(), onHost(fx.WS), { code, name: 'Robin', password: GOOD })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(setup).not.toHaveBeenCalled()
  })

  it("off a partner host, or on another workspace's host: NOT_FOUND", async () => {
    const { code } = await invited()
    for (const req of [onHost(null), onHost(fx.WS_APP_ONLY, fx.HOST_APP_ONLY)])
      await expect(
        inv.acceptPartnerInvite(app(), req, { code, name: 'Robin', password: GOOD })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    // The code was not spent by the refusals.
    await inv.acceptPartnerInvite(app(), onHost(fx.WS), { code, name: 'Robin', password: GOOD })
  })

  it('an address that got an account meanwhile: NOT_FOUND', async () => {
    const { code } = await invited()
    await fx.seedMember(d, await fx.seedOrg(d), { email: 'new@acme.example' })
    await expect(
      inv.acceptPartnerInvite(app(), onHost(fx.WS), { code, name: 'Robin', password: GOOD })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('an address the Hub offboard still blocks: NOT_FOUND, no account, the code not spent', async () => {
    const { code } = await invited()
    offboard.asked.length = 0
    offboard.blocked.add('new@acme.example')
    try {
      await expect(
        inv.acceptPartnerInvite(app(), onHost(fx.WS), { code, name: 'Robin', password: GOOD })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
      expect(offboard.asked).toEqual([{ email: 'new@acme.example' }])
      expect(await d('nivaro_users').where({ email: 'new@acme.example' }).first()).toBeUndefined()
      expect(setup).not.toHaveBeenCalled()
    } finally {
      offboard.blocked.clear()
    }
    // Block lifted: the same code still works.
    await inv.acceptPartnerInvite(app(), onHost(fx.WS), { code, name: 'Robin', password: GOOD })
    expect(await d('nivaro_users').where({ email: 'new@acme.example' }).first()).toBeTruthy()
  })

  it('a password under 12 characters or no name: INVALID, the code not spent', async () => {
    const { code } = await invited()
    await expect(
      inv.acceptPartnerInvite(app(), onHost(fx.WS), {
        code,
        name: 'Robin',
        password: 'short-pass1'
      })
    ).rejects.toMatchObject({ code: 'INVALID', statusCode: 400 })
    await expect(
      inv.acceptPartnerInvite(app(), onHost(fx.WS), { code, name: '  ', password: GOOD })
    ).rejects.toMatchObject({ code: 'INVALID' })
    await inv.acceptPartnerInvite(app(), onHost(fx.WS), { code, name: 'Robin', password: GOOD })
  })

  it('the 11th attempt from one address in 15 minutes: RATE_LIMITED, even with a good code', async () => {
    const { code } = await invited()
    const ip = '198.51.100.7'
    for (let i = 0; i < 10; i++)
      await expect(
        inv.acceptPartnerInvite(app(), onHost(fx.WS, fx.HOST, ip), {
          code: `wrong${'x'.repeat(40)}${i}`,
          name: 'Robin',
          password: GOOD
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      inv.acceptPartnerInvite(app(), onHost(fx.WS, fx.HOST, ip), {
        code,
        name: 'Robin',
        password: GOOD
      })
    ).rejects.toMatchObject({ code: 'RATE_LIMITED', statusCode: 429 })
    // The key never holds the address in clear, nor a bare hash of it (an HMAC instead).
    for (const k of redis.store.keys()) {
      expect(k).not.toContain(ip)
      expect(k).not.toContain(sha256(ip))
    }
    // Another address still gets through.
    await inv.acceptPartnerInvite(app(), onHost(fx.WS), { code, name: 'Robin', password: GOOD })
  })

  it('Redis down: BUSY (fail closed)', async () => {
    const { code } = await invited()
    redis.down = true
    await expect(
      inv.acceptPartnerInvite(app(), onHost(fx.WS), { code, name: 'Robin', password: GOOD })
    ).rejects.toMatchObject({ code: 'BUSY', statusCode: 503 })
  })
})

describe('approve and revoke', () => {
  it('approving an off-domain invite sends a fresh code good for 7 days', async () => {
    const org = await fx.seedOrg(d)
    const admin = await fx.seedMember(d, org, { admin: true })
    const out = await inv.createPartnerInvite(app(), {
      orgId: org,
      email: 'guest@elsewhere.example',
      by: admin,
      asStaff: false
    })
    const before = await d('nivaro_partner_invites').where({ id: out.inviteId }).first()
    await d('nivaro_partner_invites')
      .where({ id: out.inviteId })
      .update({ expires_at: new Date(Date.now() + 3600_000) })
    await inv.approvePartnerInvite(app(), out.inviteId, fx.STAFF_ID)
    expect(mail).toHaveBeenCalledTimes(1)
    const code = mailedCode()
    const row = await d('nivaro_partner_invites').where({ id: out.inviteId }).first()
    expect(row.code_hash).toBe(sha256(code))
    expect(row.code_hash).not.toBe(before.code_hash)
    expect(Boolean(row.needs_staff_approval)).toBe(false)
    expect(row.approved_by).toBe(fx.STAFF_ID)
    expect(new Date(row.expires_at).getTime() - Date.now()).toBeGreaterThan(7 * 86400_000 - 60_000)
    await inv.acceptPartnerInvite(app(), onHost(fx.WS), { code, name: 'Guest', password: GOOD })
    await expect(inv.approvePartnerInvite(app(), out.inviteId, fx.STAFF_ID)).rejects.toMatchObject({
      code: 'PARTNER_INVITE_NOT_WAITING'
    })
  })

  it('approving with no mailer configured: 503 PARTNER_MAIL_NOT_CONFIGURED, still waiting', async () => {
    const org = await fx.seedOrg(d)
    const admin = await fx.seedMember(d, org, { admin: true })
    const out = await inv.createPartnerInvite(app(), {
      orgId: org,
      email: 'guest@elsewhere.example',
      by: admin,
      asStaff: false
    })
    mail.mockImplementationOnce(async () => ({ status: 'unconfigured', log_id: null }) as never)
    await expect(inv.approvePartnerInvite(app(), out.inviteId, fx.STAFF_ID)).rejects.toMatchObject({
      code: 'PARTNER_MAIL_NOT_CONFIGURED',
      statusCode: 503
    })
    const row = await d('nivaro_partner_invites').where({ id: out.inviteId }).first()
    expect(Boolean(row.needs_staff_approval)).toBe(true)
    expect(row.approved_by).toBeNull()
  })

  it('a used invite cannot be revoked', async () => {
    const org = await fx.seedOrg(d)
    const out = await staffInvite(org)
    await inv.acceptPartnerInvite(app(), onHost(fx.WS), {
      code: mailedCode(),
      name: 'Robin',
      password: GOOD
    })
    await expect(inv.revokePartnerInvite(out.inviteId, fx.STAFF_ID)).rejects.toMatchObject({
      code: 'PARTNER_INVITE_USED'
    })
  })
})

describe('the invite mail', () => {
  it('a staff invite: names the inviter at the instance, the workspace and the organisation; one link, 7 days, a plain-text part', async () => {
    await d.schema.createTable('nivaro_settings', (t) => {
      t.integer('id').primary()
      t.string('project_name', 200).nullable()
    })
    await d('nivaro_settings').insert({ id: 1, project_name: 'Example Co' })
    await d('nivaro_users').where({ id: fx.STAFF_ID }).update({ last_name: 'Stone' })
    const org = await fx.seedOrg(d)
    const orgName = (await d('nivaro_partner_orgs').where({ id: org }).first()).name as string
    await staffInvite(org)
    const sent = mail.mock.calls[0][0]
    const code = mailedCode()
    const url = `${fx.HOST_ORIGIN}/accept#code=${code}`
    expect(sent.subject).toBe(`${orgName}: you're invited to Suppliers`)
    const data = sent.data as Record<string, unknown>
    expect(data.intro).toBe(`Sam Stone at Example Co invited you to the Suppliers for ${orgName}.`)
    expect(data.days).toBe(7)
    expect(sent.workspace_id).toBe(fx.WS)
    expect(sent.text).toContain(data.intro as string)
    expect(sent.text).toContain(url)
    expect(sent.text).toContain('expires in 7 days')
    // The secret stays masked in the mail log; the subject never carries it.
    expect(sent.logRedact).toEqual([code, url])
    expect(sent.subject).not.toContain(code)
  })

  it("an org admin's invite names the admin at their organisation", async () => {
    const org = await fx.seedOrg(d)
    const orgName = (await d('nivaro_partner_orgs').where({ id: org }).first()).name as string
    const admin = await fx.seedMember(d, org, { admin: true })
    await inv.createPartnerInvite(app(), {
      orgId: org,
      email: 'kim@acme.example',
      by: admin,
      asStaff: false
    })
    await vi.waitFor(() => expect(mail).toHaveBeenCalledTimes(1))
    expect((mail.mock.calls[0][0].data as { intro: string }).intro).toBe(
      `Pat at ${orgName} invited you to the Suppliers for ${orgName}.`
    )
  })

  it('the wording falls back when names are missing and never breaks a header line', () => {
    const base = { url: 'https://h.example/accept#code=x', host: 'h.example', days: 7 }
    const bare = inv.partnerInviteMailText({
      ...base,
      orgName: '',
      workspaceName: '',
      inviterName: null,
      inviterAt: ''
    })
    expect(bare.subject).toBe("You're invited to a partner workspace")
    expect(bare.intro).toBe('Your contact invited you to a partner workspace.')
    const named = inv.partnerInviteMailText({
      ...base,
      orgName: 'Acme\r\nBcc: x@evil.example',
      workspaceName: 'The Quote Desk',
      inviterName: '',
      inviterAt: 'Example Co'
    })
    expect(named.subject).toBe("Acme Bcc: x@evil.example: you're invited to The Quote Desk")
    expect(named.subject).not.toMatch(/[\r\n]/)
    expect(named.intro).toBe(
      'Your contact at Example Co invited you to The Quote Desk for Acme Bcc: x@evil.example.'
    )
  })
})

describe('listOpenTeamInvites', () => {
  it('only email, answered status and first expiry; newest per address; another org never', async () => {
    const org = await fx.seedOrg(d, { domains: ['acme.example'] })
    const other = await fx.seedOrg(d, { domains: ['acme.example'] })
    const admin = await fx.seedMember(d, org, { admin: true })
    const by = { orgId: org, by: admin, asStaff: false }
    await inv.createPartnerInvite(app(), { ...by, email: 'twice@acme.example' })
    await inv.createPartnerInvite(app(), { ...by, email: 'twice@acme.example' })
    await inv.createPartnerInvite(app(), { ...by, email: 'off@elsewhere.example' })
    const old = await staffInvite(org, 'old@acme.example')
    await staffInvite(other, 'theirs@acme.example')
    await d('nivaro_partner_invites')
      .where({ id: old.inviteId })
      .update({ created_at: new Date(Date.now() - 8 * 86400_000) })
    const list = await inv.listOpenTeamInvites(org)
    expect(list.map((i) => [i.email, i.status])).toEqual([
      ['off@elsewhere.example', 'waiting_for_staff'],
      ['twice@acme.example', 'sent']
    ])
    for (const i of list) {
      expect(Object.keys(i).sort()).toEqual(['email', 'expires_at', 'status'])
      expect(new Date(i.expires_at).getTime()).toBeGreaterThan(Date.now() + 6 * 86400_000)
    }
    // Rows from before migration 604 carry no answer and are never listed.
    await d('nivaro_partner_invites').update({ answered_status: null })
    expect(await inv.listOpenTeamInvites(org)).toEqual([])
    expect(await inv.listOpenTeamInvites('not-a-uuid')).toEqual([])
  })

  it('a database behind migration 604 still invites and lists nothing', async () => {
    await m604.down(d)
    inv.forgetPartnerInviteColumns()
    const org = await fx.seedOrg(d)
    await staffInvite(org)
    expect(mail).toHaveBeenCalledTimes(1)
    expect(await inv.listOpenTeamInvites(org)).toEqual([])
  })

  /** One real invite and one placeholder (the address already has an account), as the org admin
   *  sees them: everything but the address. */
  async function pair(domainOn: boolean) {
    const org = await fx.seedOrg(d, { domains: ['acme.example', 'internal.example'] })
    const admin = await fx.seedMember(d, org, { admin: true })
    const taken = domainOn ? 'staff@internal.example' : 'has@elsewhere.example'
    const fresh = domainOn ? 'fresh@internal.example' : 'new@elsewhere.example'
    if (!domainOn) await d('nivaro_users').insert({ id: fx.uid(), email: taken, status: 'active' })
    const by = { orgId: org, by: admin, asStaff: false }
    const real = await inv.createPartnerInvite(app(), { ...by, email: fresh })
    const placeholder = await inv.createPartnerInvite(app(), { ...by, email: taken })
    const seen = async () => {
      const list = await inv.listOpenTeamInvites(org)
      const row = (e: string) => list.find((i) => i.email === e)
      const [r, ph] = [row(fresh), row(taken)]
      // Both made in the same second: their first expiries match (never the approval's new one).
      if (r && ph)
        expect(
          Math.abs(new Date(r.expires_at).getTime() - new Date(ph.expires_at).getTime())
        ).toBeLessThan(5_000)
      const view = (i: typeof r) => i && { keys: Object.keys(i).sort(), status: i.status }
      return { real: view(r), placeholder: view(ph) }
    }
    return { org, real, placeholder, seen }
  }

  it('real vs placeholder: identical when made, after a failed mail, a staff approval and a staff revoke', async () => {
    for (const domainOn of [true, false]) {
      mail.mockClear()
      mail.mockImplementation(async () => ({ status: 'failed' }) as never)
      const p = await pair(domainOn)
      const want = { status: domainOn ? 'sent' : 'waiting_for_staff' }
      const same = async () => {
        const v = await p.seen()
        expect(v.real).toMatchObject(want)
        expect(v.real).toEqual(v.placeholder)
      }
      await same()
      // A failed mail revokes the real invite in the background: it still reads the same.
      if (domainOn)
        await vi.waitFor(async () => {
          const row = await d('nivaro_partner_invites').where({ id: p.real.inviteId }).first()
          expect(row.revoked_at).not.toBeNull()
        })
      await same()
      mail.mockImplementation(async () => ({ status: 'sent' }) as never)
      // Staff approve the real one (off-domain waits for them): a new code and expiry, same view.
      if (!domainOn) {
        await inv.approvePartnerInvite(app(), p.real.inviteId, fx.STAFF_ID)
        await expect(
          inv.approvePartnerInvite(app(), p.placeholder.inviteId, fx.STAFF_ID)
        ).rejects.toMatchObject({ code: 'PARTNER_INVITE_EXISTING_ACCOUNT' })
        await same()
      }
      // Staff revoke the real one: still the same.
      await d('nivaro_partner_invites').where({ id: p.real.inviteId }).update({ revoked_at: null })
      await inv.revokePartnerInvite(p.real.inviteId, fx.STAFF_ID)
      await same()
      // At the first expiry both leave together.
      await d('nivaro_partner_invites')
        .whereIn('id', [p.real.inviteId, p.placeholder.inviteId])
        .update({ created_at: new Date(Date.now() - 7 * 86400_000 - 1000) })
      expect(await p.seen()).toEqual({ real: undefined, placeholder: undefined })
    }
  })

  it('accepted: the real invite leaves as its person joins; a placeholder reads as pending until expiry', async () => {
    const p = await pair(true)
    const before = await p.seen()
    await inv.acceptPartnerInvite(app(), onHost(fx.WS), {
      code: mailedCode(),
      name: 'Fresh Person',
      password: GOOD
    })
    const after = await p.seen()
    expect(after.real).toBeUndefined()
    expect(after.placeholder).toEqual(before.placeholder)
    expect(after.placeholder).toEqual(before.real)
  })

  it('staff invites read as sent, whether or not the address has an account', async () => {
    const org = await fx.seedOrg(d)
    await staffInvite(org, 'staff@internal.example')
    await staffInvite(org, 'brand-new@acme.example')
    const status = Object.fromEntries(
      (await inv.listOpenTeamInvites(org)).map((i) => [i.email, i.status])
    )
    expect(status).toEqual({ 'staff@internal.example': 'sent', 'brand-new@acme.example': 'sent' })
  })
})
