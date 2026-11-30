import type { DocSection } from '../types.js'

// Cheaper location machines (Hub program 2, idea 12, migration 596). Facts are from the code:
// api/src/services/hub/location/{spot,spot-watch,spot-price,rightsize,rightsize-math,resize,
// machine-replace,machine-run}.ts, routes/hub-location-cost.ts,
// admin/src/pages/hub/locations/LocationCost.tsx.

export const hubLocationCostDocs: DocSection = {
  id: 'hub-location-cost',
  label: 'Spot machines and right-sizing',
  content: [
    {
      type: 'h1',
      id: 'hub-location-cost',
      text: 'Spot machines and right-sizing for deploy locations — Hub mode only'
    },
    {
      type: 'p',
      text: 'An AWS deploy location can run its machine on **spot** capacity, usually far below the on-demand price, as long as it carries no production. The Hub also reads how hard each location’s machine and shared database work and suggests a smaller, larger or Arm (Graviton) type. Both live on the location’s page in the **Cheaper machine** card; Costs → Now lists the locations with something to look at.'
    },
    { type: 'h2', id: 'hub-location-cost-spot', text: 'Spot machines' },
    {
      type: 'p',
      text: 'Tick **Spot machine, for non-production only** when adding a location. The plan shows the expected saving: the type’s on-demand list price against today’s spot price (the newest price in each zone of the region, averaged). The spot price moves; it never goes above the on-demand price.'
    },
    {
      type: 'ul',
      items: [
        'The machine is a **persistent** spot request that **stops** when AWS takes the capacity back. A stopped machine keeps its disk, its address and its agent’s certificate, and AWS starts the same machine again when capacity returns — nobody has to do anything.',
        'Every 5 minutes the Hub checks each spot machine. When AWS stopped it, the location reads **degraded**, and the owners of every app on it and the Hub administrators are told once; when it runs again they are told it is back.',
        '**New machine** (Retry machine) gets the apps back sooner. The Hub makes a new machine with this release’s agent and proves it first — pinned and enrolled like a new location’s, on its own address, while the old machine keeps serving — then moves the location’s address to it, removes the old machine and makes sure it is gone (terminated, or stopped with its spot request cancelled; otherwise it stops before putting any stack on the new one, so two copies never write one database), and applies every stack again, waiting for each. Recovery (the window, freezes, open incidents and a suspension do not hold it back) is decided from the machine as AWS has it at that moment: only a spot machine AWS stopped or took away counts. Anything kept only on the old machine (bundled PostgreSQL databases, the bundled Redis, files on its disk) is lost; the plan names them. It is never done automatically.',
        'New machine is also how a location switches between spot and on demand, or to another type — AWS cannot change the type of a spot machine in place.'
      ]
    },
    { type: 'h3', id: 'hub-location-cost-production', text: 'Never production' },
    {
      type: 'p',
      text: 'A spot location never carries production, judged by the Hub’s production rule (the flag, a production word in the key, the app’s own report, the last environment of an app unless marked “not production”). Planning a spot machine for a location with production on it is refused, and so is putting production onto a spot location afterwards: creating or editing an environment, changing a placement’s host, Create app, a move, a host move, and placing on a shared deployment that runs there. To create an app on a spot location, mark its environments “not production”. If an environment becomes production later on its own, the card and the Costs page flag it and the administrators are told.'
    },
    { type: 'h2', id: 'hub-location-cost-rightsize', text: 'Right-sizing' },
    {
      type: 'table',
      head: ['What', 'Where the figures come from'],
      rows: [
        [
          'The machine',
          'The Hub’s usage samples (every 15 minutes, kept 31 days): the apps on the machine added up, plus a fixed 768 MB for the agent, Traefik, Redis and the operating system.'
        ],
        [
          'The shared RDS database',
          'AWS CloudWatch over the last 15 days: the highest CPU of each hour and the average free memory of each hour.'
        ]
      ]
    },
    {
      type: 'ul',
      items: [
        '**Never with less than 14 days of figures** (14 different days, and 14 days between the first and the last).',
        '**Smaller** when the 95th percentile of CPU is under 30% and of memory under 45%, and the load would still stay under 70% CPU and 80% memory on the next size down.',
        '**Larger** when the 95th percentile of CPU is over 85% or of memory over 90%.',
        '**Graviton** when the type has an Arm twin of the same size that costs less. It needs a new machine (another kind of CPU). It says **check your images** unless every image the location runs is known to be built for Arm too: the location’s own images and the Nivaro image are; a private image repository or an extension image is not known.',
        'Savings are on-demand list prices. **Dismiss** hides a suggestion for 30 or 90 days, or for good; **Bring back** shows it again.'
      ]
    },
    { type: 'h3', id: 'hub-location-cost-apply', text: 'Apply' },
    {
      type: 'p',
      text: 'Apply plans the change first: the downtime (a machine stops, changes and starts in about 3–6 minutes; an RDS change takes about 5–15), the apps on the location, who is told, the window and the price before and after. It runs **only inside the window** — the location’s own maintenance window when it has one, else every app’s deploy windows — with no outside-the-window start, and never during a freeze or an open incident. The run tells the owners, shows a maintenance banner, makes the change through the change engine (only on the location’s own machine or database), waits for the machine to answer with the **same pinned certificate** (another certificate suspends the location), checks the stacks and runs the smoke checks. A type change always ends with the machine started; if it is left stopped, the run says so and planning the same type again only starts it. Spot machines, resizing and new machines are for AWS locations only.'
    },
    { type: 'h2', id: 'hub-location-cost-api', text: 'API' },
    {
      type: 'table',
      head: ['Route', 'What it does'],
      rows: [
        [
          'GET /api/hub/locations/cost',
          'Every location: spot or not, degraded, production on spot, suggestions and saving.'
        ],
        [
          'GET /api/hub/locations/:id/cost',
          'One location: the spot state, right-sizing evidence and suggestions, the last resize and new machine.'
        ],
        [
          'POST /api/hub/locations/:id/rightsizing/dismiss · /restore',
          'Hide or bring back one suggestion.'
        ],
        [
          'POST /api/hub/locations/:id/resize/plan · /resize',
          'Plan and start a type change (plan_hash).'
        ],
        [
          'POST /api/hub/locations/:id/machine/plan · /machine',
          'Plan and start a new machine (plan_hash, confirm = the location key).'
        ]
      ]
    }
  ]
}
