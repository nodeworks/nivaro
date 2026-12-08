import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  appModeRefusal,
  envAllowlist,
  mailboxAppRegistration,
  resolveAllowlist,
  separateAppRegistration
} from '../../../services/mailboxes/allowlist.js'
import {
  appMailReadPermission,
  appModeReach,
  forgetAppMailRead,
  forgetAppReach,
  mailReadFromRoles,
  TENANT_WIDE_WARNING
} from '../../../services/mailboxes/app-permission.js'
import { withAppReach } from '../../../services/mailboxes/run.js'

// The Connected mailboxes card says whether the app token carries application Mail.Read, read
// from the token's own `roles` claim (what was consented). No network: a fake token endpoint.

const jwt = (payload: Record<string, unknown>) =>
  `x.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.y`
const reg = { tenant: 'tenant-1', clientId: 'client-1', secret: 's'.repeat(32) }
const answering = (body: Record<string, unknown>, status = 200) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status }))

beforeEach(() => {
  forgetAppMailRead()
  forgetAppReach()
})

describe('application Mail.Read detection', () => {
  it('roles decide: Mail.Read or Mail.ReadWrite = granted, scopes alone = missing', () => {
    expect(mailReadFromRoles(['User.Read.All', 'Mail.Read'])).toBe('granted')
    expect(mailReadFromRoles(['Mail.ReadWrite'])).toBe('granted')
    expect(mailReadFromRoles(['User.Read.All'])).toBe('missing')
    expect(mailReadFromRoles(['Mail.ReadBasic.All'])).toBe('missing')
  })

  it('a token with the role answers granted', async () => {
    const fetch = answering({ access_token: jwt({ roles: ['Mail.Read'] }), expires_in: 3600 })
    const r = await appMailReadPermission(reg, { fetch })
    expect(r.state).toBe('granted')
    expect(r.detail).toBeNull()
  })

  it('a token without it answers missing, with what to do', async () => {
    const fetch = answering({ access_token: jwt({ roles: ['User.Read.All'] }) })
    const r = await appMailReadPermission(reg, { fetch })
    expect(r.state).toBe('missing')
    expect(r.detail).toMatch(/APPLICATION permission/)
  })

  it('a refused token call is unknown, never missing', async () => {
    const fetch = answering({ error: 'invalid_client' }, 401)
    const r = await appMailReadPermission(reg, { fetch })
    expect(r.state).toBe('unknown')
    expect(r.detail).toMatch(/invalid_client/)
  })

  it('remembers 10 minutes per registration; fresh asks again', async () => {
    const fetch = answering({ access_token: jwt({ roles: ['Mail.Read'] }) })
    await appMailReadPermission(reg, { fetch, now: 1_000_000 })
    await appMailReadPermission(reg, { fetch, now: 1_000_000 + 9 * 60_000 })
    expect(fetch).toHaveBeenCalledTimes(1)
    await appMailReadPermission(reg, { fetch, now: 1_000_000 + 9 * 60_000, fresh: true })
    expect(fetch).toHaveBeenCalledTimes(2)
    await appMailReadPermission({ ...reg, clientId: 'client-2' }, { fetch, now: 1_000_000 })
    expect(fetch).toHaveBeenCalledTimes(3)
  })
})

