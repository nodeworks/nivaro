import { db } from '../../db/index.js'
import { accessStamp, bumpAccessStamp } from '../access-stamp.js'
import { appBox, appMap } from '../app-state.js'
import { selectInChunks, whereInList } from '../db-batch.js'
import { currentTenantKey } from '../tenant-rooms.js'

/**
 * Who a partner organisation may reach (partner chat, migration 606): the staff its people may
 * see online and chat with, and who may chat with them.
 *
 *   reachableStaff(org) = what the extension hooks answer for the organisation
 *                       ∪ admins switched "Visible to <partners>" (nivaro_partner_staff_visibility)
 *                       ∪ the organisation's team-room staff (nivaro_partner_team_staff)
 *                       − partner accounts, machine / placeholder accounts, people not active
 *
 * An organisation that is not active reaches nobody. A hook that throws or takes longer than
 * PARTNER_REACH_HOOK_TIMEOUT_MS adds nobody (logged); the rest still count. The answer is
 * cached per app, organisation and access stamp for PARTNER_REACH_TTL_MS (a role, policy or
 * config change moves the stamp; a visibility or team-staff change here forgets it). A database
 * read that fails THROWS (never cached): callers that judge access read that as "no".
 * Concurrent asks for one key share ONE read; a hook run core stopped waiting for (timeout) is
 * aborted through its signal and stays the only run for that organisation until it settles (or
 * PARTNER_REACH_TTL_MS passes). Whatever an aborted run answers later counts, but the answer is
 * INCOMPLETE: a hook may stop work on abort and answer a partial set, and an incomplete answer
 * never removes anyone (the sync acts on complete answers only).
 */

/** `opts.signal` aborts once core stops waiting (the timeout): a hook should stop starting new work. */
export type PartnerReachFn = (
  orgItem: string,
  workspace: string,
  opts?: { signal?: AbortSignal }
) => Promise<string[]>

export const PARTNER_REACH_TTL_MS = 60_000
export const PARTNER_REACH_HOOK_TIMEOUT_MS = 5_000
const CACHE_MAX = 5_000
const WARN_EVERY_MS = 60_000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const up = (v: unknown) => String(v ?? '').toUpperCase()
const truthy = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true'

/** Registered by extensions at boot (one function per owner): the same for every app. */
const hooks = new Map<string, PartnerReachFn>()
/** Per app: `${tenant}|${org}|${stamp}` → the reachable set and when it was read. */
const cache = appMap<string, { v: Set<string>; complete: boolean; at: number }>()
/** Per app: a generation moved by forgetPartnerReach, so a read that started before a forget is
 *  never stored. */
const gen = appBox<number>(() => 0)
/** Per app: one in-flight reach read per `${tenant}|${org}|${stamp}|${gen}` (single flight). */
const inflight = appMap<string, Promise<{ v: Set<string>; complete: boolean }>>()
/** Per app: one in-flight run per hook owner, organisation, access stamp and reach generation,
 *  kept until it SETTLES even when core stopped waiting (timeout): the next ask with the SAME
 *  stamp and generation waits on it instead of starting another run. A run started before an
 *  access change is never reused (its key no longer matches, and forget aborts and drops it). */
interface HookRun {
  /** The hook's ids and whether its signal was aborted before it answered: an aborted run's
   *  answer may be partial (a hook stops work on abort), so it is never complete. */
  run: Promise<{ ids: string[]; aborted: boolean }>
  fn: PartnerReachFn
  gen: number
  startedAt: number
  abort: () => void
}
const hookRuns = appMap<string, HookRun>()

/** Abort and drop every hook run still going (an access change or a hook (un)registered). */
function dropHookRuns(): void {
  for (const r of hookRuns.values()) r.abort()
  hookRuns.clear()
}
const lastWarn = appBox<number>(() => 0)

