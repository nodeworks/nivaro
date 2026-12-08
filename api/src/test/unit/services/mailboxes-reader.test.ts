import type { MailboxMessage } from '@nivaro/extension-kit'
import knex, { type Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { up } from '../../../db/migrations/601_mailbox_connections.js'
import { sqliteAfterCreate, sqliteCompat } from '../../../db/sqlite.js'
import { checkMailboxAccess, completeMailboxConnect } from '../../../services/mailboxes/connect.js'
import {
  _resetMailboxListeners,
  _setMailboxListenersEnabledCheck,
  deliverMailboxMessage,
  registerMailboxListener
} from '../../../services/mailboxes/listeners.js'
import { type ReaderDeps, runMailboxReadPass } from '../../../services/mailboxes/reader.js'
import { judgeMailboxes } from '../../../services/mailboxes/readiness.js'

// Connected mailboxes (migration 601): the reader against a fake Microsoft (token endpoint +
// Graph). Token handling in both auth modes, delta paging, dedupe, read-only, handler isolation.

sqliteCompat()

const GRAPH = 'https://graph.microsoft.com/v1.0'
const TOKEN_URL = 'https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token'
const MB = 'shared@example.com'

type Call = { url: string; method: string; body: string; redirect?: string }

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

function msg(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    subject: `Re: [BID-000011] ${id}`,
    from: { emailAddress: { name: 'Vendor', address: 'vendor@supplier.example' } },
    toRecipients: [{ emailAddress: { name: 'Shared', address: MB } }],
    ccRecipients: [],
    receivedDateTime: '2026-12-02T15:00:00Z',
    internetMessageId: `<${id}@supplier.example>`,
    conversationId: 'conv-1',
    hasAttachments: false,
    body: { contentType: 'text', content: `Body of ${id}` },
    ...extra
  }
}

/** A fake Microsoft: answers by URL; records every call. */
function fakeMicrosoft(routes: Record<string, () => Response>) {
  const calls: Call[] = []
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const method = String(init?.method ?? 'GET').toUpperCase()
    calls.push({
      url,
      method,
      body: init?.body ? String(init.body) : '',
      redirect: init?.redirect
    })
    if (url === TOKEN_URL) {
      const grant = new URLSearchParams(String(init?.body)).get('grant_type')
      const r = routes[`token:${grant}`]
      return r ? r() : json({ error: 'unsupported_grant_type' }, 400)
    }
    const key = Object.keys(routes).find((k) => !k.startsWith('token:') && url.startsWith(k))
    return key ? routes[key]() : json({ error: { code: 'NotFound', message: 'no route' } }, 404)
  }
  return { calls, fetchImpl }
}

const REG = async () => ({ tenant: 'tenant-1', clientId: 'client-1', secret: 'secret-1' })
const seal = (s: string) => `sealed:${s}`
const open = (s: string) => {
  if (!s.startsWith('sealed:')) throw new Error('bad seal')
  return s.slice('sealed:'.length)
}

let db: Knex
beforeAll(async () => {
  db = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  await up(db)
})
afterAll(async () => {
  await db.destroy()
})

beforeEach(async () => {
  await db('nivaro_mailbox_messages').del()
  await db('nivaro_mailbox_connections').del()
  _resetMailboxListeners()
  _setMailboxListenersEnabledCheck(async () => true)
  process.env.MAILBOX_APP_ALLOWLIST = MB
})

async function addConnection(over: Record<string, unknown> = {}) {
  await db('nivaro_mailbox_connections').insert({
    mailbox_address: MB,
    connected_user: 'rob@example.com',
    connected_at: new Date('2026-12-02T12:00:00Z'),
    refresh_token: seal('rt-1'),
    read_from: new Date('2026-12-02T12:00:00Z'),
    enabled: true,
    auth_mode: 'connected',
    ...over
  })
  return (await db('nivaro_mailbox_connections').first()) as Record<string, unknown>
}

function deps(
  fetchImpl: ReaderDeps['fetch'],
  over: Partial<ReaderDeps> = {}
): ReaderDeps & { notes: Array<{ subject: string; message: string }> } {
  const notes: Array<{ subject: string; message: string }> = []
  return {
    k: db,
    fetch: fetchImpl,
    registration: REG,
    seal,
    open,
    notifyAdmins: async (n) => {
      notes.push(n)
    },
    log: () => undefined,
    notes,
    ...over
  }
}

const delta = (value: unknown[], link: { next?: string; delta?: string }) =>
  json({
    value,
    ...(link.next ? { '@odata.nextLink': link.next } : {}),
    ...(link.delta ? { '@odata.deltaLink': link.delta } : {})
  })

const okToken =
  (rt = 'rt-2') =>
  () =>
    json({ access_token: 'at-1', refresh_token: rt, expires_in: 3600 })

