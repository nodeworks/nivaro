import type { HubField, HubRoute } from './catalog.js'

/**
 * Catalog entries for live costs and estimates (Task 44a): the estimate reads in
 * routes/hub-providers.ts and routes/hub-placement.ts, the live figures, budgets and the Hub-wide
 * auto-approve limit. Kept beside catalog.ts so its list stays one spread line.
 */

const s = (description: string, extra: Partial<HubField> = {}): HubField => ({
  type: 'string',
  description,
  ...extra
})
const n = (description: string, extra: Partial<HubField> = {}): HubField => ({
  type: 'integer',
  description,
  ...extra
})
const o = (description: string): HubField => ({ type: 'object', description })
const b = (description: string): HubField => ({ type: 'boolean', description })
const list = (items: HubField['items'], description: string): HubField => ({
  type: 'array',
  items,
  description
})

const r = (
  method: HubRoute['method'],
  path: string,
  auth: HubRoute['auth'],
  access: HubRoute['access'],
  summary: string,
  extra: Partial<HubRoute> = {}
): HubRoute => ({ method, path, group: 'Costs', auth, access, summary, ...extra })

const ESTIMATE_NOTE =
  'A read: no plan is saved and no audit row is written; works during maintenance. Amounts are in cents, list prices, with basis, confidence, lines and the price date. An unknown price answers confidence unknown ("No estimate"), never an error.'