/** Test seam: whether an owner's hook may run (the loader's enabled flag). */
let ownerEnabled: (owner: string) => Promise<boolean> = async (owner) => {
  try {
    const { extensionRegistry } = await import('../../extensions/loader.js')
    return extensionRegistry.get(owner)?.enabled !== false
  } catch {
    return true
  }
}
export function _setPartnerReachEnabledCheck(fn: typeof ownerEnabled): void {
  ownerEnabled = fn
}

export function registerPartnerReach(owner: string, fn: PartnerReachFn): void {
  if (typeof fn !== 'function') return
  hooks.set(String(owner), fn)
  forgetPartnerReach()
}

export function unregisterPartnerReach(owner: string): void {
  if (hooks.delete(String(owner))) forgetPartnerReach()
}

/** Tests only. */
export function _resetPartnerReach(): void {
  hooks.clear()
  cache.clear()
  inflight.clear()
  dropHookRuns()
}

/** Drop cached answers (one organisation's, or every one) here and in the access stamp. */
export function forgetPartnerReach(orgId?: string): void {
  gen.value = gen.value + 1
  dropHookRuns()
  if (orgId == null) cache.clear()
  else for (const k of [...cache.keys()]) if (k.split('|')[1] === up(orgId)) cache.delete(k)
}

function warn(message: string): void {
  const now = Date.now()
  if (now - lastWarn.value < WARN_EVERY_MS) return
  lastWarn.value = now
  console.warn(`[partner-reach] ${message}`)
}

function withTimeout<T>(p: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.()
      reject(new Error('timed out'))
    }, ms)
    timer.unref?.()
  })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

/**
 * The hook's run for this organisation: the one still going (even abandoned) when it was started
 * by the same hook function under the same access stamp and reach generation, else a new one.
 * In doubt a new run starts (fail closed: a stale run could answer a wider set).
 */
function hookRun(
  owner: string,
  fn: PartnerReachFn,
  orgItem: string,
  workspace: string,
  startGen: number,
  stamp: string
): HookRun {
  const key = `${currentTenantKey()}|${owner}|${orgItem}|${workspace}|${stamp}|${startGen}`
  const running = hookRuns.get(key)
  if (
    running &&
    running.fn === fn &&
    running.gen === startGen &&
    startGen === gen.value &&
    // Never older than the cache window: it read the extension's data when it started.
    Date.now() - running.startedAt < PARTNER_REACH_TTL_MS
  )
    return running
  if (running) {
    running.abort()
    hookRuns.delete(key)
  }
  const ctl = new AbortController()
  const entry: HookRun = {
    run: Promise.resolve()
      .then(() => fn(orgItem, workspace, { signal: ctl.signal }))
      .then((ids) => ({ ids: Array.isArray(ids) ? ids : [], aborted: ctl.signal.aborted })),
    fn,
    gen: startGen,
    startedAt: Date.now(),
    abort: () => ctl.abort()
  }
  // An abandoned run that later fails must not surface as an unhandled rejection.
  entry.run
    .catch(() => {})
    .finally(() => {
      if (hookRuns.get(key) === entry) hookRuns.delete(key)
    })
  // Only a run of the current generation is offered for reuse.
  if (startGen === gen.value) hookRuns.set(key, entry)
  return entry
}

async function orgRow(
  orgId: string
): Promise<{ linkedItem: string; workspaceId: string; active: boolean } | null> {
  const row = (await db('nivaro_partner_orgs')
    .where({ id: orgId })
    .first('linked_item', 'workspace_id', 'status')) as Record<string, unknown> | undefined
  if (!row) return null
  return {
    linkedItem: String(row.linked_item ?? ''),
    workspaceId: String(row.workspace_id ?? '').toLowerCase(),
    active: row.status === 'active'
  }
}

