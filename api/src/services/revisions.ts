import type { Knex } from 'knex'
import { db } from '../db/index.js'
import { isMariaDb } from '../db/mysql-flavor.js'
import { rawRows } from '../db/raw-rows.js'
import { sqlDialect } from '../db/sql-dialect.js'
import { hasColumn } from '../lib/column-probe.js'
import { optionalActivityColumns } from './activity-readable.js'
import { type ActivityActor, actorOf } from './activity-sentence.js'
import { whereInList } from './db-batch.js'
import { agentBadgesForActivity } from './mcp-attribution.js'
import { agentDisplayName, peekMcpSettings } from './mcp-calls.js'
import { partnerOrgsOfUsers } from './partner/org-labels.js'
import { noteDerivedWrite } from './request-trace.js'
import { rollupChildrenOf } from './rollup-moves.js'
import { hideViewAsActor, viewAsMovesFor } from './view-as-attribution.js'

export interface Revision {
  id: number | null
  activity: number | null
  collection: string
  item: string
  data: Record<string, unknown>
  delta: Record<string, unknown> | null
  parent: number | null
  // Joined from nivaro_activity + nivaro_users
  timestamp?: Date
  action?: string
  user_id?: string | null
  first_name?: string | null
  last_name?: string | null
  user_email?: string | null
  comment?: string | null
  /** #3213 — the badge of a write an agent made through MCP ("via Claude"), else absent. */
  via_agent?: string | null
  /** Migration 516 — who really did it (View-as, API key, assistant, import, flow, job). */
  actor?: ActivityActor | null
  /** Migration 516 — the burst the write belonged to (bulk action, import run, flow run…). */
  group_key?: string | null
  /** Who wrote it (#518). 'partner' = the writer has a partner member row (decided by
   *  membership at read time, whatever the row stored). */
  origin?: string | null
  /** Partner workspaces: on an origin 'partner' row, the writer's organisation. */
  partner_org_id?: string | null
  partner_org_name?: string | null
  /** A pipeline event folded into the history (no snapshot): a transition
   *  from nivaro_workflow_history, or the instance start. */
  event?: {
    kind: 'transition' | 'start'
    history_id?: number
    from_label: string | null
    to_label: string | null
    transition_label: string | null
    source: string | null
    /** Set when the move happened on an ADDENDUM's own pipeline instance
     *  (nivaro_addendums.parent_* = this record), folded into the parent's
     *  history so the record reads its whole approval story in one rail. */
    addendum?: { id: string; title: string | null } | null
    /** #645 — the out-of-office owner the actor stood in for. */
    on_behalf_of?: { id: string; name: string | null } | null
    /** The administrator who made this move in a View-as tab of the person (its view-as-move
     *  activity row). Present for ADMINISTRATOR readers only ("Rob Lee as David Pry"). */
    acting_admin?: { id: string; name: string } | null
  } | null
}

/** Split/branch/join lifecycle rows store engine JSON in `comment`. Only a
 *  row the ENGINE wrote counts — it has no transition; a person's comment
 *  always rides a transition row, so a typed '{"action":"split"}' stays a
 *  quote and is never hidden. */
function isEngineComment(comment: unknown, transition: unknown): boolean {
  if (transition != null && transition !== '') return false
  const s = String(comment ?? '').trim()
  if (!s.startsWith('{')) return false
  try {
    const parsed = JSON.parse(s) as { action?: unknown }
    return parsed.action === 'split' || parsed.action === 'branch' || parsed.action === 'join'
  } catch {
    return false
  }
}

/** Human-said part of a history comment: drops the engine's 'auto:' stamp
 *  and split/branch/join JSON. */
function historyComment(comment: unknown, transition: unknown): string | null {
  if (comment == null) return null
  if (/^auto:\s/i.test(String(comment))) return null
  if (isEngineComment(comment, transition)) return null
  return String(comment)
}