export const COST_ROUTES: HubRoute[] = [
  r('POST', '/providers/estimate', 'owner', 'plan', 'Estimate one provider resource', {
    notes: `${ESTIMATE_NOTE} Judged like a plan (the app's allowed connections, shared scope admins only). Tax and discount are separate lines.`,
    body: {
      connection_id: n('The connection', { required: true }),
      type: s('The resource type key (required without resource_id)'),
      desired: o('The form’s field values (secrets are never needed)'),
      resource_id: n('An existing managed resource (answers before → after)'),
      app_id: n('The app (scope app)'),
      environment_id: n('The environment of the app'),
      egress_gb_month: n('Expected data out, GB a month (absent = what the Hub measured)'),
      delete: b('Estimate deleting resource_id (the saving)')
    }
  }),
  r(
    'POST',
    '/environments/:envId/stack/estimate',
    'owner',
    'plan',
    'Estimate an environment’s Docker stack at the chargeback rates',
    {
      notes: `${ESTIMATE_NOTE} Answers {before, after, deltaMonthlyCents}.`,
      body: {
        size: s('small, medium or large', { enum: ['small', 'medium', 'large'] }),
        replicas: o('{role: count} laid over the size template'),
        settings: o('The stack settings form (does not change the figure today)')
      }
    }
  ),
  r('POST', '/apps/create/estimate', 'admin', 'plan', 'Estimate a new app before creating it', {
    notes: `${ESTIMATE_NOTE} Takes the Create app body; answers per environment its stack and provider parts.`,
    body: {
      target: o('As for /apps/create'),
      environments: list('object', 'As for /apps/create')
    }
  }),
  r('GET', '/costs/live', 'owner', 'read', 'Run-rate now, month to date, forecast and billed', {
    notes:
      'Owners see their own apps only. Billed comes from provider cost feeds through the last date a provider reported; the gap is the billed amount against the estimate over the same days.',
    query: {
      app_id: s('Only this app'),
      environment_id: s('Only this environment')
    }
  }),
  r('GET', '/apps/:id/cost-budget', 'owner', 'read', 'An app’s monthly budget'),
  r('PUT', '/apps/:id/cost-budget', 'admin', 'write', 'Set an app’s monthly budget', {
    notes:
      'Alerts go out once per threshold per month and kind (forecast or month so far), the highest only when several are crossed at once; at the highest threshold an on-call page follows when page_on_top is set. auto_approve_under_cents overrides the Hub-wide limit for this app (null = the Hub-wide one). The alert fields are written only when sent.',
    body: {
      monthly_cents: n('Monthly budget in cents (0 = none)', { required: true }),
      auto_approve_under_cents: n('Owner changes under this skip approval (null = Hub-wide)'),
      alerts: s('Which alerts this budget sends (default forecast)', {
        enum: ['off', 'forecast', 'actual', 'both']
      }),
      thresholds: list('integer', '1 to 4 percentages of the budget, 10–500 (default 80, 100)'),
      page_on_top: b('Page the app’s on-call rota at the highest threshold')
    }
  }),
  r('GET', '/costs/forecast', 'owner', 'read', 'Month-end cost forecast', {
    notes:
      'Billed where the provider cost feeds report (through each connection’s newest day), the run-rate after it, and the run-rate of what still runs for the rest of the month — billed spend with nothing running behind it (a one-off charge, a deleted resource) is never projected (notProjectedCents). By-account rows are for administrators only. Totals and rows by app (with budget %), environment, department, provider and connection; each with basis billed | mixed | estimate and confidence high | medium | low. Owners see their own apps only; unassigned and shared spend is for administrators.',
    query: { app_id: s('Only this app') }
  }),
  r('GET', '/costs/anomalies', 'owner', 'read', 'Unusual costs', {
    notes:
      'Daily anomalies per managed resource and per app: the day against the higher of its 7-day and same-weekday baseline, flagged at $5 a day and 1.5 × above it, or new spend; each with a plain explanation. Owners see their own apps only.',
    query: {
      app_id: s('Only this app'),
      status: s('active (open + snoozed, default), open, dismissed, snoozed, ended or all', {
        enum: ['active', 'open', 'dismissed', 'snoozed', 'ended', 'all']
      })
    }
  }),
  r('POST', '/costs/anomalies/:id/dismiss', 'owner', 'write', 'Dismiss an unusual cost', {
    notes:
      'Administrators, or owners of the anomaly’s app. A dismissed anomaly comes back only when the day doubles. Logged.',
    body: { note: s('Why (required)', { required: true }) }
  }),
  r('POST', '/costs/anomalies/:id/snooze', 'owner', 'write', 'Snooze an unusual cost', {
    notes: 'No new anomaly for the same resource or app until the snooze ends. Logged.',
    body: {
      days: n('1–90 (app owners 1–14: their snooze quiets the administrators’ notices too)', {
        required: true
      }),
      note: s('Why (required)', { required: true })
    }
  }),
  r('POST', '/costs/anomalies/:id/reopen', 'owner', 'write', 'Reopen an unusual cost', {
    notes: 'Logged.',
    body: { note: s('Why (optional)') }
  }),
  r('POST', '/costs/anomalies/check', 'admin', 'write', 'Check for unusual costs now', {
    notes:
      'Runs the daily check (yesterday, UTC) now; one run at a time (409 RUNNING). Reads only the Hub’s own figures, never a provider.'
  }),
  r('GET', '/costs/alerts', 'owner', 'read', 'Budget alerts sent', {
    notes: 'One row per threshold, kind and month; paged = an on-call page went out.',
    query: { app_id: s('Only this app'), month: s('YYYY-MM (default this month)') }
  }),
  r('GET', '/costs/outside', 'admin', 'read', 'Outside spend billed by provider cost feeds', {
    notes:
      'Task 34: what provider connections with a cost feed billed, per app (by managed resource, then the nivaro-hub:app tag), shared resources and unassigned, per provider: month to date and each of the last 12 calendar months, in cents per currency. Also each feed’s newest billed day and its last read.'
  }),
  r('GET', '/costs/settings', 'owner', 'read', 'The Hub-wide auto-approve limit'),
  r('PUT', '/costs/settings', 'admin', 'write', 'Set the Hub-wide auto-approve limit', {
    notes:
      'An owner’s costed change whose monthly increase and one-time total are both under it runs without approval; 0 = every costed change waits. An unknown estimate never auto-approves.',
    body: { cost_auto_approve_under_cents: n('Cents (0 = never auto-approve)') }
  })
]