async function hookIds(
  orgItem: string,
  workspace: string,
  startGen: number,
  stamp: string
): Promise<{ ids: string[]; complete: boolean }> {
  const out: string[] = []
  let complete = true
  for (const [owner, fn] of [...hooks]) {
    try {
      if (!(await ownerEnabled(owner))) continue
      const { run, abort } = hookRun(owner, fn, orgItem, workspace, startGen, stamp)
      const got = await withTimeout(run, PARTNER_REACH_HOOK_TIMEOUT_MS, abort)
      for (const id of got.ids) if (UUID_RE.test(String(id))) out.push(up(id))
      // Aborted before it answered (an earlier ask timed out): the ids count, the answer may be
      // partial, so nobody is removed on it and it is kept only for the short retry window.
      if (got.aborted) {
        complete = false
        warn(`the reach hook of "${owner}" answered after it was aborted: kept as incomplete`)
      }
    } catch (err) {
      complete = false
      warn(
        `the reach hook of "${owner}" failed (${err instanceof Error ? err.message : 'error'}): it adds nobody`
      )
    }
  }
  return { ids: out, complete }
}

const columnSeen = appMap<string, boolean>()
async function usersHave(column: string): Promise<boolean> {
  const hit = columnSeen.get(column)
  if (hit !== undefined) return hit
  const has = await db.schema.hasColumn('nivaro_users', column)
  columnSeen.set(column, has)
  return has
}

/**
 * Of `ids`, the people who may take part as staff: an active account, not a partner account (no
 * member row), not a machine or placeholder account. Upper case. THROWS on a failed read.
 */
export async function activeStaffAmong(ids: Iterable<string>): Promise<Set<string>> {
  const list = [...new Set([...ids].map(up).filter((v) => UUID_RE.test(v)))]
  const out = new Set<string>()
  if (list.length === 0) return out
  const kind = await usersHave('account_kind')
  const rows = (await selectInChunks(list, 1000, (chunk) =>
    whereInList(db('nivaro_users'), 'id', chunk).select(
      'id',
      'status',
      ...(kind ? ['account_kind'] : [])
    )
  )) as Array<Record<string, unknown>>
  for (const r of rows) {
    if (r.status !== 'active') continue
    if (kind && r.account_kind != null && String(r.account_kind) !== '') continue
    out.add(up(r.id))
  }
  if (out.size === 0) return out
  const members = (await selectInChunks([...out], 1000, (chunk) =>
    whereInList(db('nivaro_partner_members'), 'user_id', chunk).select('user_id')
  )) as Array<{ user_id: unknown }>
  for (const m of members) out.delete(up(m.user_id))
  return out
}

/**
 * Admins switched visible to partner people: a `visible` row, an active account whose role has
 * admin access. Upper case. THROWS on a failed read.
 */
export async function partnerVisibleAdmins(): Promise<Set<string>> {
  const rows = (await db('nivaro_partner_staff_visibility as v')
    .join('nivaro_users as u', 'u.id', 'v.user_id')
    .join('nivaro_roles as r', 'r.id', 'u.role')
    .where('u.status', 'active')
    .select(
      'v.user_id as user_id',
      'v.visible as visible',
      'r.admin_access as admin_access'
    )) as Array<Record<string, unknown>>
  return new Set(
    rows.filter((r) => truthy(r.visible) && truthy(r.admin_access)).map((r) => up(r.user_id))
  )
}

/** The staff an admin added to the organisation's team room. Upper case. */
export async function teamStaffOf(orgId: string): Promise<string[]> {
  if (!UUID_RE.test(String(orgId ?? ''))) return []
  const rows = (await db('nivaro_partner_team_staff')
    .where({ partner_org_id: orgId })
    .orderBy('id')
    .select('user_id')) as Array<{ user_id: unknown }>
  return rows.map((r) => up(r.user_id))
}