// Security review M4 (ruling: app mode stays, but the card and readiness say when the app's
// permission reaches mailboxes outside the list).
describe('app mode reach', () => {
  const LIST = ['portal@example.com']
  /** Token endpoint answers a token; each folder probe answers the status for that mailbox. */
  const graph = (byMailbox: Record<string, number>) => {
    const probed: string[] = []
    const fetch = vi.fn(async (url: string | URL) => {
      const u = String(url)
      if (u.includes('/oauth2/'))
        return new Response(JSON.stringify({ access_token: jwt({ roles: ['Mail.Read'] }) }), {
          status: 200
        })
      const m = /\/users\/([^/]+)\/mailFolders\/inbox\?\$select=id$/.exec(u)
      if (!m) throw new Error(`unexpected call ${u}`)
      const who = decodeURIComponent(m[1])
      probed.push(who)
      const status = byMailbox[who] ?? 404
      return new Response(JSON.stringify(status === 200 ? { id: 'x' } : { error: {} }), { status })
    })
    return { fetch, probed }
  }

  it('a 200 for a mailbox outside the list = tenant_wide, with the exact warning', async () => {
    const { fetch, probed } = graph({ 'someone@example.com': 200 })
    const r = await appModeReach(reg, LIST, ['someone@example.com'], { fetch, env: {} })
    expect(r.state).toBe('tenant_wide')
    expect(r.detail).toBe(
      'This app can read every mailbox in the organisation. Ask your Exchange admins to limit it to the listed mailboxes.'
    )
    expect(probed).toEqual(['someone@example.com'])
  })

  it('a 403 = limited; a listed mailbox is never the probe', async () => {
    const { fetch, probed } = graph({ 'someone@example.com': 403 })
    const r = await appModeReach(reg, LIST, ['portal@example.com', 'someone@example.com'], {
      fetch,
      env: {}
    })
    expect(r.state).toBe('limited')
    expect(probed).toEqual(['someone@example.com'])
  })

  it('404s try the next candidate (≤ 3), then unknown; MAILBOX_APP_PROBE_ADDRESS goes first', async () => {
    const { fetch, probed } = graph({})
    const r = await appModeReach(reg, LIST, ['a@example.com', 'b@example.com', 'c@example.com'], {
      fetch,
      env: { MAILBOX_APP_PROBE_ADDRESS: 'probe@example.com' }
    })
    expect(r.state).toBe('unknown')
    expect(probed).toEqual(['probe@example.com', 'a@example.com', 'b@example.com'])
  })

  it('no candidate at all: unknown, says how to give one, no Graph call', async () => {
    const { fetch } = graph({})
    const r = await appModeReach(reg, LIST, [], { fetch, env: {} })
    expect(r.state).toBe('unknown')
    expect(r.detail).toMatch(/MAILBOX_APP_PROBE_ADDRESS/)
  })

  it('remembered 10 minutes; fresh asks again', async () => {
    const { fetch, probed } = graph({ 'someone@example.com': 403 })
    const o = { fetch, env: {}, now: 5_000_000 }
    await appModeReach(reg, LIST, ['someone@example.com'], o)
    await appModeReach(reg, LIST, ['someone@example.com'], { ...o, now: 5_000_000 + 60_000 })
    expect(probed).toHaveLength(1)
    await appModeReach(reg, LIST, ['someone@example.com'], { ...o, fresh: true })
    expect(probed).toHaveLength(2)
  })

  it('readiness: a pass becomes a warn with the warning; limited / unknown leave it', () => {
    const pass = { status: 'pass' as const }
    const wide = { state: 'tenant_wide' as const, detail: TENANT_WIDE_WARNING, checked_at: '' }
    expect(withAppReach(pass, wide)).toMatchObject({
      status: 'warn',
      blockers: [TENANT_WIDE_WARNING]
    })
    expect(withAppReach(pass, { ...wide, state: 'limited' })).toEqual(pass)
    expect(withAppReach(pass, null)).toEqual(pass)
    const warn = { status: 'warn' as const, detail: 'x', blockers: ['x'] }
    expect(withAppReach(warn, wide).blockers).toEqual(['x', TENANT_WIDE_WARNING])
  })
})

describe('app mode: where it is allowed, and with which registration', () => {
  const state = (env: NodeJS.ProcessEnv, stored: string[] = []) =>
    resolveAllowlist(stored, envAllowlist(env), {
      shared: !!env.HUB_SHARED_DEPLOYMENT,
      cloud: false
    })

  it('refused on a Hub shared deployment, even for a listed mailbox', () => {
    const env = { HUB_SHARED_DEPLOYMENT: 'shared-1', MAILBOX_APP_ALLOWLIST: 'portal@example.com' }
    expect(appModeRefusal('portal@example.com', state(env, ['portal@example.com']))).toMatch(
      /shared deployment/
    )
  })

  it('an empty allowlist refuses; a listed mailbox is allowed; others refused', () => {
    expect(appModeRefusal('portal@example.com', state({}))).toMatch(/no mailbox is listed/)
    const env = { MAILBOX_APP_ALLOWLIST: 'portal@example.com' }
    expect(appModeRefusal('Portal@Example.com', state(env))).toBeNull()
    expect(appModeRefusal('other@example.com', state(env))).toMatch(/not in this server/)
    expect(appModeRefusal('other@example.com', state({}, ['portal@example.com']))).toMatch(
      /not on the list of mailboxes/
    )
  })

  it('a separate registration is used only when BOTH its id and secret are set', async () => {
    const base = async () => reg
    expect(await mailboxAppRegistration(base, {})).toEqual(reg)
    expect(await mailboxAppRegistration(base, { MAILBOX_APP_CLIENT_ID: 'mail-app' })).toEqual(reg)
    const sep = { MAILBOX_APP_CLIENT_ID: 'mail-app', MAILBOX_APP_CLIENT_SECRET: 'z'.repeat(32) }
    expect(await mailboxAppRegistration(base, sep)).toEqual({
      tenant: reg.tenant,
      clientId: 'mail-app',
      secret: 'z'.repeat(32)
    })
    expect(separateAppRegistration(sep)).toBe(true)
    expect(separateAppRegistration({ MAILBOX_APP_CLIENT_ID: 'x' })).toBe(false)
  })
})