function historySelect(q: ReturnType<typeof db>, behalfCol = false) {
  return q
    .join('nivaro_workflow_instances as i', 'i.id', 'h.instance')
    .leftJoin('nivaro_workflow_states as fs', 'fs.id', 'h.from_state')
    .leftJoin('nivaro_workflow_states as ts', 'ts.id', 'h.to_state')
    .leftJoin('nivaro_workflow_transitions as t', 't.id', 'h.transition')
    .leftJoin('nivaro_users as u', 'h.user', 'u.id')
    .modify((qb) => {
      // #645 — the out-of-office owner the actor stood in for (column-probed).
      if (behalfCol)
        qb.leftJoin('nivaro_users as ob', 'h.on_behalf_of', 'ob.id').select(
          'h.on_behalf_of',
          'ob.first_name as behalf_first_name',
          'ob.last_name as behalf_last_name',
          'ob.email as behalf_email'
        )
    })
    .select(
      'h.id as history_id',
      'h.timestamp',
      'h.comment',
      'h.user as user_id',
      'h.from_state',
      'h.transition as transition_id',
      'i.item as instance_item',
      'fs.label as from_label',
      'ts.label as to_label',
      't.label as transition_label',
      'u.first_name',
      'u.last_name',
      'u.email as user_email'
    )
}

/** Transitions on the pipeline instances of this record's ADDENDUMS. An
 *  addendum's instance lives on (nivaro_addendums, <addendum id>), so the
 *  record's own history never saw it — the approval of a change to the record
 *  belongs on the record. Best-effort: any failure folds in nothing. */
async function addendumTransitionRows(
  collection: string,
  item: string,
  behalfCol: boolean
): Promise<{ rows: Record<string, unknown>[]; titles: Map<string, string | null> }> {
  const titles = new Map<string, string | null>()
  try {
    const addendums = (await db('nivaro_addendums')
      .where({ parent_collection: collection, parent_id: String(item) })
      .select('id', 'title')) as { id: string; title: string | null }[]
    if (addendums.length === 0) return { rows: [], titles }
    for (const a of addendums) titles.set(String(a.id).toUpperCase(), a.title ?? null)
    const rows = (await historySelect(db('nivaro_workflow_history as h'), behalfCol)
      .where('i.collection', 'nivaro_addendums')
      .whereIn(
        'i.item',
        addendums.map((a) => String(a.id))
      )
      .orderBy('h.id', 'desc')
      .limit(100)) as Record<string, unknown>[]
    return { rows, titles }
  } catch {
    return { rows: [], titles }
  }
}

function parseJson(value: unknown): Record<string, unknown> | null {
  if (!value) return null
  try {
    return typeof value === 'string' ? JSON.parse(value) : (value as Record<string, unknown>)
  } catch {
    return null
  }
}

export function computeDelta(
  before: Record<string, unknown>,
  after: Record<string, unknown>
): Record<string, unknown> {
  const delta: Record<string, unknown> = {}
  for (const key of Object.keys(after)) {
    // `after` is the re-read row, which carries VIRTUAL computed fields the
    // raw `before` select never had (a read-computed figure lands as 0, a
    // rollup as null) — a key absent before is never a change. A key
    // genuinely new to the row (a column added mid-flight) is vanishingly
    // rare and would surface on the next real write anyway.
    if (!(key in before)) continue
    if (JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null)) {
      delta[key] = after[key]
    }
  }
  return delta
}

export async function writeRevision(opts: {
  activity: number | null
  collection: string
  item: string
  data: Record<string, unknown>
  delta: Record<string, unknown> | null
}): Promise<void> {
  try {
    await db('nivaro_revisions').insert({
      activity: opts.activity,
      collection: opts.collection,
      item: opts.item,
      data: JSON.stringify(opts.data),
      delta: opts.delta ? JSON.stringify(opts.delta) : null
    })
    noteDerivedWrite('revision')
  } catch (err) {
    console.error({ err }, 'Failed to write revision')
  }
}

function hydrateRevision(row: Record<string, unknown>): Revision {
  return {
    ...(row as unknown as Revision),
    data: parseJson(row.data) ?? {},
    delta: parseJson(row.delta),
    comment: (row.comment as string | null) ?? null
  }
}