/** Add (`on`) or remove a staff person from the organisation's team-room staff list. */
export async function setTeamStaff(
  orgId: string,
  userId: string,
  on: boolean,
  by: string
): Promise<void> {
  if (!UUID_RE.test(String(orgId ?? '')) || !UUID_RE.test(String(userId ?? '')))
    throw Object.assign(new Error('Not found'), { code: 'NOT_FOUND', statusCode: 404 })
  if (on) {
    const exists = await db('nivaro_partner_team_staff')
      .where({ partner_org_id: orgId, user_id: userId })
      .first('id')
    if (!exists)
      try {
        await db('nivaro_partner_team_staff').insert({
          partner_org_id: orgId,
          user_id: userId,
          added_by: UUID_RE.test(String(by ?? '')) ? by : null,
          added_at: new Date()
        })
      } catch (err) {
        // UNIQUE (org, user): a concurrent add raced this one.
        if (
          !(await db('nivaro_partner_team_staff')
            .where({ partner_org_id: orgId, user_id: userId })
            .first('id'))
        )
          throw err
      }
  } else {
    await db('nivaro_partner_team_staff').where({ partner_org_id: orgId, user_id: userId }).del()
  }
  forgetPartnerReach(orgId)
  bumpAccessStamp()
}

/** Whether `userId`'s role has admin access (an active account). THROWS on a failed read. */
export async function hasAdminRole(userId: string): Promise<boolean> {
  if (!UUID_RE.test(String(userId ?? ''))) return false
  const row = (await db('nivaro_users as u')
    .join('nivaro_roles as r', 'r.id', 'u.role')
    .where('u.id', userId)
    .first('u.status as status', 'r.admin_access as admin_access')) as
    | Record<string, unknown>
    | undefined
  return !!row && row.status === 'active' && truthy(row.admin_access)
}

/** Whether `userId` is switched visible (the row; role not judged). */
export async function partnerVisibilityOf(userId: string): Promise<boolean> {
  if (!UUID_RE.test(String(userId ?? ''))) return false
  const row = (await db('nivaro_partner_staff_visibility')
    .where({ user_id: userId })
    .first('visible')) as { visible?: unknown } | undefined
  return truthy(row?.visible)
}

/**
 * Switch an admin visible to partner people (or not). Turning it ON for someone whose role is
 * not an admin role throws `{ code: 'NOT_AN_ADMIN', statusCode: 409 }`; OFF is always allowed.
 */
export async function setPartnerVisibility(
  userId: string,
  visible: boolean,
  by: string
): Promise<void> {
  if (!UUID_RE.test(String(userId ?? '')))
    throw Object.assign(new Error('Not found'), { code: 'NOT_FOUND', statusCode: 404 })
  if (visible && !(await hasAdminRole(userId)))
    throw Object.assign(new Error('Only administrators can be made visible.'), {
      code: 'NOT_AN_ADMIN',
      statusCode: 409
    })
  const row = {
    visible,
    set_by: UUID_RE.test(String(by ?? '')) ? by : null,
    set_at: new Date()
  }
  const n = await db('nivaro_partner_staff_visibility').where({ user_id: userId }).update(row)
  if (!n)
    try {
      await db('nivaro_partner_staff_visibility').insert({ user_id: userId, ...row })
    } catch {
      await db('nivaro_partner_staff_visibility').where({ user_id: userId }).update(row)
    }
  forgetPartnerReach()
  bumpAccessStamp()
}

/** An answer with a failed hook is kept this long only (the next ask tries the hook again). */
const INCOMPLETE_TTL_MS = 10_000
/** Reads made again when access changes under them before giving up (nobody). */
const STALE_READ_TRIES = 3

/**
 * reachableStaff with whether every hook answered (`complete`): a caller that REMOVES people
 * because they are not reachable (the membership sync) acts only on a complete answer.
 */
export async function reachableStaffInfo(
  orgId: string
): Promise<{ ids: Set<string>; complete: boolean }> {
  if (!UUID_RE.test(String(orgId ?? ''))) return { ids: new Set(), complete: true }
  // An access change (stamp) or a forget (generation) while a read runs: its answer may be wider
  // than allowed now, so it is never returned; read again. Still moving after that: nobody
  // (fail closed, incomplete so the sync removes nobody).
  for (let attempt = 0; attempt < STALE_READ_TRIES; attempt++) {
    const stamp = String(accessStamp())
    const startGen = gen.value
    const key = `${currentTenantKey()}|${up(orgId)}|${stamp}`
    const hit = cache.get(key)
    if (hit && Date.now() - hit.at < (hit.complete ? PARTNER_REACH_TTL_MS : INCOMPLETE_TTL_MS))
      return { ids: hit.v, complete: hit.complete }
    const flightKey = `${key}|${startGen}`
    let flight = inflight.get(flightKey)
    if (!flight) {
      const mine: Promise<{ v: Set<string>; complete: boolean }> = readReach(
        orgId,
        key,
        stamp
      ).finally(() => {
        if (inflight.get(flightKey) === mine) inflight.delete(flightKey)
      })
      flight = mine
      inflight.set(flightKey, flight)
    }
    const got = await flight
    if (gen.value === startGen && String(accessStamp()) === stamp)
      return { ids: got.v, complete: got.complete }
  }
  return { ids: new Set(), complete: false }
}

