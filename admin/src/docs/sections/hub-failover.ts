import type { DocSection } from '../types'

/** Nivaro Hub failover (hubx idea 13): a standby in a second deploy location, failover, drills. */
export const hubFailoverDocs: DocSection = {
  id: 'hub-failover',
  label: 'Standby and failover',
  content: [
    { type: 'h1', id: 'hub-failover', text: 'Standby and failover' },
    {
      type: 'p',
      text: 'An environment that runs as a Docker stack of its own can keep a standby in a second deploy location: its stack deployed there with every role at 0 replicas and no names (ready, never serving), and a database standby following the live database. If the primary location is lost, a Hub administrator fails the environment over to the standby. The card lives on Apps → Backups & data (`/hub/data?env=<id>`); every run is a data run (`standby`, `standby_remove`, `failover`, `failover_drill`).'
    },
    {
      type: 'warn',
      text: 'Standbys and failovers are OFF until an administrator turns them on under Backups & data → Switches (“Standbys and failovers”). A failover switches a live environment, production included: it is planned, shows its data-loss window, downtime and DNS TTL, and needs the environment key typed.'
    },
    { type: 'h2', id: 'hub-failover-standby', text: 'Setting up a standby' },
    {
      type: 'ul',
      items: [
        'Pick the standby deploy location (another Docker driver than the primary’s). Same region is allowed with a warning: it survives a lost machine, not a lost region.',
        'RDS: a read replica of the environment’s own instance in the standby location’s database network (its RDS subnet group and database security group, made by a location built with an RDS shared database). Another region works: an encrypted source gets a KMS key in that region and a signed copy request. The plan shows the replica’s monthly cost (about the same as the primary) and the cross-region transfer charge. A shared or app-wide instance is refused: a replica copies the whole instance.',
        'Neon: a Neon project serves one region and its storage is already replicated across zones, so the standby is a read-only compute on the environment’s branch. Nothing is copied or promoted; a Neon outage itself is not covered.',
        'The TTL of the environment’s names the Hub manages (Route 53 or Cloudflare records) goes down to 60 s by default, so a failover reaches people within about a minute.',
        'Uploaded files on the primary location’s own disk are not copied: the standby side reaches only files in shared storage (S3).'
      ]
    },
    {
      type: 'p',
      text: 'Every 5 minutes (`hub-failover-tick`) the Hub reads each standby: the replica’s status and its `ReplicaLag` (CloudWatch). More than 5 minutes behind, or not available, marks the standby Behind and sends `standby.degraded` once; it clears when the replica catches up.'
    },
    { type: 'h2', id: 'hub-failover-run', text: 'Failing over' },
    {
      type: 'ul',
      items: [
        'Fence the primary: strict maintenance through the hub link, then the primary stack is removed on its agent (volumes kept) and read back as gone. If that cannot be proven, the run stops (`FENCE_UNPROVEN`) and nothing else changes.',
        'Catch up (RDS): wait until the replica’s lag is 0, so a planned failover loses nothing.',
        'Promote the replica (RDS `PromoteReadReplica`). The code refuses this step unless the fence finished: never two writers on one database.',
        'Record the promoted instance as a database server and record, and check it answers the app’s login.',
        'Apply now on the standby placement, with the placement AND the database record swapped inside the promotion lock (freeze-exempt, like a rollback).',
        'Point the managed names at the standby location’s edge; names the Hub does not manage are listed for you.',
        'Maintenance off on the new side, the smoke suite (or the app’s version), then the measured recovery time (RTO) and data-loss window (RPO) are recorded and `failover.finished` is sent.'
      ]
    },
    { type: 'h3', id: 'hub-failover-gone', text: 'When the primary is gone' },
    {
      type: 'p',
      text: 'Tick “The primary location is lost” and type “the primary is gone” (also offered to resume a run stopped at the fence). The risks are on the plan. RDS: the promoted replica is a separate database, so an old side still running would write only to the OLD instance; those writes are lost to the environment (the old instance is never deleted). Neon: both sides share one database, so the Hub fences at the database instead: the app’s login gets a new password that only the standby side receives. The data-loss window is the last lag reading.'
    },
    { type: 'h2', id: 'hub-failover-back', text: 'Failback and switching back' },
    {
      type: 'ul',
      items: [
        'After a failover the standby names the side the environment left. Re-seed it: the old side’s stack comes back at 0 replicas (which also fences an old primary that came back) and a new replica of the promoted instance is made there.',
        'The database the environment ran on before the failover is kept untouched; the re-seed plan names it so you delete it from its resource page once sure.',
        'Switch back with a planned failover, now or scheduled in a window (a minute to 90 days ahead). The tick starts it as the administrator who scheduled it; the primary must answer then.'
      ]
    },
    { type: 'h2', id: 'hub-failover-drill', text: 'Failover drills' },
    {
      type: 'p',
      text: 'On a non-production environment, Plan a drill runs the whole failover for real and records the measured RTO and RPO on the standby (the RPO of a drill is the replica’s lag when the primary stopped: what a sudden loss would have cost). Production is refused (`DRILL_PRODUCTION`). A reminder (`failover.drill_due`, every 30, 90 or 180 days) goes out once per due period.'
    },
    {
      type: 'table',
      head: ['Route', 'What'],
      rows: [
        [
          '`GET /environments/:envId/failover`',
          'The standby, its runs, the names and the usable locations'
        ],
        [
          '`POST /environments/:envId/failover/standby/plan` · `/standby`',
          'Plan / start a standby (`driver_id`, `stack?`, `lower_ttl?`, `drill_every_days?`, `reseed?`)'
        ],
        [
          '`POST /environments/:envId/failover/standby/remove/plan` · `/remove`',
          'Plan / remove the standby'
        ],
        [
          '`POST /environments/:envId/failover/plan` · `/failover`',
          'Plan / start a failover (`primary_gone?`, `gone_confirm?`, `drill?`)'
        ],
        [
          '`PUT|DELETE /environments/:envId/failover/schedule`',
          'Schedule or cancel a planned failover'
        ],
        ['`PUT /environments/:envId/failover/drill-schedule`', 'Drill reminder cadence'],
        ['`POST /failover/runs/:id/resume`', 'Resume a stopped run (optionally as primary gone)']
      ]
    }
  ]
}