/** The actor inputs a history row reads (column-probed; migration 516 and before). */
const ACTOR_INPUTS = [
  'origin',
  'chain_parent',
  'auth_method',
  'api_key_id',
  'mcp_conn',
  'via_app',
  'group_key',
  'actor'
]
// `origin` is NOT internal: it says who wrote the row (person, machine, partner...) and the
// history shows a partner organisation's badge from it.
const INTERNAL_INPUTS = ['chain_parent', 'auth_method', 'api_key_id', 'mcp_conn', 'via_app']

function withActorInputs(q: ReturnType<typeof db>, cols: Set<string>) {
  const present = ACTOR_INPUTS.filter((c) => cols.has(c))
  if (present.length) q.select(...present.map((c) => `a.${c}`))
  if (cols.has('api_key_id'))
    q.leftJoin('nivaro_api_keys as k', 'a.api_key_id', 'k.id').select('k.name as api_key_name')
  return q
}

/** The derived actor on a history row; the raw credential columns never leave the server. */
function settleActor(row: Record<string, unknown>): Record<string, unknown> {
  if (row.activity == null) return row
  let actor = actorOf(row as never)
  // rt8 #21: an agent goes by the name its connection has now (renames relabel history).
  if (actor.kind === 'mcp' && actor.id)
    actor = { ...actor, name: agentDisplayName(actor.id, actor.name, peekMcpSettings()) }
  const out: Record<string, unknown> = { ...row, actor: actor.kind === 'person' ? null : actor }
  for (const c of [...INTERNAL_INPUTS, 'api_key_name']) delete out[c]
  return out
}

/** Columns a child revision changes on every save that say nothing about the row. */
const CHILD_NOISE = new Set([
  'id',
  'changed',
  'date_updated',
  'user_updated',
  'updated_at',
  'updated_by',
  'modified',
  'modified_by'
])
/** Child rows read per feeding collection, and child revisions per history read. */
const CHILD_ROWS_MAX = 500
const CHILD_REVISIONS_MAX = 300
/** An o2m entry from the parent's page and the child's own revision of that save. */
const SAME_SAVE_MS = 5000

/**
 * The row as it stood before each `{i: item, r: revision id}` pair: one statement, bindings
 * `[JSON pairs, collection]`, rows `{item, data}`. Exported for tests.
 */
export function previousRevisionsSql(knex: Knex): string {
  const d = sqlDialect(knex)
  // MariaDB has no LATERAL: a correlated subquery per JSON row (same rows; the bindings
  // stay in order — the pairs, then the collection).
  // SQLite: no LATERAL either; the previous revision's id per pair, joined (same bindings).
  if (d === 'sqlite')
    return `SELECT j.i AS item, p.data FROM (SELECT json_extract(value, '$.i') AS i, json_extract(value, '$.r') AS r FROM json_each(?)) AS j
           LEFT JOIN nivaro_revisions AS p ON p.id = (SELECT MAX(r.id) FROM nivaro_revisions AS r
                        WHERE r.collection = ? AND r.item = j.i AND r.id < j.r)`
  return d === 'mysql' && isMariaDb(knex)
    ? `SELECT j.i AS item, (SELECT r.data FROM nivaro_revisions AS r
                        WHERE r.collection = k.c AND r.item = j.i AND r.id < j.r ORDER BY r.id DESC LIMIT 1) AS data
           FROM JSON_TABLE(?, '$[*]' COLUMNS (i VARCHAR(255) PATH '$.i', r INT PATH '$.r')) AS j
           CROSS JOIN (SELECT ? AS c) AS k`
    : d === 'pg'
      ? `SELECT j.i AS item, p.data FROM jsonb_to_recordset(CAST(? AS jsonb)) AS j(i text, r int)
           LEFT JOIN LATERAL (SELECT r.data FROM nivaro_revisions AS r
                        WHERE r.collection = ? AND r.item = j.i AND r.id < j.r ORDER BY r.id DESC LIMIT 1) AS p ON TRUE`
      : d === 'mysql'
        ? `SELECT j.i AS item, p.data FROM JSON_TABLE(?, '$[*]' COLUMNS (i VARCHAR(255) PATH '$.i', r INT PATH '$.r')) AS j
           LEFT JOIN LATERAL (SELECT r.data FROM nivaro_revisions AS r
                        WHERE r.collection = ? AND r.item = j.i AND r.id < j.r ORDER BY r.id DESC LIMIT 1) AS p ON TRUE`
        : `SELECT j.i AS item, p.data FROM OPENJSON(?) WITH (i nvarchar(255) '$.i', r int '$.r') AS j
           OUTER APPLY (SELECT TOP 1 r.data FROM nivaro_revisions AS r
                        WHERE r.collection = ? AND r.item = j.i AND r.id < j.r ORDER BY r.id DESC) AS p`
}