describe('token handling', () => {
  it("connected: refresh_token grant; Microsoft's rotated token is sealed and stored", async () => {
    await addConnection()
    const got: MailboxMessage[] = []
    registerMailboxListener('ext', (m) => {
      got.push(m)
    })
    const { calls, fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken('rt-2'),
      [`${GRAPH}/users/`]: () => delta([], { delta: `${GRAPH}/users/x/delta?$deltatoken=d1` })
    })
    const r = await runMailboxReadPass(deps(fetchImpl))
    expect(r.connections[0].ok).toBe(true)
    const tokenCall = calls.find((c) => c.url === TOKEN_URL)
    const body = new URLSearchParams(tokenCall?.body)
    expect(body.get('grant_type')).toBe('refresh_token')
    expect(body.get('refresh_token')).toBe('rt-1')
    expect(body.get('scope')).toContain('Mail.Read.Shared')
    const row = await db('nivaro_mailbox_connections').first()
    expect(row.refresh_token).toBe('sealed:rt-2')
    // The Graph call carries the minted access token.
    expect(calls.some((c) => c.url.startsWith(GRAPH))).toBe(true)
  })

  it('app: client_credentials for the app registration, nothing stored, no refresh token needed', async () => {
    await addConnection({ auth_mode: 'app', refresh_token: null, connected_user: null })
    registerMailboxListener('ext', () => undefined)
    const { calls, fetchImpl } = fakeMicrosoft({
      'token:client_credentials': () => json({ access_token: 'app-at', expires_in: 3600 }),
      [`${GRAPH}/users/`]: () => delta([msg('m1')], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    const r = await runMailboxReadPass(deps(fetchImpl))
    expect(r.connections[0]).toMatchObject({ ok: true, delivered: 1 })
    const body = new URLSearchParams(calls.find((c) => c.url === TOKEN_URL)?.body)
    expect(body.get('grant_type')).toBe('client_credentials')
    expect(body.get('scope')).toBe('https://graph.microsoft.com/.default')
    expect(body.get('client_id')).toBe('client-1')
    const row = await db('nivaro_mailbox_connections').first()
    expect(row.refresh_token).toBeNull()
  })

  it('connected without a stored sign-in fails with a reconnect message (no token call)', async () => {
    await addConnection({ refresh_token: null })
    registerMailboxListener('ext', () => undefined)
    const { calls, fetchImpl } = fakeMicrosoft({})
    const r = await runMailboxReadPass(deps(fetchImpl))
    expect(r.connections[0].ok).toBe(false)
    expect(r.connections[0].error).toMatch(/No stored sign-in/)
    expect(calls).toHaveLength(0)
  })

  it('invalid_grant: last_error stored, admins told ONCE per streak, a good read ends the streak', async () => {
    await addConnection()
    registerMailboxListener('ext', () => undefined)
    const bad = fakeMicrosoft({
      'token:refresh_token': () =>
        json({ error: 'invalid_grant', error_description: 'AADSTS70043: expired' }, 400)
    })
    const d1 = deps(bad.fetchImpl)
    await runMailboxReadPass(d1)
    await runMailboxReadPass(d1)
    expect(d1.notes).toHaveLength(1)
    expect(d1.notes[0].subject).toContain(MB)
    let row = await db('nivaro_mailbox_connections').first()
    expect(row.last_error).toMatch(/invalid_grant.*connect the mailbox again/)
    expect(row.error_notified_at).not.toBeNull()
    const good = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [`${GRAPH}/users/`]: () => delta([], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    await runMailboxReadPass(deps(good.fetchImpl))
    row = await db('nivaro_mailbox_connections').first()
    expect(row.last_error).toBeNull()
    expect(row.error_notified_at).toBeNull()
    expect(row.last_read_at).not.toBeNull()
    // A new failure after a good read is a new streak: told again.
    const d3 = deps(bad.fetchImpl)
    await runMailboxReadPass(d3)
    expect(d3.notes).toHaveLength(1)
  })

  it('app mode 403: the error says the app lacks the Mail.Read application permission', async () => {
    await addConnection({ auth_mode: 'app', refresh_token: null })
    registerMailboxListener('ext', () => undefined)
    const { fetchImpl } = fakeMicrosoft({
      'token:client_credentials': () => json({ access_token: 'app-at' }),
      [`${GRAPH}/users/`]: () =>
        json({ error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } }, 403)
    })
    const r = await runMailboxReadPass(deps(fetchImpl))
    expect(r.connections[0].error).toMatch(/no Mail\.Read application permission/)
    expect(r.connections[0].error).toMatch(/ErrorAccessDenied/)
  })
})

describe('Check access', () => {
  it('app mode: one read-only GET of the inbox; Graph refusal comes back with its code', async () => {
    const { calls, fetchImpl } = fakeMicrosoft({
      'token:client_credentials': () => json({ access_token: 'app-at' }),
      [`${GRAPH}/users/${encodeURIComponent(MB)}/mailFolders/inbox`]: () =>
        json({ error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } }, 403)
    })
    const r = await checkMailboxAccess(
      { k: db, fetch: fetchImpl, registration: REG, seal, open },
      { mailbox: MB, mode: 'app', row: null }
    )
    expect(r).toMatchObject({ ok: false, graph_status: 403, graph_code: 'ErrorAccessDenied' })
    expect(r.detail).toMatch(/no Mail\.Read application permission/)
    const graphCalls = calls.filter((c) => c.url.startsWith('https://graph.microsoft.com'))
    expect(graphCalls).toEqual([
      expect.objectContaining({
        method: 'GET',
        url: `${GRAPH}/users/${encodeURIComponent(MB)}/mailFolders/inbox?$select=id`
      })
    ])
  })

  it('connected mode: uses the stored sign-in and says who reads the mailbox', async () => {
    const row = await addConnection()
    const { fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken('rt-9'),
      [`${GRAPH}/users/`]: () => json({ id: 'inbox' })
    })
    const r = await checkMailboxAccess(
      { k: db, fetch: fetchImpl, registration: REG, seal, open },
      {
        mailbox: MB,
        mode: 'connected',
        row: {
          id: Number(row.id),
          refresh_token: String(row.refresh_token),
          connected_user: 'rob@example.com'
        }
      }
    )
    expect(r.ok).toBe(true)
    expect(r.detail).toContain('rob@example.com')
    expect((await db('nivaro_mailbox_connections').first()).refresh_token).toBe('sealed:rt-9')
  })
})

