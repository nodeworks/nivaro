import { likeOp, physicalColumnNames } from '../db/dialect/ef.js'
import { db } from '../db/index.js'
import { rawRows } from '../db/raw-rows.js'
import { boolLit, dateDiff, limitN, nowUtc, sqlDialect, topN } from '../db/sql-dialect.js'
import type { User } from '../types.js'
import { excludeStartRows } from './instance-start.js'
import { sendRawMail } from './mail.js'
import { htmlToPdf } from './pdf-layout.js'

/**
 * Scheduled reports — render a PDF snapshot and email it.
 *
 * Runs AS THE REPORT'S CREATOR (same identity precedent as queue stat
 * snapshots and widget feeds): the creator configured the recipients knowing
 * what the report exposes.
 */

export interface ScheduledReport {
  id: number
  name: string
  report_type: 'collection' | 'queue' | 'ops_brief'
  collection: string | null
  queue_id: string | null
  filters: string | null
  fields: string | null
  recipients: string
  cron_schedule: string
  orientation: string
  row_limit: number
  is_active: boolean
  created_by: string | null
}

function parseArr<T>(raw: string | null): T[] {
  if (!raw) return []
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

function esc(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function reportShell(title: string, generatedFor: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, 'Segoe UI', Roboto, sans-serif; color: #1e293b; padding: 40px; }
    h1 { font-size: 20px; letter-spacing: -0.01em; }
    .meta { color: #64748b; font-size: 11px; margin-top: 4px; margin-bottom: 24px; }
    table { width: 100%; border-collapse: collapse; font-size: 11px; }
    th { text-align: left; padding: 6px 8px; border-bottom: 2px solid #0f172a; font-size: 10px;
         text-transform: uppercase; letter-spacing: 0.04em; color: #475569; }
    td { padding: 6px 8px; border-bottom: 1px solid #e2e8f0; }
    tr:nth-child(even) td { background: #f8fafc; }
    .stats { display: flex; gap: 16px; margin-bottom: 24px; }
    .stat { border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px 16px; }
    .stat b { display: block; font-size: 22px; }
    .stat span { font-size: 10px; color: #64748b; text-transform: uppercase; letter-spacing: 0.04em; }
  </style></head><body>
    <h1>${esc(title)}</h1>
    <p class="meta">Generated ${new Date().toLocaleString('en-US')} · ${esc(generatedFor)}</p>
    ${body}
  </body></html>`
}

async function renderCollectionReport(report: ScheduledReport): Promise<string> {
  const collection = report.collection
  if (!collection || !/^[a-zA-Z0-9_]+$/.test(collection) || collection.startsWith('nivaro_')) {
    throw new Error('Invalid collection')
  }
  // Physical columns only — nivaro_fields also carries alias fields (O2M/M2M)
  // that have no real column and would break the SELECT.
  const validCols = new Set(await physicalColumnNames(db, collection))
  const fields = parseArr<string>(report.fields).filter((f) => validCols.has(f))
  const cols = fields.length > 0 ? fields : [...validCols].slice(0, 8)

  let q = db(collection)
    .select(cols)
    .limit(Math.min(500, report.row_limit || 100))
  for (const f of parseArr<{ field: string; op: string; value?: unknown }>(report.filters)) {
    if (!validCols.has(f.field)) continue
    switch (f.op) {
      case 'eq':
        q = q.where(f.field, f.value as never)
        break
      case 'neq':
        q = q.whereNot(f.field, f.value as never)
        break
      case 'gt':
        q = q.where(f.field, '>', f.value as never)
        break
      case 'lt':
        q = q.where(f.field, '<', f.value as never)
        break
      case 'contains':
        q = q.where(f.field, likeOp(db), `%${String(f.value)}%`)
        break
      case 'null':
        q = q.whereNull(f.field)
        break
      case 'nnull':
        q = q.whereNotNull(f.field)
        break
    }
  }
  const rows = (await q) as Array<Record<string, unknown>>

  const header = cols.map((c) => `<th>${esc(c)}</th>`).join('')
  const body = rows
    .map((r) => `<tr>${cols.map((c) => `<td>${esc(r[c])}</td>`).join('')}</tr>`)
    .join('')
  return reportShell(
    report.name,
    `${collection} · ${rows.length} row(s)`,
    `<table><thead><tr>${header}</tr></thead><tbody>${body}</tbody></table>`
  )
}

/** Report filter ops → the items service's filter operators. */
const FILTER_OPS: Record<string, (v: unknown) => Record<string, unknown>> = {
  eq: (v) => ({ _eq: v }),
  neq: (v) => ({ _neq: v }),
  gt: (v) => ({ _gt: v }),
  lt: (v) => ({ _lt: v }),
  contains: (v) => ({ _contains: String(v) }),
  null: () => ({ _null: true }),
  nnull: () => ({ _nnull: true })
}

/**
 * The collection report read AS the schedule's creator through the items service (their
 * access, User Scopes, row filters and readable fields), for a creator who is not an
 * administrator. A field they may not read is left out of the columns and the filters.
 */
async function renderCollectionReportAs(report: ScheduledReport, runAs: User): Promise<string> {
  const collection = report.collection
  if (!collection || !/^[a-zA-Z0-9_]+$/.test(collection) || collection.startsWith('nivaro_')) {
    throw new Error('Invalid collection')
  }
  const { getAllowedFields } = await import('./permissions.js')
  const { readItems } = await import('./items.js')
  const readable = await getAllowedFields(runAs, 'read', collection)
  // null = every field (admin role); '*' in the list = every field too.
  const all = readable === null || readable.includes('*')
  const validCols = new Set(await physicalColumnNames(db, collection))
  const mayRead = (f: string) => validCols.has(f) && (all || !!readable?.includes(f))
  const fields = parseArr<string>(report.fields).filter(mayRead)
  const cols = fields.length > 0 ? fields : [...validCols].filter(mayRead).slice(0, 8)
  if (cols.length === 0) throw new Error('The report’s creator cannot read this collection')
  const and: Array<Record<string, unknown>> = []
  for (const f of parseArr<{ field: string; op: string; value?: unknown }>(report.filters)) {
    const op = FILTER_OPS[f.op]
    if (!op || !mayRead(f.field)) continue
    and.push({ [f.field]: op(f.value) })
  }
  const result = (await readItems(runAs, collection, {
    fields: cols,
    ...(and.length ? { filter: { _and: and } } : {}),
    limit: Math.min(500, report.row_limit || 100),
    count: false
  })) as { data?: Array<Record<string, unknown>> }
  const rows = result.data ?? []
  const header = cols.map((c) => `<th>${esc(c)}</th>`).join('')
  const body = rows
    .map((r) => `<tr>${cols.map((c) => `<td>${esc(r[c])}</td>`).join('')}</tr>`)
    .join('')
  return reportShell(
    report.name,
    `${collection} · ${rows.length} row(s)`,
    `<table><thead><tr>${header}</tr></thead><tbody>${body}</tbody></table>`
  )
}

async function renderQueueReport(
  report: ScheduledReport,
  runAs: User,
  runAsIsAdmin = true
): Promise<string> {
  const { fetchQueueItems } = await import('./queues.js')
  if (!report.queue_id) throw new Error('queue_id missing')
  const queue = await db('nivaro_queues').where({ id: report.queue_id }).first()
  if (!queue) throw new Error('Queue no longer exists')
  if (!runAsIsAdmin) {
    const { canUserReadQueue } = await import('./queue-access.js')
    if (!canUserReadQueue(queue, runAs, false))
      throw new Error('The report’s creator can no longer open this queue')
  }
  const res = await fetchQueueItems(report.queue_id, runAs, 'all', {})
  const items = (res.items ?? []) as unknown as Array<Record<string, unknown>>
  const stats = (res.stats ?? {}) as unknown as Record<string, unknown>

  const statHtml = `<div class="stats">${[
    ['Total', stats.total],
    ['Unowned', stats.unowned],
    ['SLA warning', stats.sla_warning],
    ['SLA breached', stats.sla_breached],
    ['At risk', stats.at_risk]
  ]
    .filter(([, v]) => v != null)
    .map(([label, v]) => `<div class="stat"><b>${esc(v)}</b><span>${esc(label)}</span></div>`)
    .join('')}</div>`

  const top = items.slice(0, Math.min(200, report.row_limit || 100))
  const rows = top
    .map(
      (i) =>
        `<tr><td>${esc(i.label)}</td><td>${esc(i.state ?? '')}</td><td>${esc(i.owner_names ?? (Array.isArray(i.owners) ? (i.owners as Array<{ email?: string }>).map((o) => o.email).join(', ') : ''))}</td><td>${esc(i.sla_status ?? '')}</td></tr>`
    )
    .join('')
  return reportShell(
    report.name,
    `Queue '${String(queue.name)}' · ${items.length} item(s)`,
    `${statHtml}<table><thead><tr><th>Item</th><th>State</th><th>Owners</th><th>SLA</th></tr></thead><tbody>${rows}</tbody></table>`
  )
}

// ─── AI ops brief ─────────────────────────────────────────────────────────────

/** Simple markdown → HTML for the brief body (headings, lists, bold, paras). */
function miniMarkdown(md: string): string {
  const lines = md.split('\n')
  const out: string[] = []
  let inList = false
  for (const raw of lines) {
    const line = raw.trimEnd()
    const inline = (t: string) => esc(t).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    if (/^#{1,3} /.test(line)) {
      if (inList) {
        out.push('</ul>')
        inList = false
      }
      out.push(`<h2>${inline(line.replace(/^#{1,3} /, ''))}</h2>`)
    } else if (/^[-*] /.test(line)) {
      if (!inList) {
        out.push('<ul>')
        inList = true
      }
      out.push(`<li>${inline(line.slice(2))}</li>`)
    } else if (line.trim() === '') {
      if (inList) {
        out.push('</ul>')
        inList = false
      }
    } else {
      if (inList) {
        out.push('</ul>')
        inList = false
      }
      out.push(`<p>${inline(line)}</p>`)
    }
  }
  if (inList) out.push('</ul>')
  return out.join('\n')
}

export async function gatherOpsFacts(): Promise<Record<string, unknown>> {
  const now = Date.now()
  const weekAgo = new Date(now - 7 * 86_400_000)
  const twoWeeksAgo = new Date(now - 14 * 86_400_000)

  const [thisWeek, lastWeek] = await Promise.all([
    // #1219: a pipeline start is history, not a transition.
    excludeStartRows(db('nivaro_workflow_history').where('timestamp', '>=', weekAgo)).count({
      n: '*'
    }),
    excludeStartRows(
      db('nivaro_workflow_history')
        .where('timestamp', '>=', twoWeeksAgo)
        .where('timestamp', '<', weekAgo)
    ).count({ n: '*' })
  ])

  // Latest queue snapshots vs 7 days ago
  const snapshots = (await db('nivaro_queue_stat_snapshots as s')
    .join('nivaro_queues as q', 'q.id', 's.queue_id')
    .where('s.snapshot_date', '>=', twoWeeksAgo)
    .orderBy('s.snapshot_date', 'desc')
    .select(
      'q.name',
      's.snapshot_date',
      's.total',
      's.unowned',
      's.sla_warning',
      's.sla_breached',
      's.at_risk'
    )
    .catch(() => [])) as Array<Record<string, unknown>>
  const latestByQueue = new Map<string, Record<string, unknown>>()
  const weekAgoByQueue = new Map<string, Record<string, unknown>>()
  for (const s of snapshots) {
    const name = String(s.name)
    if (!latestByQueue.has(name)) latestByQueue.set(name, s)
    const d = new Date(s.snapshot_date as string).getTime()
    if (!weekAgoByQueue.has(name) && d <= now - 6.5 * 86_400_000) weekAgoByQueue.set(name, s)
  }
  const queues = [...latestByQueue.entries()].map(([name, cur]) => ({
    name,
    now: {
      total: Number(cur.total),
      unowned: Number(cur.unowned),
      sla_breached: Number(cur.sla_breached),
      at_risk: Number(cur.at_risk)
    },
    week_ago: weekAgoByQueue.has(name)
      ? {
          total: Number(weekAgoByQueue.get(name)?.total),
          sla_breached: Number(weekAgoByQueue.get(name)?.sla_breached)
        }
      : null
  }))

  // Predictively stuck: non-terminal instances whose age > P80 for their state
  let stuck: Array<Record<string, unknown>> = []
  try {
    const { getStateDurationStats } = await import('./predictive-sla.js')
    const stats = await getStateDurationStats()
    const entered =
      sqlDialect(db) === 'mssql'
        ? `CROSS APPLY (
        SELECT MAX(timestamp) AS entered_at FROM nivaro_workflow_history
        WHERE instance = wi.id AND to_state = wi.current_state
      ) h`
        : `JOIN (
        SELECT instance, to_state, MAX(timestamp) AS entered_at FROM nivaro_workflow_history
        GROUP BY instance, to_state
      ) h ON h.instance = wi.id AND h.to_state = wi.current_state`
    const rows = rawRows<Record<string, unknown>>(
      await db.raw(`
      SELECT ${topN(db, 200)}wi.collection, wi.item, wi.current_state, s.label AS state_label,
             ${dateDiff(db, 'hour', 'h.entered_at', nowUtc(db))} AS age_hours
      FROM nivaro_workflow_instances wi
      JOIN nivaro_workflow_states s ON s.id = wi.current_state
      ${entered}
      WHERE s.is_terminal = ${boolLit(db, false)} AND h.entered_at IS NOT NULL
      ORDER BY age_hours DESC${limitN(db, 200)}
    `)
    )
    stuck = rows
      .filter((r) => {
        const st = stats.get(String(r.current_state))
        return st && st.n >= 30 && Number(r.age_hours) > st.p80
      })
      .slice(0, 8)
      .map((r) => ({
        record: `${String(r.collection)}/${String(r.item)}`,
        state: String(r.state_label),
        age_hours: Number(r.age_hours)
      }))
  } catch {
    stuck = []
  }

  const [issuesRow] = await db('nivaro_issues')
    .where('created_at', '>=', weekAgo)
    .count({ n: '*' })
    .catch(() => [{ n: 0 }])

  return {
    period: 'last 7 days',
    workflow_transitions: {
      this_week: Number(thisWeek[0]?.n ?? 0),
      prior_week: Number(lastWeek[0]?.n ?? 0)
    },
    queues,
    predictively_stuck_records: stuck,
    new_issues: Number((issuesRow as { n?: number })?.n ?? 0)
  }
}

async function renderOpsBrief(report: ScheduledReport): Promise<string> {
  const { getAiClient, getAiModelSettings } = await import('./ai-client.js')
  const client = await getAiClient()
  const facts = await gatherOpsFacts()

  let body: string
  if (client) {
    const { model } = await getAiModelSettings()
    const response = await client.messages.create({
      model,
      max_tokens: 900,
      messages: [
        {
          role: 'user',
          content: `You are writing the weekly operations brief for a work-management platform. Using ONLY these facts, write a concise executive brief in markdown (## headings, - bullets, **bold** for numbers). Lead with the headline trend, then queue health, then the stuck records that need attention (name them), then issues. No preamble, no invented numbers.\n\nFACTS:\n${JSON.stringify(facts, null, 2)}`
        }
      ]
    })
    body = response.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .filter(Boolean)
      .join('\n')
  } else {
    body = `## Ops summary (AI not configured — raw facts)\n\n${'```'}\n${JSON.stringify(facts, null, 2)}\n${'```'}`
  }

  return reportShell(report.name, 'AI weekly operations brief', miniMarkdown(body))
}

/**
 * The addresses (of those given) a person who is not an administrator may NOT send a report to:
 * anyone but themselves and people they can read in the directory, judged as them.
 */
export async function unseenRecipients(user: User, list: unknown[]): Promise<string[]> {
  const wanted = [...new Set(list.map((r) => String(r).trim().toLowerCase()).filter(Boolean))]
  const own = String(user.email ?? '').toLowerCase()
  const others = wanted.filter((e) => e !== own)
  if (others.length === 0) return []
  let seen = new Set<string>()
  try {
    const { readItems } = await import('./items.js')
    const res = (await readItems(user, 'nivaro_users', {
      fields: ['id', 'email'],
      filter: { email: { _in: others } },
      limit: others.length + 1,
      count: false
    })) as { data?: Array<{ email?: string | null }> }
    seen = new Set((res.data ?? []).map((u) => String(u.email ?? '').toLowerCase()))
  } catch {
    // The directory is closed to them: only their own address.
  }
  return others.filter((e) => !seen.has(e))
}

/** Stops a schedule that may no longer run, with the reason on its last status. */
async function pauseSchedule(report: ScheduledReport, reason: string): Promise<void> {
  await db('nivaro_scheduled_reports')
    .where({ id: report.id })
    .update({
      is_active: false,
      last_run_at: new Date(),
      last_run_status: `paused: ${reason}`.slice(0, 450),
      updated_at: new Date()
    })
}

export async function runScheduledReport(
  report: ScheduledReport
): Promise<{ sent: number; error?: string }> {
  const recipients = parseArr<string>(report.recipients).filter((r) => /.+@.+\..+/.test(r))
  if (recipients.length === 0) return { sent: 0, error: 'No valid recipients' }

  const creator = report.created_by
    ? ((await db('nivaro_users').where({ id: report.created_by }).first()) as User | undefined)
    : undefined
  if (!creator) return { sent: 0, error: 'Report creator no longer exists' }

  // A schedule made by someone who is not an administrator now (a holder of "Schedule
  // reports", or an administrator since demoted) reads its rows as that person: their access,
  // User Scopes and readable fields. The operations brief is administrators' only.
  const { isActiveAdmin } = await import('../middleware/authenticate.js')
  const creatorIsAdmin = await isActiveAdmin(String(creator.id))
  if (!creatorIsAdmin && report.report_type === 'ops_brief')
    return { sent: 0, error: 'Only an administrator’s schedule may send the operations brief' }
  if (!creatorIsAdmin) {
    // A creator who cannot sign in (suspended, inactive, redacted) sends nothing more.
    const c = creator as User & { status?: string | null; is_redacted?: unknown }
    if ((c.status && c.status !== 'active') || c.is_redacted === true || c.is_redacted === 1) {
      const reason = 'its creator is no longer active'
      await pauseSchedule(report, reason)
      return { sent: 0, error: `Paused: ${reason}` }
    }
    // Judged again at every run: the creator must still hold "Schedule reports" and may still
    // send only to people they can see. Otherwise the schedule pauses with the reason.
    const { hasPermission } = await import('./special-permissions.js')
    const { REPORTS_SCHEDULE } = await import('./core-permissions/admin-abilities.js')
    if (!(await hasPermission(creator, REPORTS_SCHEDULE).catch(() => false))) {
      const reason = 'its creator no longer may schedule reports'
      await pauseSchedule(report, reason)
      return { sent: 0, error: `Paused: ${reason}` }
    }
    const unknown = await unseenRecipients(creator, recipients)
    if (unknown.length) {
      const reason = `its creator cannot see ${unknown.slice(0, 3).join(', ')}`
      await pauseSchedule(report, reason)
      return { sent: 0, error: `Paused: ${reason}` }
    }
  }

  const html =
    report.report_type === 'queue'
      ? await renderQueueReport(report, creator, creatorIsAdmin)
      : report.report_type === 'ops_brief'
        ? await renderOpsBrief(report)
        : creatorIsAdmin
          ? await renderCollectionReport(report)
          : await renderCollectionReportAs(report, creator)

  const pdf = await htmlToPdf(html, {
    format: 'A4',
    landscape: report.orientation === 'landscape'
  })
  const stamp = new Date().toISOString().slice(0, 10)
  const safeName = report.name.replace(/[^a-zA-Z0-9_-]/g, '_')

  await sendRawMail({
    to: recipients,
    subject: `${report.name} — ${stamp}`,
    category: 'reports',
    html: `<p>Attached: <strong>${esc(report.name)}</strong>, generated ${new Date().toLocaleString('en-US')}.</p>`,
    attachments: [
      { filename: `${safeName}-${stamp}.pdf`, content: pdf, contentType: 'application/pdf' }
    ]
  })

  await db('nivaro_scheduled_reports')
    .where({ id: report.id })
    .update({
      last_run_at: new Date(),
      last_run_status: `sent to ${recipients.length} recipient(s)`,
      updated_at: new Date()
    })
  return { sent: recipients.length }
}