/**
 * Writes to the child rows that feed this record's stored totals (lines → Requisition Amount,
 * forecasts → Forecast Total) made AWAY from this record's page, shaped like the `o2m-*` rows a
 * save from the page writes: the per-reader summary (revision-fields.ts) names the row, the
 * changed fields the reader may read and the totals it moved. Saves already folded in from the
 * page (an `o2m-*` row for the same child within a few seconds) are not repeated. Removed rows
 * are not found here (the link to this record is gone with them) — a removal from the page
 * is already an `o2m-delete` row. Exported for tests.
 */
export async function childWritesElsewhere(
  collection: string,
  item: string,
  onPageRows: Record<string, unknown>[],
  actCols: Set<string>,
  /** The record's own saves: a child row written in the same request (lines created with the
   *  workflow) is part of that save, not a write made elsewhere. */
  ownSaves: Record<string, unknown>[] = []
): Promise<Record<string, unknown>[]> {
  const children = await rollupChildrenOf(collection)
  if (children.length === 0) return []
  const onPage = new Map<string, number[]>()
  for (const r of onPageRows) {
    if (!/^o2m-/.test(String(r.action ?? ''))) continue
    try {
      const p = JSON.parse(String(r.comment ?? '')) as {
        child_collection?: unknown
        child_id?: unknown
      }
      const key = `${String(p.child_collection)}:${String(p.child_id)}`
      const t = r.timestamp ? new Date(r.timestamp as string).getTime() : 0
      onPage.set(key, [...(onPage.get(key) ?? []), t])
    } catch {
      /* not an o2m pointer */
    }
  }
  const ownSaveTimes = ownSaves.map((r) => ({
    t: r.timestamp ? new Date(r.timestamp as string).getTime() : 0,
    user: String(r.user_id ?? '').toLowerCase()
  }))
  const out: Record<string, unknown>[] = []
  // Child tables are read side by side: one after another cost a round trip each.
  const perChild = await Promise.all(
    children.map(async ({ child, fk }) => {
      const rows: Record<string, unknown>[] = []
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(child) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(fk)) return []
      const ids = (
        (await db(child)
          .where(fk, item)
          .select('id')
          .limit(CHILD_ROWS_MAX)
          .catch(() => [])) as Array<{ id: unknown }>
      ).map((r) => String(r.id))
      if (ids.length === 0) return []
      const revs = (await db('nivaro_revisions as r')
        .join('nivaro_activity as a', 'r.activity', 'a.id')
        .leftJoin('nivaro_users as u', 'a.user', 'u.id')
        .select(
          'r.id as rev_id',
          'r.item as child_id',
          'r.data',
          'r.delta',
          'a.id as activity',
          'a.timestamp',
          'a.action as child_action',
          'a.user as user_id',
          'u.first_name',
          'u.last_name',
          'u.email as user_email'
        )
        .modify((q) => withActorInputs(q, actCols))
        .where('r.collection', child)
        .modify((q) => whereInList(q, 'r.item', ids))
        .whereIn('a.action', ['create', 'update'])
        .orderBy('r.id', 'desc')
        .limit(CHILD_REVISIONS_MAX)) as Record<string, unknown>[]
      if (revs.length === 0) return []
      revs.reverse()
      // The row as it stood before the oldest write read here, so its change says "from".
      const before = new Map<string, Record<string, unknown> | null>()
      const firstUpdate = new Map<string, number>()
      for (const r of revs) {
        const cid = String(r.child_id)
        if (before.has(cid) || firstUpdate.has(cid)) continue
        if (r.child_action === 'create') before.set(cid, null)
        else firstUpdate.set(cid, Number(r.rev_id))
      }
      if (firstUpdate.size > 0) {
        // One read for every row's previous revision (one seek each) instead of a read per row:
        // a workflow with 142 lines took 0.76 s the other way.
        const pairs = [...firstUpdate].map(([i, r]) => ({ i, r }))
        const prevSql = previousRevisionsSql(db)
        const prevRows = rawRows<{ item: unknown; data: unknown }>(
          await db.raw(prevSql, [JSON.stringify(pairs), child]).catch(() => [])
        )
        for (const p of prevRows) before.set(String(p.item), parseRow(p.data))
      }
      for (const r of revs) {
        const cid = String(r.child_id)
        const data = parseRow(r.data)
        const was = before.get(cid) ?? null
        before.set(cid, data ?? was)
        const t = r.timestamp ? new Date(r.timestamp as string).getTime() : 0
        if ((onPage.get(`${child}:${cid}`) ?? []).some((pt) => Math.abs(pt - t) <= SAME_SAVE_MS))
          continue
        const isCreate = r.child_action === 'create'
        const writer = String(r.user_id ?? '').toLowerCase()
        const withOwnSave = ownSaveTimes.some(
          (o) => o.user === writer && Math.abs(o.t - t) <= SAME_SAVE_MS
        )
        const changes: Record<string, [unknown, unknown]> = {}
        if (!isCreate) {
          const delta = parseRow(r.delta) ?? {}
          for (const k of Object.keys(delta)) {
            if (CHILD_NOISE.has(k)) continue
            const from = was ? (was[k] ?? null) : null
            const to = data ? (data[k] ?? null) : (delta[k] ?? null)
            if (from !== null && typeof from === 'object') continue
            if (to !== null && typeof to === 'object') continue
            if (JSON.stringify(from) !== JSON.stringify(to)) changes[k] = [from, to]
          }
          if (Object.keys(changes).length === 0) continue
        }
        const { rev_id: _r, child_id: _c, child_action: _a, data: _d, delta: _dl, ...rest } = r
        rows.push({
          ...rest,
          id: null,
          collection,
          item,
          data: null,
          delta: null,
          parent: null,
          action: isCreate ? 'o2m-create' : 'o2m-update',
          comment: JSON.stringify({
            child_collection: child,
            child_id: cid,
            snapshot: data,
            ...(isCreate ? {} : { changes }),
            ...(withOwnSave ? {} : { elsewhere: true })
          })
        })
      }
      return rows
    })
  )
  for (const rows of perChild) out.push(...rows)
  return out
}

