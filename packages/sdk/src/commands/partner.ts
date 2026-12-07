/**
 * Partner workspace client — `nivaro.partner.*`.
 *
 * These calls reach /api/partner/*, the only data surface on a partner host (a host an outside
 * organisation's people sign in on). They return the field view only. A refusal arrives in the
 * fixed partner envelope `{ error: { code, message } }` and is thrown as a `PartnerApiError`
 * carrying the code (`NOT_FOUND`, `NOT_ALLOWED`, `INVALID`, `RATE_LIMITED`, `BUSY`) and status.
 */
import { type Command, cmd } from '../command.js'
import { NivaroError } from '../errors.js'

export type PartnerErrorCode = 'NOT_FOUND' | 'NOT_ALLOWED' | 'INVALID' | 'RATE_LIMITED' | 'BUSY'

/** The body of every partner API refusal. */
export interface PartnerError {
  error: { code: PartnerErrorCode | string; message: string }
}

export class PartnerApiError extends Error {
  readonly code: string
  readonly status: number
  constructor(init: { code: string; status: number; message: string }) {
    super(init.message)
    this.name = 'PartnerApiError'
    this.code = init.code
    this.status = init.status
  }
}

export interface PartnerRecordList<T = Record<string, unknown>> {
  data: T[]
  meta: { total: number; page: number; limit: number }
}

export interface PartnerTransition {
  id: string
  label: string
}

export interface PartnerWorkspaceInfo {
  name: string
  branding: Record<string, unknown>
  collections: {
    collection: string
    readable: string[]
    writable: string[]
    filterable: string[]
    may_create: boolean
    transitions: PartnerTransition[]
  }[]
}

/** How the signed-in person proves a sign-in: an authenticator app ('totp'), emailed codes
 *  ('email'), or neither yet (null, a person still setting up). */
export type PartnerSecondFactor = 'totp' | 'email'

export interface PartnerMe {
  id: string
  email: string
  first_name: string | null
  last_name: string | null
  phone: string | null
  org: { id: string | number; name: string }
  is_org_admin: boolean
  /** Which second factor this person signs in with now. Absent on an API older than the
   *  add-an-authenticator-later release. */
  second_factor?: PartnerSecondFactor | null
}

/** POST /partner/me/authenticator: the pending authenticator's QR and manual key. Nothing is
 *  switched on until `authenticatorConfirm` accepts a code from it. */
export interface PartnerAuthenticatorStart {
  /** A QR code image as a data URL. */
  qr: string
  /** The otpauth:// URI the QR holds. */
  uri: string
  /** The manual entry key. */
  secret: string
}

/** One comment of the caller's organisation thread on a record (GET .../comments). */
export interface PartnerComment {
  id: string
  text: string
  /** The person's name for the organisation's own people, else 'Staff'. */
  author: string
  mine: boolean
  /** True when someone of the caller's own organisation wrote it, false for staff. Absent on an
   *  API older than the vendor-portal cleanup. */
  from_partner?: boolean
  /** The comment this one answers (the id of another comment of the thread), else null. Absent
   *  on an API older than the vendor-portal cleanup. */
  reply_to?: string | null
  created_at: string | null
  [key: string]: unknown
}

/** One notification of the caller (GET /partner/notifications). */
export interface PartnerNotification {
  id: number
  subject: string
  message: string | null
  read: boolean
  created_at: string | null
  /** Where it points, on the partner host; null = nowhere. */
  link: string | null
  /** What raised it: a core kind (share_added, comment_reply, record_moved, invite_approved) or
   *  an extension's own kind; null for a notification made before kinds were stored. Absent on
   *  an older API. */
  kind?: string | null
  [key: string]: unknown
}

/** A person in the caller's organisation (GET /partner/team). */
export interface PartnerTeamMember {
  user_id: string
  email: string
  name: string | null
  status: 'active' | 'pending' | 'disabled' | (string & {})
  is_org_admin: boolean
  [key: string]: unknown
}

/** An open invite of the caller's organisation (organisation admins only). */
export interface PartnerTeamInvite {
  email: string
  status: 'sent' | 'waiting_for_staff'
  expires_at: string
}

/**
 * `team()`'s answer: the members as an array (as before), with the organisation's open invites
 * on `invites` when the caller is an organisation admin (the route answers
 * `{ data, invites }`; anyone else gets `{ data }` and no `invites`).
 */
export type PartnerTeam = PartnerTeamMember[] & { invites?: PartnerTeamInvite[] }

export interface PartnerListQuery {
  filter?: Record<string, unknown>
  sort?: string
  fields?: string[]
  page?: number
  limit?: number
}