async function readReach(
  orgId: string,
  key: string,
  stamp: string
): Promise<{ v: Set<string>; complete: boolean }> {
  const started = gen.value
  const org = await orgRow(orgId)
  let v = new Set<string>()
  let complete = true
  if (org?.active) {
    const hooked = await hookIds(org.linkedItem, org.workspaceId, started, stamp)
    complete = hooked.complete
    const ids = new Set<string>([
      ...hooked.ids,
      ...(await partnerVisibleAdmins()),
      ...(await teamStaffOf(orgId))
    ])
    v = await activeStaffAmong(ids)
  }
  if (gen.value === started) {
    if (cache.size >= CACHE_MAX && !cache.has(key)) cache.clear()
    cache.set(key, { v, complete, at: Date.now() })
  }
  return { v, complete }
}

/** The staff organisation `orgId` may reach (see the header). Upper case ids. */
export async function reachableStaff(orgId: string): Promise<Set<string>> {
  return (await reachableStaffInfo(orgId)).ids
}

/** Whether `userId` (staff) may reach organisation `orgId`. THROWS on a failed read. */
export async function staffMayReach(userId: string, orgId: string): Promise<boolean> {
  return (await reachableStaff(orgId)).has(up(userId))
}

/** Of `orgIds`, the organisations whose reachable set holds `userId`. Upper case. Answered
 *  through one reachBatch: the cheap sources first, a hook at most once per organisation and
 *  REACH_BATCH_CONCURRENCY at once (review M-6). THROWS on a failed read. */
export async function reachableOrgsFor(userId: string, orgIds: string[]): Promise<Set<string>> {
  const orgs = [...new Set(orgIds.map(up).filter((v) => UUID_RE.test(v)))]
  const out = new Set<string>()
  if (orgs.length === 0) return out
  const batch = reachBatch()
  await batch.preload(orgs)
  const me = up(userId)
  await mapLimit(orgs, REACH_BATCH_CONCURRENCY, async (orgId) => {
    if ((await batch.reachableAmong(orgId, [me])).has(me)) out.add(orgId)
  })
  return out
}

/** How many organisations one reachBatch asks the hooks about at once. */
export const REACH_BATCH_CONCURRENCY = 4

/** Run `fn` over `items`, at most `limit` at once. The first failure rejects (the rest stop
 *  starting new work). */
export async function mapLimit<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  let next = 0
  let failed = false
  const worker = async () => {
    while (!failed && next < items.length) {
      const item = items[next++] as T
      try {
        await fn(item)
      } catch (err) {
        failed = true
        throw err
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker))
}

/**
 * One request's reach questions answered together (a staff room list over many organisations,
 * the presence per-person step, one send; review I-1). Same answer as
 * `reachableStaff(org) ∩ userIds`, cheaper:
 *
 *  - organisation status and team-room staff are read once for every organisation (`preload`)
 *    and the visible admins once for the batch;
 *  - a person who is not active staff is never reachable (readReach keeps active staff only), and
 *    an active staff person who is a visible admin or on the organisation's team staff is, while
 *    the organisation is active: neither needs the hooks;
 *  - only the rest asks reachableStaff (hooks, cache, single flight), at most ONCE per
 *    organisation for the batch and `concurrency` organisations at once.
 *
 * Never wider than reachableStaff: the shortcuts are reachableStaff's own sources, read fresh. A
 * failed read THROWS (callers that judge access read that as "no").
 */
