import { insertReturningId } from '../../../db/dialect/ef.js'
import { db } from '../../../db/index.js'
import { deliverHubNotice, hubEventRecipients } from '../notify-events.js'
import { costForecast } from './cost-forecast.js'
import { money, thresholdsToSend } from './cost-watch-math.js'
import {
  type BudgetPage,
  COST_BUDGETS,
  type CostBudget,
  costsLiveDeps,
  listBudgets,
  type OverBudgetNotice
} from './estimate.js'

/**
 * Hub cost watch (idea 16): budget breach alerts, checked after every run-rate tick (every 15
 * minutes, Hub only, where crons tick) through `checkBudgets` in costs-live.ts.
 *
 *  - Each budget chooses what alerts (`alerts`: off | forecast | actual | both; default forecast,
 *    the 585 behaviour) and at which percentages (`thresholds`, default 80, 100). The forecast is
 *    the cost-forecast.ts month end (billed where the providers report, the run-rate after); the
 *    "actual" figure is its month to date.
 *  - Once per threshold per month and kind: a nivaro_hub_cost_alerts row is CLAIMED (unique app +
 *    month + kind + pct) before anyone is told, so two ticks or two leaders never both send.
 *    Several thresholds crossed at once send the highest and claim the rest quietly.
 *  - Delivery: the in-app notice (Hub administrators + the app's owners), `cost.over_budget`
 *    through the notify routes, and — only at the budget's highest threshold, only when the budget
 *    says `page_on_top` — an on-call page (kind `cost_budget`) through the app's rota. No rota =
 *    the notice alone. A failed delivery keeps the claim: one alert per threshold, never a storm.
 *  - Every check writes forecast_pct / actual_pct / checked_at on the budget (the fleet strip
 *    badge and the app's cost card read them).
 */

export const COST_ALERTS = 'nivaro_hub_cost_alerts'

export interface SentAlert {
  id: number
  app_id: number
  month: string
  kind: 'forecast' | 'actual'
  pct: number
  value_cents: number
  budget_cents: number
  currency: string
  paged: boolean
  page_id: number | null
  sent_at: string | null
}

const iso = (v: unknown): string | null => {
  if (v == null || v === '') return null
  const d = v instanceof Date ? v : new Date(String(v))
  return Number.isFinite(d.getTime()) ? d.toISOString() : null
}

function alertOf(r: Record<string, unknown>): SentAlert {
  return {
    id: Number(r.id),
    app_id: Number(r.app_id),
    month: String(r.month),
    kind: r.kind === 'actual' ? 'actual' : 'forecast',
    pct: Number(r.pct) || 0,
    value_cents: Number(r.value_cents) || 0,
    budget_cents: Number(r.budget_cents) || 0,
    currency: String(r.currency ?? 'USD'),
    paged: r.paged === true || Number(r.paged) === 1,
    page_id: r.page_id == null ? null : Number(r.page_id),
    sent_at: iso(r.sent_at)
  }
}

/** The alerts sent for these apps (null = every app) in a month, newest first. */
export async function listSentAlerts(appIds: number[] | null, month: string): Promise<SentAlert[]> {
  try {
    const q = db(COST_ALERTS).where({ month }).orderBy('id', 'desc').limit(500)
    if (appIds) q.whereIn('app_id', appIds.length ? appIds : [-1])
    return ((await q.select('*')) as Array<Record<string, unknown>>).map(alertOf)
  } catch {
    return []
  }
}

/** Claims one threshold (the unique row); false = it was already claimed. */
async function claim(row: Omit<SentAlert, 'id' | 'sent_at'>, now: Date): Promise<number | null> {
  try {
    const id = Number(await insertReturningId(db, COST_ALERTS, { ...row, sent_at: now }))
    return Number.isFinite(id) ? id : null
  } catch {
    // The unique (app, month, kind, pct) row exists: someone already sent it.
    return null
  }
}

async function defaultOverBudget(p: OverBudgetNotice): Promise<void> {
  const actual = p.kind === 'actual'
  const value = actual ? (p.actualCents ?? 0) : p.forecastCents
  const subject = actual
    ? `${p.appKey}: spent ${p.pct}% of its budget`
    : `${p.appKey}: forecast at ${p.pct}% of its budget`
  const message = actual
    ? `Spent so far this month: ${money(value, p.currency)} of a ${money(p.budgetCents, p.currency)} budget (${p.month}). The month-end forecast is ${money(p.forecastCents, p.currency)}.`
    : `This month's forecast is ${money(p.forecastCents, p.currency)} against a budget of ${money(p.budgetCents, p.currency)} (${p.month}).`
  await deliverHubNotice(await hubEventRecipients(p.appId), {
    subject,
    message,
    path: `/hub/costs?app=${p.appId}`,
    source: { kind: 'hub-cost-budget', label: p.appKey, id: p.appId },
    why: 'You are a Hub administrator or an owner of this app.'
  })
  // The app's and the Hub's notify routes for this event (Slack, Teams, email, SMS…).
  const { notifyHub } = await import('./notify.js')
  void notifyHub('cost.over_budget', {
    appId: p.appId,
    title: subject,
    body: message,
    link: `/hub/costs?app=${p.appId}`,
    severity: p.top || p.pct >= 100 ? 'critical' : 'warning',
    // The forecast keeps 585's key, so a provider thread started before carries on.
    dedupKey: actual
      ? `cost:${p.appId}:${p.month}:actual:${p.pct}`
      : `cost:${p.appId}:${p.month}:${p.pct}`
  })
}