export type PartnerRecord = Record<string, unknown>
export type PartnerId = string | number

export interface PartnerEvent {
  kind: 'record_changed' | 'share_added' | 'share_removed' | 'notification' | (string & {})
  collection?: string
  id?: string | number
}

export interface PartnerEventsOptions {
  onError?: (err: unknown) => void
  onOpen?: () => void
  /** First reconnect delay (default 1000 ms); doubles up to `maxBackoffMs` (default 30000). */
  minBackoffMs?: number
  maxBackoffMs?: number
  /** An EventSource implementation to use instead of the global one. */
  eventSource?: new (
    url: string,
    init?: { withCredentials?: boolean }
  ) => PartnerEventSource
}

export interface PartnerEventSource {
  onopen: ((e: unknown) => void) | null
  onmessage: ((e: { data: string }) => void) | null
  onerror: ((e: unknown) => void) | null
  addEventListener(type: string, listener: (e: { data: string }) => void): void
  close(): void
}

export interface PartnerRequester {
  request<T>(command: Command<T>): Promise<T>
  /** The API origin (no `/api`); needed by `upload`, `downloadUrl` and `events`. */
  url?: string
  /**
   * Sends a multipart POST under `/api` through the client's own pipeline (its fetch, credentials,
   * headers, request hooks and recovery). Needed by `upload`.
   */
  sendForm?(path: string, form: FormData): Promise<Response>
}

const KNOWN_EVENT_KINDS = ['record_changed', 'share_added', 'share_removed', 'notification']

const seg = (v: PartnerId) => encodeURIComponent(String(v))
const rec = (collection: string, id?: PartnerId) =>
  `/partner/records/${seg(collection)}${id === undefined ? '' : `/${seg(id)}`}`

type Data<T> = { data: T }

/** Pure command builders (one per route). */
export const partnerCommands = {
  me: () => cmd<PartnerMe>('GET', '/partner/me'),
  updateMe: (patch: { first_name?: string; last_name?: string; phone?: string }) =>
    cmd<PartnerMe>('PATCH', '/partner/me', undefined, patch),
  workspace: () => cmd<PartnerWorkspaceInfo>('GET', '/partner/workspace'),
  list: (collection: string, query: PartnerListQuery = {}) =>
    cmd<PartnerRecordList>('GET', rec(collection), {
      ...(query.filter ? { filter: JSON.stringify(query.filter) } : {}),
      ...(query.sort ? { sort: query.sort } : {}),
      ...(query.fields ? { fields: query.fields.join(',') } : {}),
      ...(query.page != null ? { page: query.page } : {}),
      ...(query.limit != null ? { limit: query.limit } : {})
    }),
  get: (collection: string, id: PartnerId) => cmd<PartnerRecord>('GET', rec(collection, id)),
  create: (collection: string, data: PartnerRecord) =>
    cmd<PartnerRecord>('POST', rec(collection), undefined, data),
  update: (collection: string, id: PartnerId, data: PartnerRecord) =>
    cmd<PartnerRecord>('PATCH', rec(collection, id), undefined, data),
  move: (collection: string, id: PartnerId, transitionId: string, comment?: string) =>
    cmd<{ ok: true; state: string }>('POST', `${rec(collection, id)}/move`, undefined, {
      transition: transitionId,
      ...(comment !== undefined ? { comment } : {})
    }),
  form: (collection: string, id: PartnerId) =>
    cmd<Record<string, unknown>>('GET', `${rec(collection, id)}/form`),
  files: (collection: string, id: PartnerId) =>
    cmd<Record<string, unknown>[]>('GET', `${rec(collection, id)}/files`),
  comments: (collection: string, id: PartnerId) =>
    cmd<PartnerComment[]>('GET', `${rec(collection, id)}/comments`),
  comment: (collection: string, id: PartnerId, text: string) =>
    cmd<Record<string, unknown>>('POST', `${rec(collection, id)}/comments`, undefined, { text }),
  /** The newest 50; `before` = a notification id: the 50 older than it (paging). */
  notifications: (query: { before?: number } = {}) =>
    cmd<PartnerNotification[]>(
      'GET',
      '/partner/notifications',
      query.before != null ? { before: query.before } : undefined
    ),
  markRead: (ids: (string | number)[]) =>
    cmd<unknown>('POST', '/partner/notifications/read', undefined, { ids }),
  team: () =>
    cmd<{ data: PartnerTeamMember[]; invites?: PartnerTeamInvite[] }>('GET', '/partner/team'),
  invite: (email: string) =>
    cmd<{ status: 'sent' | 'waiting_for_staff' }>('POST', '/partner/team/invites', undefined, {
      email
    }),
  updateMember: (userId: PartnerId, patch: { status?: 'disabled'; is_org_admin?: boolean }) =>
    cmd<unknown>('PATCH', `/partner/team/${seg(userId)}`, undefined, patch),
  activity: (query: { since?: string; limit?: number } = {}) =>
    cmd<Record<string, unknown>[]>('GET', '/partner/activity', {
      ...(query.since ? { since: query.since } : {}),
      ...(query.limit != null ? { limit: query.limit } : {})
    }),
  acceptInvite: (input: { code: string; name: string; password: string }) =>
    cmd<unknown>('POST', '/partner/invites/accept', undefined, input),
  authenticatorStart: (password: string) =>
    cmd<PartnerAuthenticatorStart>('POST', '/partner/me/authenticator', undefined, { password }),
  authenticatorConfirm: (token: string) =>
    cmd<{ second_factor: 'totp' }>('POST', '/partner/me/authenticator/confirm', undefined, {
      token
    }),
  endOtherSessions: () =>
    cmd<{ ended: true }>('POST', '/partner/me/sessions/end-others', undefined, {})
}