describe('delta paging and dedupe', () => {
  it('follows nextLink to the deltaLink, stores it, resumes from it next pass', async () => {
    await addConnection()
    const got: string[] = []
    registerMailboxListener('ext', (m) => {
      got.push(m.id)
    })
    const page2 = `${GRAPH}/users/${encodeURIComponent(MB)}/mailFolders/inbox/messages/delta?$skiptoken=p2`
    const deltaLink = `${GRAPH}/users/${encodeURIComponent(MB)}/mailFolders/inbox/messages/delta?$deltatoken=d1`
    const first = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [page2]: () =>
        delta([msg('m2'), { id: 'gone', '@removed': { reason: 'deleted' } }], { delta: deltaLink }),
      [`${GRAPH}/users/`]: () => delta([msg('m1')], { next: page2 })
    })
    const r = await runMailboxReadPass(deps(first.fetchImpl))
    expect(got).toEqual(['m1', 'm2'])
    expect(r.connections[0]).toMatchObject({ ok: true, pages: 2, delivered: 2 })
    const initial = first.calls.find((c) => c.url.includes('/messages/delta?'))?.url ?? ''
    expect(decodeURIComponent(initial)).toContain('receivedDateTime ge 2026-12-02T12:00:00Z')
    expect((await db('nivaro_mailbox_connections').first()).delta_link).toBe(deltaLink)

    // Next pass: starts at the stored delta link; an update of m1 (same id) is not re-delivered,
    // a copy of m2 under another Graph id (same internetMessageId) neither; m3 is new.
    const second = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [deltaLink]: () =>
        delta(
          [msg('m1'), msg('m2-copy', { internetMessageId: '<m2@supplier.example>' }), msg('m3')],
          { delta: `${deltaLink}2` }
        )
    })
    const r2 = await runMailboxReadPass(deps(second.fetchImpl))
    expect(second.calls.filter((c) => c.url.startsWith(GRAPH))[0].url).toBe(deltaLink)
    expect(got).toEqual(['m1', 'm2', 'm3'])
    expect(r2.connections[0]).toMatchObject({ delivered: 1, skipped: 2 })
  })

  it('skips messages received before read_from', async () => {
    await addConnection()
    const got: string[] = []
    registerMailboxListener('ext', (m) => {
      got.push(m.id)
    })
    const { fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [`${GRAPH}/users/`]: () =>
        delta([msg('old', { receivedDateTime: '2026-12-01T00:00:00Z' }), msg('new')], {
          delta: `${GRAPH}/users/x/delta?d=1`
        })
    })
    await runMailboxReadPass(deps(fetchImpl))
    expect(got).toEqual(['new'])
  })

  it('a dropped sync state (410) restarts from the filter once; no repeats', async () => {
    await addConnection({ delta_link: `${GRAPH}/users/x/delta?$deltatoken=stale` })
    const got: string[] = []
    registerMailboxListener('ext', (m) => {
      got.push(m.id)
    })
    const { calls, fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [`${GRAPH}/users/x/delta?$deltatoken=stale`]: () =>
        json({ error: { code: 'SyncStateNotFound', message: 'gone' } }, 410),
      [`${GRAPH}/users/`]: () => delta([msg('m1')], { delta: `${GRAPH}/users/x/delta?d=new` })
    })
    const r = await runMailboxReadPass(deps(fetchImpl))
    expect(r.connections[0].ok).toBe(true)
    expect(got).toEqual(['m1'])
    expect(calls.filter((c) => c.url.includes('$filter')).length).toBe(1)
    expect((await db('nivaro_mailbox_connections').first()).delta_link).toBe(
      `${GRAPH}/users/x/delta?d=new`
    )
  })

  it('never follows (or sends the token to) a link outside graph.microsoft.com', async () => {
    await addConnection()
    registerMailboxListener('ext', () => undefined)
    const { calls, fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [`${GRAPH}/users/`]: () =>
        delta([msg('m1')], { next: 'https://evil.example/v1.0/steal', delta: undefined })
    })
    const r = await runMailboxReadPass(deps(fetchImpl))
    expect(r.connections[0].ok).toBe(true)
    expect(calls.some((c) => c.url.startsWith('https://evil.example'))).toBe(false)
  })

  it('while no extension listens: the sign-in is refreshed, the inbox is not read', async () => {
    await addConnection()
    const { calls, fetchImpl } = fakeMicrosoft({ 'token:refresh_token': okToken() })
    const r = await runMailboxReadPass(deps(fetchImpl))
    expect(r.connections[0]).toMatchObject({ ok: true, waiting: true })
    expect(calls.map((c) => c.url)).toEqual([TOKEN_URL])
  })
})