async function defaultPage(p: BudgetPage): Promise<{ page_id: number } | null> {
  const { openPage } = await import('../incident/paging.js')
  const out = await openPage({
    app_id: p.appId,
    kind: 'cost_budget',
    severity: null,
    subject: p.subject,
    message: p.message,
    path: p.path
  })
  return out ? { page_id: out.page_id } : null
}

/** The last check's figures on the budget row (skipped before migration 592). */
async function writeStatus(appId: number, forecastPct: number, actualPct: number, now: Date) {
  try {
    await db(COST_BUDGETS)
      .where({ app_id: appId })
      .update({ forecast_pct: forecastPct, actual_pct: actualPct, checked_at: now })
  } catch {
    /* behind migration 592: no status kept */
  }
}

async function appKeys(ids: number[]): Promise<Map<number, string>> {
  if (!ids.length) return new Map()
  return new Map(
    (
      (await db('nivaro_hub_apps').whereIn('id', ids).select('id', 'key', 'name')) as Array<
        Record<string, unknown>
      >
    ).map((a) => [Number(a.id), String(a.name || a.key)])
  )
}

/** Checks every budget; answers how many alerts went out. Never throws for one budget. */
export async function checkBudgetAlerts(now: Date): Promise<number> {
  const budgets = (await listBudgets()).filter((b) => b.monthly_cents > 0)
  if (!budgets.length) return 0
  if (!(await db.schema.hasTable(COST_ALERTS))) return 0
  const month = now.toISOString().slice(0, 7)
  const forecast = await costForecast({ appIds: budgets.map((b) => b.app_id) }, now)
  const byApp = new Map(forecast.byApp.map((r) => [r.key, r]))
  const sent = await listSentAlerts(
    budgets.map((b) => b.app_id),
    month
  )
  const keys = await appKeys(budgets.map((b) => b.app_id))
  let out = 0
  for (const b of budgets) {
    const row = byApp.get(String(b.app_id))
    const forecastCents = row?.forecastCents ?? 0
    const actualCents = row?.monthToDateCents ?? 0
    await writeStatus(
      b.app_id,
      Math.round((forecastCents / b.monthly_cents) * 100),
      Math.round((actualCents / b.monthly_cents) * 100),
      now
    )
    try {
      out += await alertOne(
        b,
        { forecastCents, actualCents },
        sent,
        keys,
        forecast.currency,
        month,
        now
      )
    } catch {
      /* one budget's trouble never stops the others; the next tick tries again */
    }
  }
  return out
}

async function alertOne(
  b: CostBudget,
  fig: { forecastCents: number; actualCents: number },
  sent: SentAlert[],
  keys: Map<number, string>,
  currency: string,
  month: string,
  now: Date
): Promise<number> {
  if (b.alerts === 'off') return 0
  const kinds: Array<'forecast' | 'actual'> =
    b.alerts === 'both' ? ['actual', 'forecast'] : [b.alerts === 'actual' ? 'actual' : 'forecast']
  const top = Math.max(...b.thresholds)
  // One on-call page per app and month, whichever kind (forecast or spent) reaches the top first.
  let paged = sent.some((s) => s.app_id === b.app_id && s.paged)
  let n = 0
  for (const kind of kinds) {
    const value = kind === 'actual' ? fig.actualCents : fig.forecastCents
    const already = new Set(
      sent.filter((s) => s.app_id === b.app_id && s.kind === kind).map((s) => s.pct)
    )
    const decision = thresholdsToSend(value, b.monthly_cents, b.thresholds, already)
    if (!decision.claim.length) continue
    let sendId: number | null = null
    for (const pct of decision.claim) {
      const id = await claim(
        {
          app_id: b.app_id,
          month,
          kind,
          pct,
          value_cents: value,
          budget_cents: b.monthly_cents,
          currency,
          paged: false,
          page_id: null
        },
        now
      )
      if (pct === decision.send) sendId = id
    }
    if (decision.send == null || sendId == null) continue
    if (kind === 'forecast')
      await db(COST_BUDGETS)
        .where({ app_id: b.app_id })
        .update({ last_alert_month: month, last_alert_pct: decision.send })
        .catch(() => {})
    const appKey = keys.get(b.app_id) ?? `app ${b.app_id}`
    const isTop = decision.send === top
    const notice: OverBudgetNotice = {
      appId: b.app_id,
      appKey,
      pct: decision.send,
      forecastCents: fig.forecastCents,
      actualCents: fig.actualCents,
      budgetCents: b.monthly_cents,
      currency,
      month,
      kind,
      top: isTop
    }
    try {
      await (costsLiveDeps().notifyOverBudget ?? defaultOverBudget)(notice)
    } catch {
      /* the threshold stays claimed */
    }
    if (isTop && b.page_on_top && !paged) {
      try {
        const page = await (costsLiveDeps().pageOverBudget ?? defaultPage)({
          appId: b.app_id,
          subject: `${appKey}: ${kind === 'actual' ? 'spending' : 'the forecast'} passed ${decision.send}% of its budget`,
          message:
            kind === 'actual'
              ? `${money(fig.actualCents, currency)} spent this month against a budget of ${money(b.monthly_cents, currency)}.`
              : `The month-end forecast is ${money(fig.forecastCents, currency)} against a budget of ${money(b.monthly_cents, currency)}.`,
          path: `/hub/costs?app=${b.app_id}`
        })
        paged = true
        if (page)
          await db(COST_ALERTS).where({ id: sendId }).update({ paged: true, page_id: page.page_id })
      } catch {
        /* the notice went out; the page tries again only with the next threshold */
      }
    }
    n++
  }
  return n
}