export interface PartnerClient {
  me(): Promise<PartnerMe>
  updateMe(patch: { first_name?: string; last_name?: string; phone?: string }): Promise<PartnerMe>
  workspace(): Promise<PartnerWorkspaceInfo>
  list<T = PartnerRecord>(
    collection: string,
    query?: PartnerListQuery
  ): Promise<PartnerRecordList<T>>
  get<T = PartnerRecord>(collection: string, id: PartnerId): Promise<T>
  create<T = PartnerRecord>(collection: string, data: PartnerRecord): Promise<T>
  update<T = PartnerRecord>(collection: string, id: PartnerId, data: PartnerRecord): Promise<T>
  move(
    collection: string,
    id: PartnerId,
    transitionId: string,
    comment?: string
  ): Promise<{ ok: true; state: string }>
  form(collection: string, id: PartnerId): Promise<Record<string, unknown>>
  files(collection: string, id: PartnerId): Promise<Record<string, unknown>[]>
  upload(
    collection: string,
    id: PartnerId,
    file: Blob,
    name: string
  ): Promise<Record<string, unknown>>
  downloadUrl(fileId: PartnerId): string
  comments(collection: string, id: PartnerId): Promise<PartnerComment[]>
  comment(collection: string, id: PartnerId, text: string): Promise<Record<string, unknown>>
  /** The newest 50 notifications; pass `before` (a notification id) for the next older 50. */
  notifications(query?: { before?: number }): Promise<PartnerNotification[]>
  markRead(ids: (string | number)[]): Promise<unknown>
  /** The organisation's people; organisation admins also get `invites` (see PartnerTeam). */
  team(): Promise<PartnerTeam>
  invite(email: string): Promise<{ status: 'sent' | 'waiting_for_staff' }>
  updateMember(
    userId: PartnerId,
    patch: { status?: 'disabled'; is_org_admin?: boolean }
  ): Promise<unknown>
  activity(query?: { since?: string; limit?: number }): Promise<Record<string, unknown>[]>
  acceptInvite(input: { code: string; name: string; password: string }): Promise<unknown>
  /** Starts adding an authenticator app (needs the person's password again): answers the QR
   *  code and manual key. Nothing changes until `authenticatorConfirm`. Refused when one is
   *  already on (AUTHENTICATOR_ALREADY_ON) or the password is wrong (REAUTH_FAILED). */
  authenticatorStart(password: string): Promise<PartnerAuthenticatorStart>
  /** Finishes it with a code from the app: emailed sign-in codes are then off, the person's other
   *  sessions end. A wrong code is CODE_INVALID; no start is AUTHENTICATOR_NOT_STARTED.
   *  SESSIONS_NOT_ENDED (409) = the app is ON but other sessions could not all be ended: do not
   *  confirm again, call `endOtherSessions()`. */
  authenticatorConfirm(token: string): Promise<{ second_factor: 'totp' }>
  /** Ends every other session of the signed-in person (this one stays). 5 per 15 minutes. */
  endOtherSessions(): Promise<{ ended: true }>
  /** Live changes over EventSource; reconnects with backoff. Browser (EventSource) only. */
  events(onEvent: (event: PartnerEvent) => void, opts?: PartnerEventsOptions): { close(): void }
}