describe('read-only', () => {
  it('every Graph call is a GET; the only POST is to the token endpoint', async () => {
    await addConnection()
    registerMailboxListener('ext', async (m) => {
      await m.attachments()
      await m.mime()
    })
    const base = `${GRAPH}/users/${encodeURIComponent(MB)}/messages/m1`
    const { calls, fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [`${base}/attachments/a1/$value`]: () => new Response(Buffer.from('PDFDATA')),
      [`${base}/attachments/a3/$value`]: () => new Response(Buffer.alloc(10)),
      [`${base}/attachments?`]: () =>
        json({
          value: [
            {
              '@odata.type': '#microsoft.graph.fileAttachment',
              id: 'a1',
              name: 'quote.pdf',
              contentType: 'application/pdf',
              size: 7,
              isInline: false
            },
            {
              '@odata.type': '#microsoft.graph.fileAttachment',
              id: 'a2',
              name: 'logo.png',
              contentType: 'image/png',
              size: 5,
              isInline: true
            },
            {
              '@odata.type': '#microsoft.graph.fileAttachment',
              id: 'a3',
              name: 'huge.zip',
              contentType: 'application/zip',
              size: 26 * 1024 * 1024,
              isInline: false
            },
            {
              '@odata.type': '#microsoft.graph.itemAttachment',
              id: 'a4',
              name: 'fwd',
              size: 1,
              isInline: false
            }
          ]
        }),
      [`${base}/$value`]: () => new Response('MIME-Version: 1.0\r\n\r\nhi'),
      [`${GRAPH}/users/`]: () =>
        delta([msg('m1', { hasAttachments: true })], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    await runMailboxReadPass(deps(fetchImpl))
    const nonGet = calls.filter((c) => c.method !== 'GET')
    expect(nonGet.map((c) => c.url)).toEqual([TOKEN_URL])
    expect(calls.filter((c) => c.method === 'GET').every((c) => c.url.startsWith(GRAPH))).toBe(true)
    // Inline image, over-cap file and item attachment are never downloaded.
    expect(calls.some((c) => c.url.includes('/a2/'))).toBe(false)
    expect(calls.some((c) => c.url.includes('/a3/'))).toBe(false)
    expect(calls.some((c) => c.url.includes('/a4/'))).toBe(false)
  })

  it('attachments() returns the files with content; mime() the raw message', async () => {
    await addConnection()
    let files: Array<{ name: string; content: Buffer }> = []
    let mime: Buffer | null = null
    registerMailboxListener('ext', async (m) => {
      files = await m.attachments()
      mime = await m.mime()
    })
    const base = `${GRAPH}/users/${encodeURIComponent(MB)}/messages/m1`
    const { fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [`${base}/attachments/a1/$value`]: () => new Response(Buffer.from('PDFDATA')),
      [`${base}/attachments?`]: () =>
        json({
          value: [
            {
              '@odata.type': '#microsoft.graph.fileAttachment',
              id: 'a1',
              name: 'quote.pdf',
              contentType: 'application/pdf',
              size: 7,
              isInline: false
            }
          ]
        }),
      [`${base}/$value`]: () => new Response('MIME-Version: 1.0\r\n\r\nhi'),
      [`${GRAPH}/users/`]: () => delta([msg('m1')], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    await runMailboxReadPass(deps(fetchImpl))
    expect(files.map((f) => [f.name, f.content.toString()])).toEqual([['quote.pdf', 'PDFDATA']])
    expect(String(mime)).toContain('MIME-Version')
  })
})

describe('handler isolation', () => {
  it('a throwing listener never stops another listener or the next message', async () => {
    await addConnection()
    const got: string[] = []
    let broken = 0
    registerMailboxListener('broken', () => {
      broken++
      throw new Error('boom')
    })
    registerMailboxListener('broken', async () => {
      broken++
      return Promise.reject(new Error('async boom'))
    })
    registerMailboxListener('fine', (m) => {
      got.push(m.id)
    })
    const base = `${GRAPH}/users/${encodeURIComponent(MB)}/messages/`
    const { fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [`${base}m1`]: () => json(msg('m1')),
      [`${base}m2`]: () => json(msg('m2')),
      [`${GRAPH}/users/`]: () =>
        delta([msg('m1'), msg('m2')], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    const r = await runMailboxReadPass(deps(fetchImpl))
    expect(got).toEqual(['m1', 'm2'])
    // Not delivered while a listener failed on it: both wait for another attempt.
    expect(r.connections[0]).toMatchObject({
      ok: true,
      delivered: 0,
      retrying: 2,
      listenerFailures: 4
    })
    expect(broken).toBe(4)
    // The retry hands them to the failed listeners only: 'fine' took them already.
    await db('nivaro_mailbox_connections').update({ delta_link: null })
    await runMailboxReadPass(deps(fetchImpl))
    expect(got).toEqual(['m1', 'm2'])
    expect(broken).toBe(8)
  })

  it('a hanging listener is cut off after the time limit; the next one still runs', async () => {
    const got: string[] = []
    registerMailboxListener('slow', () => new Promise(() => undefined))
    registerMailboxListener('fine', (m) => {
      got.push(m.id)
    })
    const out = await deliverMailboxMessage({ id: 'x', mailbox: MB } as MailboxMessage, {
      timeoutMs: 20,
      log: () => undefined
    })
    expect(out).toMatchObject({ listeners: 2, failed: 1 })
    expect(Object.values(out.results ?? {}).sort()).toEqual(['done', 'failed'])
    expect(got).toEqual(['x'])
  })

  it('a disabled extension hears nothing', async () => {
    _setMailboxListenersEnabledCheck(async (ext) => ext !== 'off')
    const got: string[] = []
    registerMailboxListener('off', (m) => {
      got.push(`off:${m.id}`)
    })
    registerMailboxListener('on', (m) => {
      got.push(`on:${m.id}`)
    })
    await deliverMailboxMessage({ id: 'x', mailbox: MB } as MailboxMessage)
    expect(got).toEqual(['on:x'])
  })
})

describe('completing the sign-in', () => {
  const idToken = `x.${Buffer.from(JSON.stringify({ preferred_username: 'rob@example.com' })).toString('base64url')}.y`
  it('exchanges the code with the PKCE verifier, proves a read, stores the sealed token', async () => {
    const { calls, fetchImpl } = fakeMicrosoft({
      'token:authorization_code': () =>
        json({ access_token: 'at', refresh_token: 'rt-new', id_token: idToken }),
      [`${GRAPH}/users/`]: () => json({ id: 'inbox' })
    })
    const done = await completeMailboxConnect(
      { k: db, fetch: fetchImpl, registration: REG, seal },
      { code: 'c1', verifier: 'v1', redirectUri: 'https://a/cb', mailbox: MB, userId: null }
    )
    expect(done.user).toBe('rob@example.com')
    const body = new URLSearchParams(calls[0].body)
    expect(body.get('code_verifier')).toBe('v1')
    expect(body.get('grant_type')).toBe('authorization_code')
    const row = await db('nivaro_mailbox_connections').first()
    expect(row).toMatchObject({
      mailbox_address: MB,
      connected_user: 'rob@example.com',
      refresh_token: 'sealed:rt-new',
      auth_mode: 'connected'
    })
  })

  it('a sign-in that cannot read the mailbox stores nothing and says why', async () => {
    const { fetchImpl } = fakeMicrosoft({
      'token:authorization_code': () =>
        json({ access_token: 'at', refresh_token: 'rt-new', id_token: idToken }),
      [`${GRAPH}/users/`]: () =>
        json({ error: { code: 'ErrorAccessDenied', message: 'Access is denied.' } }, 403)
    })
    await expect(
      completeMailboxConnect(
        { k: db, fetch: fetchImpl, registration: REG, seal },
        { code: 'c1', verifier: 'v1', redirectUri: 'https://a/cb', mailbox: MB, userId: null }
      )
    ).rejects.toThrow(/rob@example.com cannot read .*Mail\.Read\.Shared/)
    expect(await db('nivaro_mailbox_connections').count({ n: '*' })).toEqual([{ n: 0 }])
  })

  it('reconnecting keeps the delta link and read_from, clears the error streak', async () => {
    await addConnection({
      delta_link: `${GRAPH}/users/x/delta?d=keep`,
      last_error: 'expired',
      error_notified_at: new Date(),
      auth_mode: 'app'
    })
    const { fetchImpl } = fakeMicrosoft({
      'token:authorization_code': () =>
        json({ access_token: 'at', refresh_token: 'rt-3', id_token: idToken }),
      [`${GRAPH}/users/`]: () => json({ id: 'inbox' })
    })
    await completeMailboxConnect(
      { k: db, fetch: fetchImpl, registration: REG, seal },
      { code: 'c', verifier: 'v', redirectUri: 'https://a/cb', mailbox: MB, userId: null }
    )
    const row = await db('nivaro_mailbox_connections').first()
    expect(row.delta_link).toBe(`${GRAPH}/users/x/delta?d=keep`)
    expect(row.last_error).toBeNull()
    expect(row.error_notified_at).toBeNull()
    expect(row.auth_mode).toBe('connected')
    expect(row.refresh_token).toBe('sealed:rt-3')
  })
})

describe('readiness mailbox-read', () => {
  const base = {
    id: 1,
    mailbox_address: MB,
    connected_user: null,
    connected_at: '2026-12-02T12:00:00.000Z',
    last_read_at: '2026-12-02T12:00:00.000Z',
    last_error: null,
    last_error_at: null,
    enabled: true,
    auth_mode: 'connected' as const,
    has_sign_in: true,
    failed_messages: 0,
    failed_by: {}
  }
  const now = new Date('2026-12-02T12:10:00Z')
  it('passes with nothing connected or the tables missing', () => {
    expect(judgeMailboxes([], { listeners: 1, now }).status).toBe('pass')
    expect(judgeMailboxes(null, { listeners: 1, now }).status).toBe('pass')
  })
  it('warns on a stored error, and on a stale read only while someone listens', () => {
    expect(judgeMailboxes([{ ...base, last_error: 'expired' }], { listeners: 0, now }).status).toBe(
      'warn'
    )
    const late = new Date('2026-12-02T13:00:00Z')
    expect(judgeMailboxes([base], { listeners: 1, now: late }).status).toBe('warn')
    expect(judgeMailboxes([base], { listeners: 0, now: late }).status).toBe('pass')
    expect(judgeMailboxes([base], { listeners: 1, now }).status).toBe('pass')
  })
})

describe('fix round 1', () => {
  it('app mode reads only mailboxes in MAILBOX_APP_ALLOWLIST (no token asked otherwise)', async () => {
    process.env.MAILBOX_APP_ALLOWLIST = 'someone-else@example.com'
    await addConnection({ auth_mode: 'app', refresh_token: null })
    registerMailboxListener('ext', () => undefined)
    const { calls, fetchImpl } = fakeMicrosoft({
      'token:client_credentials': () => json({ access_token: 'app-at' })
    })
    const r = await runMailboxReadPass(deps(fetchImpl))
    expect(r.connections[0].ok).toBe(false)
    expect(r.connections[0].error).toMatch(/MAILBOX_APP_ALLOWLIST/)
    expect(calls).toHaveLength(0)
    const check = await checkMailboxAccess(
      { k: db, fetch: fetchImpl, registration: REG, seal, open },
      { mailbox: MB, mode: 'app', row: null }
    )
    expect(check.ok).toBe(false)
    expect(calls).toHaveLength(0)
  })

  it('the stored app-permission list feeds the reader when the env is unset; removing stops it', async () => {
    delete process.env.MAILBOX_APP_ALLOWLIST
    await db.schema.createTable('nivaro_settings_overrides', (t) => {
      t.increments('id')
      t.string('instance_key', 100)
      t.text('data')
      t.timestamp('updated_at')
    })
    try {
      const { instanceKey } = await import('../../../services/instance-key.js')
      await db('nivaro_settings_overrides').insert({
        instance_key: instanceKey(),
        data: JSON.stringify({ mailboxes: { app_allowlist: [MB] } })
      })
      await addConnection({ auth_mode: 'app', refresh_token: null, connected_user: null })
      registerMailboxListener('ext', () => undefined)
      const routes = {
        'token:client_credentials': () => json({ access_token: 'app-at', expires_in: 3600 }),
        [`${GRAPH}/users/`]: () => delta([msg('m1')], { delta: `${GRAPH}/users/x/delta?d=1` })
      }
      const first = fakeMicrosoft(routes)
      const r = await runMailboxReadPass(deps(first.fetchImpl))
      expect(r.connections[0]).toMatchObject({ ok: true, delivered: 1 })
      // Off the list: the next read asks Microsoft for nothing and says why.
      await db('nivaro_settings_overrides').update({
        data: JSON.stringify({ mailboxes: { app_allowlist: ['other@example.com'] } })
      })
      const second = fakeMicrosoft(routes)
      const r2 = await runMailboxReadPass(deps(second.fetchImpl))
      expect(r2.connections[0].ok).toBe(false)
      expect(r2.connections[0].error).toMatch(/not on the list of mailboxes/)
      expect(second.calls).toHaveLength(0)
      // An env list wins over the stored one.
      process.env.MAILBOX_APP_ALLOWLIST = MB
      const third = fakeMicrosoft(routes)
      expect((await runMailboxReadPass(deps(third.fetchImpl))).connections[0].ok).toBe(true)
    } finally {
      await db.schema.dropTableIfExists('nivaro_settings_overrides')
    }
  })

  it('every outbound call refuses to follow a redirect', async () => {
    await addConnection()
    registerMailboxListener('ext', () => undefined)
    const { calls, fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [`${GRAPH}/users/`]: () => delta([], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    await runMailboxReadPass(deps(fetchImpl))
    expect(calls.length).toBeGreaterThan(1)
    expect(calls.every((c) => c.redirect === 'error')).toBe(true)
  })

  it('every listener failing: not delivered; retried next pass by Graph id; delivered when one succeeds', async () => {
    await addConnection()
    let fail = true
    const got: string[] = []
    registerMailboxListener('ext', (m) => {
      if (fail) throw new Error('db timeout')
      got.push(m.id)
    })
    const m1url = `${GRAPH}/users/${encodeURIComponent(MB)}/messages/m1`
    const { calls, fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [m1url]: () => json(msg('m1')),
      [`${GRAPH}/users/`]: () => delta([msg('m1')], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    const r1 = await runMailboxReadPass(deps(fetchImpl))
    expect(r1.connections[0]).toMatchObject({ delivered: 0, retrying: 1 })
    let row = await db('nivaro_mailbox_messages').first()
    expect(row.delivered_at).toBeNull()
    expect(Number(row.attempts)).toBe(1)
    fail = false
    const r2 = await runMailboxReadPass(deps(fetchImpl))
    expect(got).toEqual(['m1'])
    expect(r2.connections[0]).toMatchObject({ delivered: 1 })
    expect(calls.some((c) => c.url.startsWith(`${m1url}?`))).toBe(true)
    row = await db('nivaro_mailbox_messages').first()
    expect(row.delivered_at).not.toBeNull()
    expect(row.retry_id).toBeNull()
  })

  it('after 5 failed attempts the message is marked failed, counted, never retried again', async () => {
    await addConnection()
    let tries = 0
    registerMailboxListener('ext', () => {
      tries++
      throw new Error('broken')
    })
    const { fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [`${GRAPH}/users/${encodeURIComponent(MB)}/messages/m1`]: () => json(msg('m1')),
      [`${GRAPH}/users/`]: () => delta([msg('m1')], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    for (let i = 0; i < 7; i++) await runMailboxReadPass(deps(fetchImpl))
    expect(tries).toBe(5)
    const row = await db('nivaro_mailbox_messages').first()
    expect(row.failed_at).not.toBeNull()
    expect(row.delivered_at).toBeNull()
    const { failedCounts } = await import('../../../services/mailboxes/store.js')
    const counts = await failedCounts(db)
    expect([...counts.values()]).toEqual([{ n: 1, by: { ext: 1 } }])
    // The delta query seeing it again does not hand it over either.
    await db('nivaro_mailbox_connections').update({ delta_link: null })
    await runMailboxReadPass(deps(fetchImpl))
    expect(tries).toBe(5)
  })

  for (const [first, second] of [
    ['core', 'efp'],
    ['efp', 'core']
  ] as const) {
    it(`two listeners, ${first} done + ${second} failed: not delivered; the retry calls only ${second}`, async () => {
      await addConnection()
      const calls: string[] = []
      let failing = true
      registerMailboxListener(first, (m) => {
        calls.push(`${first}:${m.id}`)
      })
      registerMailboxListener(second, (m) => {
        calls.push(`${second}:${m.id}`)
        if (failing) throw new Error('x')
      })
      const m1url = `${GRAPH}/users/${encodeURIComponent(MB)}/messages/m1`
      const { fetchImpl } = fakeMicrosoft({
        'token:refresh_token': okToken(),
        [m1url]: () => json(msg('m1')),
        [`${GRAPH}/users/`]: () => delta([msg('m1')], { delta: `${GRAPH}/users/x/delta?d=1` })
      })
      const r1 = await runMailboxReadPass(deps(fetchImpl))
      expect(r1.connections[0]).toMatchObject({ delivered: 0, retrying: 1 })
      let row = await db('nivaro_mailbox_messages').first()
      expect(row.delivered_at).toBeNull()
      expect(JSON.parse(row.listener_state)).toEqual({
        [`${first}#0`]: 'done',
        [`${second}#0`]: 'failed'
      })
      // Still failing: only the failed listener is called again.
      await runMailboxReadPass(deps(fetchImpl))
      failing = false
      const r3 = await runMailboxReadPass(deps(fetchImpl))
      expect(r3.connections[0]).toMatchObject({ delivered: 1 })
      expect(calls).toEqual([`${first}:m1`, `${second}:m1`, `${second}:m1`, `${second}:m1`])
      row = await db('nivaro_mailbox_messages').first()
      expect(row.delivered_at).not.toBeNull()
      expect(JSON.parse(row.listener_state)).toEqual({
        [`${first}#0`]: 'done',
        [`${second}#0`]: 'done'
      })
    })
  }

  it("a listener answering 'skipped' (not its message) is never a failure, and is not asked again", async () => {
    await addConnection()
    const calls: string[] = []
    let failing = true
    registerMailboxListener('notmine', (m) => {
      calls.push(`notmine:${m.id}`)
      return 'skipped'
    })
    registerMailboxListener('mine', (m) => {
      calls.push(`mine:${m.id}`)
      if (failing) throw new Error('x')
    })
    const m1url = `${GRAPH}/users/${encodeURIComponent(MB)}/messages/m1`
    const { fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [m1url]: () => json(msg('m1')),
      [`${GRAPH}/users/`]: () => delta([msg('m1')], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    await runMailboxReadPass(deps(fetchImpl))
    let row = await db('nivaro_mailbox_messages').first()
    expect(JSON.parse(row.listener_state)).toEqual({ 'notmine#0': 'skipped', 'mine#0': 'failed' })
    failing = false
    await runMailboxReadPass(deps(fetchImpl))
    expect(calls).toEqual(['notmine:m1', 'mine:m1', 'mine:m1'])
    row = await db('nivaro_mailbox_messages').first()
    expect(row.delivered_at).not.toBeNull()
  })

  it("every listener answering 'skipped': delivered (nobody owes anything), no retry", async () => {
    await addConnection()
    registerMailboxListener('a', () => 'skipped')
    registerMailboxListener('b', async () => 'skipped' as const)
    const { fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [`${GRAPH}/users/`]: () => delta([msg('m1')], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    const r = await runMailboxReadPass(deps(fetchImpl))
    expect(r.connections[0]).toMatchObject({ delivered: 1, retrying: 0, listenerFailures: 0 })
  })

  it('attachments stop at a total of 50 MB per message', async () => {
    await addConnection()
    let names: string[] = []
    registerMailboxListener('ext', async (m) => {
      names = (await m.attachments()).map((f) => f.name)
    })
    const base = `${GRAPH}/users/${encodeURIComponent(MB)}/messages/m1`
    const big = 20 * 1024 * 1024
    const file = (id: string) => ({
      '@odata.type': '#microsoft.graph.fileAttachment',
      id,
      name: `${id}.pdf`,
      contentType: 'application/pdf',
      size: big,
      isInline: false
    })
    const { fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [`${base}/attachments/`]: () => new Response(Buffer.from('x')),
      [`${base}/attachments?`]: () => json({ value: [file('a1'), file('a2'), file('a3')] }),
      [`${GRAPH}/users/`]: () => delta([msg('m1')], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    await runMailboxReadPass(deps(fetchImpl))
    expect(names).toEqual(['a1.pdf', 'a2.pdf'])
  })

  it('a failing listener is logged with a trimmed message, never the raw error', async () => {
    const logged: unknown[] = []
    registerMailboxListener('ext', () => {
      const e = new Error(`subject leaked ${'x'.repeat(500)}`) as Error & { body?: string }
      e.body = 'secret body'
      throw e
    })
    await deliverMailboxMessage({ id: 'x', mailbox: MB } as MailboxMessage, {
      log: (obj) => logged.push(obj)
    })
    const entry = logged[0] as Record<string, unknown>
    expect(entry.err).toBeUndefined()
    expect(typeof entry.error).toBe('string')
    expect(String(entry.error).length).toBeLessThanOrEqual(200)
    expect(JSON.stringify(entry)).not.toContain('secret body')
  })

  it('readiness warns while messages could not be handed over', () => {
    const c = {
      id: 1,
      mailbox_address: MB,
      connected_user: null,
      connected_at: '2026-12-02T12:00:00.000Z',
      last_read_at: '2026-12-02T12:00:00.000Z',
      last_error: null,
      last_error_at: null,
      enabled: true,
      auth_mode: 'connected' as const,
      has_sign_in: true,
      failed_messages: 2,
      failed_by: {}
    }
    const r = judgeMailboxes([c], { listeners: 1, now: new Date('2026-12-02T12:05:00Z') })
    expect(r.status).toBe('warn')
    expect(r.blockers?.join(' ')).toMatch(/2 messages/)
  })
})

describe('fix round 2', () => {
  const m1url = () => `${GRAPH}/users/${encodeURIComponent(MB)}/messages/m1`

  async function waitingRow(over: Record<string, unknown> = {}) {
    const conn = await addConnection({ delta_link: `${GRAPH}/users/x/delta?d=1` })
    await db('nivaro_mailbox_messages').insert({
      connection_id: conn.id,
      message_key: 'k-m1',
      attempts: 1,
      retry_id: 'm1',
      claimed_at: null,
      ...over
    })
  }

  const attemptsOf = async () =>
    Number((await db('nivaro_mailbox_messages').where({ message_key: 'k-m1' }).first()).attempts)

  it('a non-auth Graph error on a retry counts an attempt and never blocks new mail', async () => {
    await waitingRow()
    const got: string[] = []
    registerMailboxListener('ext', (m) => {
      got.push(m.id)
    })
    const { fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [m1url()]: () => json({ error: { code: 'ErrorInvalidIdMalformed', message: 'bad id' } }, 400),
      [`${GRAPH}/users/x/delta`]: () => delta([msg('m2')], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    const r = await runMailboxReadPass(deps(fetchImpl))
    expect(r.connections[0].ok).toBe(true)
    expect(got).toEqual(['m2'])
    expect(await attemptsOf()).toBe(2)
    for (let i = 0; i < 5; i++) await runMailboxReadPass(deps(fetchImpl))
    const row = await db('nivaro_mailbox_messages').where({ message_key: 'k-m1' }).first()
    expect(row.failed_at).not.toBeNull()
    expect(Number(row.attempts)).toBe(5)
  })

  it('a 401/403 on a retry fails the connection without spending the attempt', async () => {
    await waitingRow()
    registerMailboxListener('ext', () => undefined)
    const { fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [m1url()]: () => json({ error: { code: 'ErrorAccessDenied', message: 'no' } }, 403)
    })
    const r = await runMailboxReadPass(deps(fetchImpl))
    expect(r.connections[0].ok).toBe(false)
    const row = await db('nivaro_mailbox_messages').where({ message_key: 'k-m1' }).first()
    expect(Number(row.attempts)).toBe(1)
    expect(row.claimed_at).toBeNull()
  })

  it('no enabled listener at hand-over: left waiting (no attempt spent), handed over later', async () => {
    await addConnection()
    let enabled = false
    _setMailboxListenersEnabledCheck(async () => enabled)
    const got: string[] = []
    registerMailboxListener('ext', (m) => {
      got.push(m.id)
    })
    const { fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [m1url()]: () => json(msg('m1')),
      [`${GRAPH}/users/`]: () => delta([msg('m1')], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    await runMailboxReadPass(deps(fetchImpl))
    let row = await db('nivaro_mailbox_messages').first()
    expect(row.delivered_at).toBeNull()
    expect(Number(row.attempts)).toBe(0)
    expect(row.retry_id).toBe('m1')
    enabled = true
    await runMailboxReadPass(deps(fetchImpl))
    expect(got).toEqual(['m1'])
    row = await db('nivaro_mailbox_messages').first()
    expect(row.delivered_at).not.toBeNull()
  })

  it('N1: a message owed to a listener that is gone spends its attempts without a Graph read, is given up at the cap, and never takes another message’s retry slot', async () => {
    const conn = await addConnection({ delta_link: `${GRAPH}/users/x/delta?d=1` })
    // 25 messages owed only to an extension that is no longer loaded (oldest first) …
    for (let i = 0; i < 25; i++)
      await db('nivaro_mailbox_messages').insert({
        connection_id: conn.id,
        message_key: `k-gone-${i}`,
        attempts: 1,
        retry_id: `gone-${i}`,
        claimed_at: null,
        listener_state: JSON.stringify({ 'gone#0': 'failed' })
      })
    // … and one owed to a listener that is here.
    await db('nivaro_mailbox_messages').insert({
      connection_id: conn.id,
      message_key: 'k-m1',
      attempts: 1,
      retry_id: 'm1',
      claimed_at: null,
      listener_state: JSON.stringify({ 'ext#0': 'failed' })
    })
    const got: string[] = []
    registerMailboxListener('ext', (m) => {
      got.push(m.id)
    })
    const { calls, fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [m1url()]: () => json(msg('m1')),
      [`${GRAPH}/users/x/delta`]: () => delta([], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    await runMailboxReadPass(deps(fetchImpl))
    expect(got).toEqual(['m1'])
    expect(calls.some((c) => c.url.includes('/messages/gone-'))).toBe(false)
    for (let i = 0; i < 4; i++) await runMailboxReadPass(deps(fetchImpl))
    const gone = await db('nivaro_mailbox_messages').where('message_key', 'like', 'k-gone-%')
    expect(gone.every((r) => r.failed_at != null && r.retry_id == null)).toBe(true)
    expect(gone.every((r) => Number(r.attempts) === 5)).toBe(true)
    expect(calls.some((c) => c.url.includes('/messages/gone-'))).toBe(false)
  })

  it('N1: a message owed to a DISABLED extension is not handed back for ever: given up at the cap', async () => {
    await waitingRow({ listener_state: JSON.stringify({ 'core#0': 'done', 'efp#0': 'failed' }) })
    _setMailboxListenersEnabledCheck(async (ext) => ext !== 'efp')
    let efp = 0
    registerMailboxListener('core', () => undefined)
    registerMailboxListener('efp', () => {
      efp++
    })
    const { fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [m1url()]: () => json(msg('m1')),
      [`${GRAPH}/users/x/delta`]: () => delta([], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    for (let i = 0; i < 6; i++) await runMailboxReadPass(deps(fetchImpl))
    expect(efp).toBe(0)
    const row = await db('nivaro_mailbox_messages').where({ message_key: 'k-m1' }).first()
    expect(row.failed_at).not.toBeNull()
    expect(row.delivered_at).toBeNull()
  })

  it('a retry whose process died mid-hand-over is not retaken past the limit', async () => {
    // The 5th attempt was counted when its claim was taken; the process died after that.
    await waitingRow({ attempts: 5, claimed_at: new Date(Date.now() - 60 * 60_000) })
    let tries = 0
    registerMailboxListener('ext', () => {
      tries++
    })
    const { fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [m1url()]: () => json(msg('m1')),
      [`${GRAPH}/users/x/delta`]: () => delta([], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    await runMailboxReadPass(deps(fetchImpl))
    expect(tries).toBe(0)
    const row = await db('nivaro_mailbox_messages').where({ message_key: 'k-m1' }).first()
    expect(row.failed_at).not.toBeNull()
  })

  it('the attempt is counted when a retry claim is taken (before the hand-over)', async () => {
    await waitingRow()
    let seen = -1
    registerMailboxListener('ext', async () => {
      seen = await attemptsOf()
    })
    const { fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [m1url()]: () => json(msg('m1')),
      [`${GRAPH}/users/x/delta`]: () => delta([], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    await runMailboxReadPass(deps(fetchImpl))
    expect(seen).toBe(2)
  })

  it('a 429/5xx on ONE retry read: attempt given back, that message skipped, new mail still read', async () => {
    await waitingRow()
    const got: string[] = []
    registerMailboxListener('ext', (m) => {
      got.push(m.id)
    })
    const down = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [m1url()]: () =>
        new Response(JSON.stringify({ error: { code: 'TooManyRequests', message: 'slow' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '120' }
        }),
      [`${GRAPH}/users/x/delta`]: () => delta([msg('m2')], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    const r = await runMailboxReadPass(deps(down.fetchImpl))
    expect(r.connections[0].ok).toBe(true)
    expect(got).toEqual(['m2'])
    const row = await db('nivaro_mailbox_messages').where({ message_key: 'k-m1' }).first()
    expect(Number(row.attempts)).toBe(1)
    expect(row.claimed_at).toBeNull()
    expect(row.first_down_at).not.toBeNull()
  })

  it('a 503 or a network error on one retry read spends no attempt and stops nothing', async () => {
    await waitingRow()
    registerMailboxListener('ext', () => undefined)
    const five = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [m1url()]: () => json({ error: { code: 'ServiceUnavailable', message: 'x' } }, 503),
      [`${GRAPH}/users/x/delta`]: () => delta([], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    expect((await runMailboxReadPass(deps(five.fetchImpl))).connections[0].ok).toBe(true)
    expect(await attemptsOf()).toBe(1)
    const throwing = async (url: string, init?: RequestInit) => {
      if (url.startsWith(m1url())) throw new TypeError('fetch failed')
      return five.fetchImpl(url, init)
    }
    expect((await runMailboxReadPass(deps(throwing))).connections[0].ok).toBe(true)
    const row = await db('nivaro_mailbox_messages').where({ message_key: 'k-m1' }).first()
    expect(Number(row.attempts)).toBe(1)
    expect(row.claimed_at).toBeNull()
  })

  it('one message down for over 24 h is marked failed', async () => {
    await waitingRow({ first_down_at: new Date(Date.now() - 25 * 3_600_000) })
    registerMailboxListener('ext', () => undefined)
    const { fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [m1url()]: () => json({ error: { code: 'ServiceUnavailable', message: 'x' } }, 503),
      [`${GRAPH}/users/x/delta`]: () => delta([], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    const r = await runMailboxReadPass(deps(fetchImpl))
    expect(r.connections[0]).toMatchObject({ ok: true, failedMessages: 1 })
    const row = await db('nivaro_mailbox_messages').where({ message_key: 'k-m1' }).first()
    expect(row.failed_at).not.toBeNull()
    expect(row.retry_id).toBeNull()
  })

  it('an unreadable answer for one message spends an attempt (it is not Graph being down)', async () => {
    await waitingRow()
    registerMailboxListener('ext', () => undefined)
    const { fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [m1url()]: () => new Response('<html>not json</html>', { status: 200 }),
      [`${GRAPH}/users/x/delta`]: () => delta([], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    expect((await runMailboxReadPass(deps(fetchImpl))).connections[0].ok).toBe(true)
    expect(await attemptsOf()).toBe(2)
  })

  it('a 5xx on the delta call (connection-wide) stops the run and honours Retry-After', async () => {
    await addConnection()
    registerMailboxListener('ext', () => undefined)
    const down = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [`${GRAPH}/users/`]: () =>
        new Response(JSON.stringify({ error: { code: 'ServiceUnavailable', message: 'x' } }), {
          status: 503,
          headers: { 'content-type': 'application/json', 'retry-after': '120' }
        })
    })
    const r = await runMailboxReadPass(deps(down.fetchImpl))
    expect(r.connections[0].ok).toBe(false)
    const conn = await db('nivaro_mailbox_connections').first()
    expect(new Date(conn.read_after).getTime()).toBeGreaterThan(Date.now() + 100_000)
    // Inside the Retry-After window nothing is asked of Microsoft at all.
    const again = fakeMicrosoft({ 'token:refresh_token': okToken() })
    await runMailboxReadPass(deps(again.fetchImpl))
    expect(again.calls).toHaveLength(0)
  })

  it('a 410 about the message spends an attempt and the run goes on', async () => {
    await waitingRow()
    registerMailboxListener('ext', () => undefined)
    const { fetchImpl } = fakeMicrosoft({
      'token:refresh_token': okToken(),
      [m1url()]: () => json({ error: { code: 'ErrorItemNotFound', message: 'gone' } }, 410),
      [`${GRAPH}/users/x/delta`]: () => delta([], { delta: `${GRAPH}/users/x/delta?d=1` })
    })
    expect((await runMailboxReadPass(deps(fetchImpl))).connections[0].ok).toBe(true)
    expect(await attemptsOf()).toBe(2)
  })
})