function parseRow(v: unknown): Record<string, unknown> | null {
  if (v == null) return null
  if (typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>
  try {
    const p = JSON.parse(String(v)) as unknown
    return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * A record's history. `isAdmin` = the READER is an administrator: only then does a View-as
 * write name the administrator behind it (activity actor + the move's view-as-move row); every
 * other reader sees it exactly as the person's own write (services/view-as-attribution.ts).
 */
export async function listRevisions(
  collection: string,
  item: string,
  opts: { isAdmin?: boolean } = {}
): Promise<Revision[]> {
  const isAdmin = opts.isAdmin === true
  const [behalfCol, actCols] = await Promise.all([
    hasColumn('nivaro_workflow_history', 'on_behalf_of').catch(() => false),
    optionalActivityColumns().catch(() => new Set<string>())
  ])
  const [revRows, activityRows, transitionRows, addendumHistory] = await Promise.all([
    db('nivaro_revisions as r')
      .leftJoin('nivaro_activity as a', 'r.activity', 'a.id')
      .leftJoin('nivaro_users as u', 'a.user', 'u.id')
      .select(
        'r.id',
        'r.activity',
        'r.collection',
        'r.item',
        'r.data',
        'r.delta',
        'r.parent',
        'a.timestamp',
        'a.action',
        'a.comment',
        'a.user as user_id',
        'u.first_name',
        'u.last_name',
        'u.email as user_email'
      )
      .modify((q) => withActorInputs(q, actCols))
      .where('r.collection', collection)
      .where('r.item', item)
      .orderBy('r.id', 'desc')
      .limit(100) as Promise<Record<string, unknown>[]>,

    // Activity-only entries (o2m-* events have no revision row)
    db('nivaro_activity as a')
      .leftJoin('nivaro_users as u', 'a.user', 'u.id')
      .leftJoin('nivaro_revisions as r', 'r.activity', 'a.id')
      .select(
        db.raw('NULL as id'),
        'a.id as activity',
        'a.collection',
        'a.item',
        db.raw('NULL as data'),
        db.raw('NULL as delta'),
        db.raw('NULL as parent'),
        'a.timestamp',
        'a.action',
        'a.comment',
        'a.user as user_id',
        'u.first_name',
        'u.last_name',
        'u.email as user_email'
      )
      .modify((q) => withActorInputs(q, actCols))
      .where('a.collection', collection)
      .where('a.item', item)
      .whereIn('a.action', ['o2m-create', 'o2m-update', 'o2m-delete', 'pipeline-start'])
      .whereNull('r.id')
      .limit(100) as Promise<Record<string, unknown>[]>,

    // Pipeline transitions: a state move writes nivaro_workflow_history, not
    // a revision, so the history read them out of order until now — one row
    // per transition of every instance this record has had (its addendums'
    // instances live on their own records and are folded in separately).
    historySelect(db('nivaro_workflow_history as h'), behalfCol)
      .where('i.collection', collection)
      .where('i.item', item)
      .orderBy('h.id', 'desc')
      .limit(100)
      .catch(() => []) as Promise<Record<string, unknown>[]>,

    addendumTransitionRows(collection, item, behalfCol)
  ])
  // Audit (2026-11-17): a line written away from the workflow page (its own page, an import,
  // a sync) moves the workflow's totals but was only in the line's own history. Writes to the
  // child rows that feed this record's stored totals join this history as their own entries.
  const elsewhereRows = await childWritesElsewhere(
    collection,
    item,
    activityRows as Record<string, unknown>[],
    actCols,
    revRows as Record<string, unknown>[]
  ).catch(() => [] as Record<string, unknown>[])
  // View-as: the administrator behind a move (its own view-as-move activity row), for an
  // ADMINISTRATOR reader only; everyone else reads the person's own move.
  const viewAsMoves = isAdmin
    ? await viewAsMovesFor(
        [...(transitionRows as Record<string, unknown>[]), ...addendumHistory.rows].map(
          (r) => r.history_id as string | number | null
        )
      )
    : new Map<string, { id: string; name: string }>()

  // #1219: an instance start is a history row (no from_state, no transition).
  // It reads 'started it in <state>'; the older 'pipeline-start' activity row
  // for the same record would say the same thing twice, so it drops out.
  const isStart = (r: Record<string, unknown>) => r.from_state == null && r.transition_id == null
  const hasStartRow = (transitionRows as Record<string, unknown>[]).some(isStart)
  function toTransitionEvent(
    r: Record<string, unknown>,
    addendum: { id: string; title: string | null } | null
  ) {
    return {
      id: null,
      activity: null,
      collection,
      item,
      data: null,
      delta: null,
      parent: null,
      timestamp: r.timestamp,
      action: 'transition',
      // 'auto: <label>' is the engine's stamp on an automatic move — the
      // event carries that fact, so the comment shows only what a person said.
      comment: isStart(r) ? null : historyComment(r.comment, r.transition_id),
      user_id: (r.user_id as string | null) ?? null,
      first_name: r.first_name,
      last_name: r.last_name,
      user_email: r.user_email,
      event: {
        kind: isStart(r) ? 'start' : 'transition',
        history_id: Number(r.history_id),
        from_label: (r.from_label as string | null) ?? null,
        to_label: (r.to_label as string | null) ?? null,
        transition_label: (r.transition_label as string | null) ?? null,
        source: r.user_id ? 'manual' : 'auto',
        addendum,
        on_behalf_of: r.on_behalf_of
          ? {
              id: String(r.on_behalf_of),
              name:
                [r.behalf_first_name, r.behalf_last_name].filter(Boolean).join(' ') ||
                ((r.behalf_email as string | null) ?? null)
            }
          : null,
        ...(viewAsMoves.has(String(r.history_id).toUpperCase())
          ? { acting_admin: viewAsMoves.get(String(r.history_id).toUpperCase()) }
          : {})
      }
    }
  }

  const all = [
    ...(revRows as Record<string, unknown>[]),
    ...(activityRows as Record<string, unknown>[])
      .filter((r) => !(hasStartRow && r.action === 'pipeline-start'))
      .map((r) =>
        r.action === 'pipeline-start'
          ? {
              ...r,
              event: {
                kind: 'start',
                from_label: null,
                to_label: null,
                transition_label: null,
                source: null
              }
            }
          : r
      ),
    ...elsewhereRows,
    ...(transitionRows as Record<string, unknown>[]).map((r) => toTransitionEvent(r, null)),
    ...addendumHistory.rows.map((r) => {
      const id = String(r.instance_item ?? '')
      return toTransitionEvent(r, {
        id,
        title: addendumHistory.titles.get(id.toUpperCase()) ?? null
      })
    })
  ]
  all.sort((a, b) => {
    const ta = a.timestamp ? new Date(a.timestamp as string).getTime() : 0
    const tb = b.timestamp ? new Date(b.timestamp as string).getTime() : 0
    return tb - ta
  })
  // #3213: writes an agent made through MCP carry its badge.
  const badges = await agentBadgesForActivity(
    all.map((r) => Number(r.activity)).filter((n) => Number.isInteger(n) && n > 0)
  ).catch(() => new Map<number, string>())
  // Partner workspaces — the `origin` contract the staff UI codes against (`=== 'partner'`):
  // a row whose WRITER has a partner member row reads origin 'partner' and names the writer's
  // organisation (partner_org_id, partner_org_name). Item writes store the request's own origin
  // ('person', ...), never 'partner', so membership decides — the rule GET /comments and the
  // timeline use too. One batch read over every writer on the page, never one per row; every
  // other row keeps its stored origin and gets no organisation fields.
  const partnerOrgs = await partnerOrgsOfUsers(
    (all as Record<string, unknown>[]).map((r) => r.user_id).filter(Boolean)
  )
  const hydrated = all.map((r) => {
    const settled = settleActor(r as Record<string, unknown>)
    const rev = hydrateRevision(isAdmin ? settled : hideViewAsActor(settled))
    const badge = rev.activity != null ? badges.get(Number(rev.activity)) : undefined
    const org = rev.user_id ? partnerOrgs.get(String(rev.user_id).toUpperCase()) : undefined
    const withOrg = org
      ? { ...rev, origin: 'partner', partner_org_id: org.id, partner_org_name: org.name }
      : rev
    return badge ? { ...withOrg, via_agent: badge } : withOrg
  })
  // Links written as link rows (a Divisions pick) fold back onto the saves they belong to.
  const { withLinkHistory } = await import('./revision-link-fold.js')
  return withLinkHistory(collection, item, hydrated)
}

export async function getRevision(id: number): Promise<Revision | null> {
  const row = (await db('nivaro_revisions as r')
    .leftJoin('nivaro_activity as a', 'r.activity', 'a.id')
    .leftJoin('nivaro_users as u', 'a.user', 'u.id')
    .select(
      'r.id',
      'r.activity',
      'r.collection',
      'r.item',
      'r.data',
      'r.delta',
      'r.parent',
      'a.timestamp',
      'a.action',
      'a.user as user_id',
      'u.first_name',
      'u.last_name',
      'u.email as user_email'
    )
    .where('r.id', id)
    .first()) as Record<string, unknown> | undefined

  return row ? hydrateRevision(row) : null
}