/** A partner envelope in a thrown NivaroError or a parsed body, as a PartnerApiError. */
function envelopeError(body: unknown, status: number): PartnerApiError | null {
  const e = (body as PartnerError | null | undefined)?.error
  if (e && typeof e === 'object' && typeof e.code === 'string') {
    return new PartnerApiError({
      code: e.code,
      status,
      message: typeof e.message === 'string' ? e.message : e.code
    })
  }
  return null
}

function asPartnerError(err: unknown): unknown {
  if (err instanceof NivaroError) return envelopeError(err.response, err.status) ?? err
  return err
}

/** Builds `nivaro.partner` over a client's `request`. */
export function createPartnerClient(client: PartnerRequester): PartnerClient {
  const origin = () => {
    if (!client.url) throw new Error('nivaro.partner needs the client url for this call.')
    return `${client.url.replace(/\/$/, '')}/api`
  }

  const out: Record<string, unknown> = {}
  for (const [name, build] of Object.entries(partnerCommands)) {
    out[name] = async (...args: unknown[]) => {
      const command = (build as (...a: unknown[]) => Command<unknown>)(...args)
      let res: unknown
      try {
        res = await client.request(command)
      } catch (err) {
        throw asPartnerError(err)
      }
      // team: the members array, with an org admin's open invites on it as `invites`.
      if (name === 'team' && res && typeof res === 'object' && 'data' in res) {
        const body = res as { data: unknown; invites?: unknown }
        const members = (Array.isArray(body.data) ? body.data : []) as PartnerTeam
        if (Array.isArray(body.invites)) members.invites = body.invites as PartnerTeamInvite[]
        return members
      }
      // Lists keep { data, meta }; every other answer that wraps its payload in { data } is unwrapped.
      if (
        name !== 'list' &&
        res &&
        typeof res === 'object' &&
        Object.keys(res).length === 1 &&
        'data' in res
      )
        return (res as Data<unknown>).data
      return res
    }
  }

  out.downloadUrl = (fileId: PartnerId) => `${origin()}/partner/files/${seg(fileId)}`

  out.upload = async (collection: string, id: PartnerId, file: Blob, name: string) => {
    const path = `${rec(collection, id)}/files`
    if (!client.sendForm)
      throw new Error('nivaro.partner.upload needs a client that can send forms.')
    const form = new FormData()
    form.append('file', file, name)
    const res = await client.sendForm(path, form)
    const body = await res.json().catch(() => null)
    if (!res.ok) {
      throw (
        envelopeError(body, res.status) ??
        new NivaroError({
          message: res.statusText || `HTTP ${res.status}`,
          status: res.status,
          method: 'POST',
          path,
          response: body
        })
      )
    }
    return body && typeof body === 'object' && 'data' in body ? (body as Data<unknown>).data : body
  }

  out.events = (onEvent: (e: PartnerEvent) => void, opts: PartnerEventsOptions = {}) => {
    const ES =
      opts.eventSource ??
      (globalThis as { EventSource?: PartnerEventsOptions['eventSource'] }).EventSource
    if (!ES) {
      throw new Error(
        'nivaro.partner.events() needs EventSource, which this environment does not provide. Run it in a browser or pass opts.eventSource.'
      )
    }
    const url = `${origin()}/partner/events`
    const min = opts.minBackoffMs ?? 1000
    const max = opts.maxBackoffMs ?? 30000
    let delay = min
    let closed = false
    let source: PartnerEventSource | null = null
    let timer: ReturnType<typeof setTimeout> | null = null

    const deliver = (raw: string, fallbackKind?: string) => {
      try {
        const parsed = JSON.parse(raw) as PartnerEvent
        if (parsed && typeof parsed === 'object') {
          onEvent(fallbackKind && !parsed.kind ? { ...parsed, kind: fallbackKind } : parsed)
        }
      } catch {
        /* heartbeats and junk are ignored */
      }
    }

    const connect = () => {
      if (closed) return
      const es = new ES(url, { withCredentials: true })
      source = es
      es.onopen = () => {
        delay = min
        opts.onOpen?.()
      }
      es.onmessage = (e) => deliver(e.data)
      for (const kind of KNOWN_EVENT_KINDS) es.addEventListener(kind, (e) => deliver(e.data, kind))
      es.onerror = (e) => {
        es.close()
        if (closed) return
        opts.onError?.(e)
        const wait = delay
        delay = Math.min(delay * 2, max)
        timer = setTimeout(connect, wait)
      }
    }
    connect()

    return {
      close() {
        closed = true
        if (timer) clearTimeout(timer)
        source?.close()
      }
    }
  }

  return out as unknown as PartnerClient
}