export interface ReachBatch {
  /** Read organisation status and team staff for these organisations in one go each. */
  preload(orgIds: string[]): Promise<void>
  /** Whether the organisation is active (read once per batch). */
  orgActive(orgId: string): Promise<boolean>
  /** Of `userIds`, who may reach `orgId` now. Upper case. */
  reachableAmong(orgId: string, userIds: string[]): Promise<Set<string>>
}

/**
 * Run at most `limit` jobs at once; the rest wait in order. A finished job hands its place
 * straight to the next waiter (the count never drops in between), so a newcomer arriving at that
 * moment cannot slip in beside the woken waiter.
 */
export function boundedSlots(limit: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let running = 0
  const waiting: Array<() => void> = []
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (running >= limit) await new Promise<void>((r) => waiting.push(r))
    else running++
    try {
      return await fn()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else running--
    }
  }
}

export function reachBatch(opts: { concurrency?: number } = {}): ReachBatch {
  const limit = Math.max(1, opts.concurrency ?? REACH_BATCH_CONCURRENCY)
  const status = new Map<string, boolean>()
  const team = new Map<string, Set<string>>()
  const active = new Map<string, boolean>()
  const full = new Map<string, Promise<Set<string>>>()
  let admins: Promise<Set<string>> | null = null
  const slot = boundedSlots(limit)

  const preload = async (orgIds: string[]): Promise<void> => {
    const ids = [...new Set(orgIds.map(up).filter((v) => UUID_RE.test(v)))].filter(
      (id) => !status.has(id) || !team.has(id)
    )
    if (ids.length === 0) return
    const orgs = (await selectInChunks(ids, 1000, (chunk) =>
      whereInList(db('nivaro_partner_orgs'), 'id', chunk).select('id', 'status')
    )) as Array<Record<string, unknown>>
    const teamRows = (await selectInChunks(ids, 1000, (chunk) =>
      whereInList(db('nivaro_partner_team_staff'), 'partner_org_id', chunk).select(
        'partner_org_id',
        'user_id'
      )
    )) as Array<Record<string, unknown>>
    for (const id of ids) {
      status.set(id, false)
      team.set(id, new Set())
    }
    for (const r of orgs) status.set(up(r.id), r.status === 'active')
    for (const r of teamRows) team.get(up(r.partner_org_id))?.add(up(r.user_id))
  }

  const orgActive = async (orgId: string): Promise<boolean> => {
    const id = up(orgId)
    if (!UUID_RE.test(id)) return false
    if (!status.has(id)) await preload([id])
    return status.get(id) === true
  }

  const activeAmong = async (ids: string[]): Promise<Set<string>> => {
    const unknown = ids.filter((id) => !active.has(id))
    if (unknown.length) {
      const got = await activeStaffAmong(unknown)
      for (const id of unknown) active.set(id, got.has(id))
    }
    return new Set(ids.filter((id) => active.get(id) === true))
  }

  const reachableAmong = async (orgId: string, userIds: string[]): Promise<Set<string>> => {
    const org = up(orgId)
    const ids = [...new Set(userIds.map(up).filter((v) => UUID_RE.test(v)))]
    if (ids.length === 0 || !(await orgActive(org))) return new Set()
    const staff = await activeAmong(ids)
    if (staff.size === 0) return staff
    admins ??= partnerVisibleAdmins()
    const visible = await admins
    const teamOf = team.get(org) ?? new Set<string>()
    const out = new Set<string>()
    const rest: string[] = []
    for (const id of staff) {
      if (visible.has(id) || teamOf.has(id)) out.add(id)
      else rest.push(id)
    }
    if (rest.length === 0) return out
    let all = full.get(org)
    if (!all) {
      all = slot(() => reachableStaff(org))
      full.set(org, all)
    }
    const reached = await all
    for (const id of rest) if (reached.has(id)) out.add(id)
    return out
  }

  return { preload, orgActive, reachableAmong }
}
