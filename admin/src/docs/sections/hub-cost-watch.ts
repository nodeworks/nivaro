import type { DocSection } from '../types.js'

// Cost watch (Hub program 2, idea 16, migration 592). Facts are from the code:
// api/src/services/hub/providers/{cost-watch-math,cost-forecast,cost-budget-alerts,cost-anomalies}.ts,
// routes/hub-cost-watch.ts, admin/src/pages/hub/costs/CostWatch.tsx.

export const hubCostWatchDocs: DocSection = {
  id: 'hub-cost-watch',
  label: 'Cost forecasts, unusual costs and budget alerts',
  content: [
    {
      type: 'h1',
      id: 'hub-cost-watch',
      text: 'Cost forecasts, unusual costs and budget alerts — Hub mode only'
    },
    {
      type: 'p',
      text: 'On top of the live costs, the Hub forecasts each month’s end from what the providers billed and what runs now, flags a day that cost much more than usual, and tells people — and, when a budget asks for it, pages on-call — when a budget is passed. All of it reads the Hub’s own figures (the run-rate and the provider cost feeds); nothing here calls a provider.'
    },
    { type: 'h2', id: 'hub-cost-watch-forecast', text: 'Month-end forecast' },
    {
      type: 'p',
      text: 'Costs → Now → **Month-end forecast** shows four figures and a list you can read by app, environment, department, provider or account (connection).'
    },
    {
      type: 'table',
      head: ['Figure', 'What it is'],
      rows: [
        [
          'Billed so far',
          'What the provider cost feeds billed this month, through each account’s newest reported day.'
        ],
        [
          'Estimated since',
          'The Hub’s run-rate estimate for the days the providers have not billed yet (the whole month for anything with no bill).'
        ],
        [
          'Rest of the month',
          'What still runs now, for the rest of the month. Billed spend with nothing running behind it — a one-off charge, a monthly fee, an unmanaged or deleted resource — counts to date only and is never repeated, so a lump on the 1st cannot push the forecast (or a budget alert) over.'
        ],
        ['Forecast, month end', 'Billed + estimated + the rest.']
      ]
    },
    {
      type: 'ul',
      items: [
        '**Based on**: *Billed* (nothing estimated so far), *Billed + estimate* or *Estimate*.',
        '**How sure**: *Sure* when most of the month so far is billed (or priced exactly by the Hub’s own rates) and a quarter of the month is gone; *Fairly sure* when it rests on list prices, usage that varies or billed spend whose future the Hub cannot see; *Rough* early in the month or when nothing prices it. A group is as sure as the least sure part that carries a fifth or more of it.',
        'Owners see their own apps; spend not tied to an app is shown to administrators only. Billed rows in another currency than the chargeback currency are left out and counted.',
        'Budget alerts, the per-app budget bar, the app page’s **Costs this month** card and the weekly digest all use this forecast.'
      ]
    },
    { type: 'h2', id: 'hub-cost-watch-anomalies', text: 'Unusual costs' },
    {
      type: 'p',
      text: 'Every morning (06:40 UTC, after the provider cost feed) the Hub looks at yesterday’s cost of every managed resource and every app. A resource the cost feed reports is judged on its bill (on the account’s newest billed day, at most three days back); anything else on the run-rate. An app’s day is the sum of its parts.'
    },
    {
      type: 'ul',
      items: [
        'The usual day is the higher of the last 7 days’ average and the same weekday one and two weeks back, so a weekly peak is not flagged.',
        'A **spike** is a day at least 1.5 × the usual and at least $5 above it. **New spend** is $5 or more a day where there was under $1 before. A smaller change is never flagged.',
        'Each one says what happened in a sentence, for example “RDS nvr-east-db up 342% since Tuesday 17 November (about $52.10 a day, usually $11.80): most of it is RDS storage (+$38.40 a day); after a Hub change on Tuesday 17 November: Allocated storage 100 GB → 220 GB”. The driver is the billed service that rose most, a Hub change applied to that resource, or — for an app — the part that rose most.',
        'The app’s owners and the Hub’s administrators get one notice per app per morning; shared and unassigned spend goes to administrators. The notify routes get `cost.anomaly` (pick **Unusual cost** on a route).',
        'A spike that carries on updates the same entry and tells nobody again. **Dismiss** (with a note) keeps it quiet unless the day doubles; **Snooze** (with a note, 3 days to 3 months; an app owner two weeks at most, since it quiets the administrators’ notices too) stops new entries for that resource or app until it ends; **Reopen** brings it back. Owners may decide on their own apps; every decision is in the Hub audit. An entry ends by itself when its day is back to normal, when its snooze is over and the day is normal, or when nothing could judge it for a week (a feed that stopped). Two people deciding at once: the second gets 409 CHANGED.',
        'Administrators can run the check now (**Check now**).'
      ]
    },
    { type: 'h2', id: 'hub-cost-watch-budgets', text: 'Budget alerts' },
    {
      type: 'p',
      text: 'In an app’s budget editor (Costs → Now → the pencil) an administrator chooses what the budget tells people about:'
    },
    {
      type: 'table',
      head: ['Setting', 'Meaning'],
      rows: [
        [
          'Tell people when',
          '*Forecast* (the default: the month-end forecast passes a percentage), *Spent* (the month so far passes it), *Both* or *Off*.'
        ],
        ['At', 'Up to four percentages of the budget, 10 to 500 (default 80, 100).'],
        [
          'Page on-call at the top',
          'At the highest percentage, also page the app’s on-call rota (Hub → On-call). No rota = the notice alone.'
        ]
      ]
    },
    {
      type: 'ul',
      items: [
        'Checked every 15 minutes with the run-rate. Each percentage tells people once a month per kind; when several are passed at once only the highest is sent (the lower ones are counted as sent). On-call is paged at most once per app and month, whichever kind reaches the top first.',
        'The app’s owners and administrators get a notice; the notify routes get `cost.over_budget` (critical at 100 % or the top percentage).',
        'The fleet strip shows a cost badge while an app’s forecast or month so far is at or over its budget, or an unusual cost is open.'
      ]
    },
    { type: 'h2', id: 'hub-cost-watch-api', text: 'API' },
    {
      type: 'table',
      head: ['Route', 'What it does'],
      rows: [
        [
          '`GET /api/hub/costs/forecast?app_id=`',
          'Month-end forecast: `totals` and `byApp` (with `budgetCents`, `forecastPct`, `actualPct`), `byEnvironment`, `byDepartment`, `byProvider`, `byConnection` (administrators only); each with `basis` and `confidence`; `notProjectedCents` = billed spend not repeated. Owners: their apps.'
        ],
        [
          '`GET /api/hub/costs/anomalies?app_id=&status=`',
          '`active` (open + snoozed, default), `open`, `dismissed`, `snoozed`, `ended`, `all`.'
        ],
        [
          '`POST /api/hub/costs/anomalies/:id/dismiss | snooze | reopen`',
          '`{note}` / `{note, days}` / `{note?}` — administrators, or owners of the app. 409 ALREADY when it already is.'
        ],
        [
          '`POST /api/hub/costs/anomalies/check`',
          'Administrators: run the morning check now (409 RUNNING while one runs).'
        ],
        [
          '`GET /api/hub/costs/alerts?app_id=&month=YYYY-MM`',
          'Budget alerts sent: kind, percentage, amount, whether a page went out.'
        ],
        [
          '`PUT /api/hub/apps/:id/cost-budget`',
          'Also takes `alerts` (off | forecast | actual | both), `thresholds` ([80, 100, 120]) and `page_on_top`; left out = unchanged.'
        ]
      ]
    }
  ]
}
