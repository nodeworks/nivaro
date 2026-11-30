import type { DocSection } from '../types'

/** Nivaro Hub disaster recovery: the Hub's own backups, drills, standby, promotion and fence. */
export const hubRecoveryDocs: DocSection = {
  id: 'hub-recovery',
  label: 'Hub recovery',
  content: [
    { type: 'h1', id: 'hub-recovery', text: 'Hub recovery' },
    {
      type: 'p',
      text: 'Databases → Hub recovery (`/hub/recovery`, Hub administrators) is about the Hub ITSELF: its own encrypted backups, restore drills that prove them, a standby Hub that copies it, promoting that standby with a fence, and the exact steps for each kind of loss. Backups & refresh (`/hub/data`) is about the apps’ data; this page is about getting the Hub back.'
    },
    {
      type: 'note',
      text: 'Losing the Hub never stops the apps. People keep signing in: an app pings the Hub’s sign-in with a 1.5-second budget and, when it does not answer, signs people in directly with its own Entra app. A shared deployment keeps a sealed copy of its last good tenant list and keeps serving every app, through restarts. Running stacks keep running: the Hub agent only writes when asked. What stops: promotions, moves, stack changes, scaling and every other Hub action, until the Hub is back.'
    },
    { type: 'h2', id: 'hub-recovery-backups', text: 'Self-backups' },
    {
      type: 'p',
      text: 'A self-backup is a logical export of the Hub’s own tables, the same on SQL Server, Postgres, MySQL, MariaDB and SQLite: no engine dump tool and no server rights. It is gzipped and encrypted with AES-256-GCM under a key derived from `HUB_BACKUP_KEY` (scrypt, a new salt per file). `HUB_BACKUP_KEY` must be at least 32 characters and must not be `ENCRYPTION_KEY`. Sealed values inside (agent tokens, provider credentials, OpenID keys, app keys, hub tokens) stay sealed with `ENCRYPTION_KEY`: a restored Hub needs the SAME `ENCRYPTION_KEY`. Keep both keys somewhere outside the Hub.'
    },
    {
      type: 'table',
      head: ['Held', 'Not held'],
      rows: [
        [
          'Every `nivaro_hub_*` table (apps, environments, deploy locations, databases, connections, resources, runs, settings …)',
          '`nivaro_hub_dr_runs`, `nivaro_hub_dr_state` (each Hub’s own recovery log and role), `nivaro_hub_uptime_samples` (48 h raw; the hourly rollup is held), `nivaro_hub_capacity_samples` (rebuilt in a day), `nivaro_hub_price_cache`'
        ],
        [
          '`nivaro_users`, `nivaro_roles`, `nivaro_policies`, `nivaro_api_keys`, `nivaro_settings`, `nivaro_extension_settings` (Hub switches and these recovery settings)',
          '`nivaro_activity` (the audit’s who/when rows; run tables are held, so run results survive), sessions (people sign in again), `nivaro_sso_providers` (each Hub keeps its own sign-in setup), files'
        ]
      ]
    },
    {
      type: 'p',
      text: 'Each backup is two files: `nivaro-hub-backup-<UTC time>-<run>.nhb` (the encrypted file) and `.json` beside it (the manifest: Hub version, migration ledger count + sha256, per-table row counts and columns, payload sha256, the epoch, what was left out and why — no secret). The `.nhb` header carries the same manifest bound to the ciphertext, so it cannot be altered. A target is a folder under `HUB_SELF_BACKUP_DIRS` (the operator’s list; unset = folders refused, `DIR_NOT_ALLOWED`) or an S3-compatible bucket (SigV4 through the SSRF guard; a private address needs `SSRF_ALLOW_HOSTS`; the key pair is sealed and shown as ••••••). Every file is read back and checked after it is written. Retention keeps the newest `keep_count` (default 48) that THIS Hub wrote; a file another Hub wrote there is never deleted. Schedules are cron in UTC, at least an hour apart (default hourly; off until a target is saved).'
    },
    { type: 'h2', id: 'hub-recovery-drill', text: 'Restore drills' },
    {
      type: 'p',
      text: 'A drill (on demand or on its schedule, default Sundays 03:30 UTC) reads the newest kept backup back from the target, opens it with `HUB_BACKUP_KEY` (integrity tag and payload checksum), checks every table and column it holds exists here and that it was made by the same set of migrations, restores it into a scratch SQLite file with the same restore code a standby runs, re-counts every table against the manifest, and opens a sample of its sealed values with this Hub’s `ENCRYPTION_KEY`. The scratch file is deleted. A drill needs no database-server rights; a standby’s continuous restores are the full proof on the Hub’s real engine.'
    },
    { type: 'h2', id: 'hub-recovery-standby', text: 'The standby' },
    {
      type: 'p',
      text: 'A standby is a second Hub deployment with `HUB=on`, its own empty database and Redis, the same `ENCRYPTION_KEY`, `HUB_BACKUP_KEY` and `HUB_DR_TOKEN` as the primary, `HUB_URL` = the Hub’s shared name, `PUBLIC_URL` = its own address, and `HUB_STANDBY` = the primary’s https origin. Every minute (job `hub-dr-tick`) it asks the primary’s feed for the newest backup and, when it is new, downloads it, proves its checksum and key, checks it fits (same Hub version) and restores it in one transaction: the restore is authoritative. Hub tables are replaced; people, roles, policies, API keys and settings are merged by key and then every local row the backup does not hold is removed — a key revoked, a policy or role removed, a person deleted on the primary is gone here after the next restore, and so is anything made locally on the standby (people are disabled rather than deleted: status suspended, every credential cleared, email moved aside, because audit rows point at them). A backup is restored only when its checksum and key hold, its file name carries the same time as its authenticated manifest (a renamed file is refused), and it is strictly newer than the copy here and not from an older epoch (no rollback by replay). A failed restore leaves the previous copy. `HUB_STANDBY` may instead name a folder of backup files (a mounted copy of the target): that is also how a new Hub is rebuilt when there is no primary at all.'
    },
    {
      type: 'ul',
      items: [
        'Refuses every change (503 `HUB_STANDBY`) except signing in, the recovery routes and quiet telemetry.',
        'Refuses its OpenID provider, the app links and shared tenant lists (503): apps treat it exactly like a Hub that is down.',
        'Runs no scheduled job but `hub-dr-tick`, and picks up no run a previous process left open (its rows are the primary’s).',
        'Shows a banner on every page.',
        'Must run the same Hub version: a backup from another version is refused (`STANDBY_VERSION_MISMATCH`). Upgrade the standby with the primary.'
      ]
    },
    { type: 'h2', id: 'hub-recovery-fence', text: 'Promotion and the fence' },
    {
      type: 'p',
      text: 'Two Hubs must never drive the same agents, GitLab projects or provider accounts. Every Hub has an epoch (1 to start); promotion takes the higher of its own and the primary’s, plus one. Promotion runs plan → plan hash → typed confirm (the Hub’s host name) and only for an administrator on their own browser session; it takes the recovery lock (`DR_BUSY` while a standby restore runs, and a restore re-checks inside its own transaction that the Hub is still a standby). In every mode the administrator ticks that the old Hub’s process is stopped, that it will never start again on its old database, and that no change is half-way at GitLab or a provider (`CHECKLIST_INCOMPLETE` otherwise). It fences the old Hub first, one of two ways:'
    },
    {
      type: 'table',
      head: ['Fence', 'When', 'What happens'],
      rows: [
        [
          'Tell it to stop (`call`)',
          'The primary answers',
          'The standby calls `POST /api/hub/dr/feed/fence` with the new epoch. The primary records the fence in its own database and from then on refuses every change (503 `HUB_FENCED`), runs no job and answers apps as down. Its runs still open stop at their next step (every Hub run lock answers “lost” on a Hub that is not primary) and the answer lists them. It must confirm before the standby takes over (`FENCE_FAILED` otherwise, nothing changes).'
        ],
        [
          'It is down (`down`)',
          'The primary has not answered for 10 minutes, or the standby reads a folder',
          'Nothing can tell the old Hub. With a folder source nothing even proves it is down: the administrator also types “the old Hub is gone”.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'Self-fence: a primary asks its standby every minute (`GET /api/hub/dr/peer`) at `HUB_DR_PEER`, or else at the address the standby named when it pulled (through the SSRF guard); a new primary asks the old one at its own `HUB_STANDBY` address. Config promotions, extension promotions and certificate runs stop before their next outside call too. When the standby answers “primary” with a higher epoch — the old primary came back after a network split — it fences itself at once. The other way round, a new primary that finds its peer answering “primary” with a LOWER epoch (the old Hub restarted after a down promotion) raises a critical issue and a banner and tells it to fence itself, every minute until it does; the same epoch on both (two standbys promoted) is an issue and a banner for a person to settle. A fenced Hub is used again by redeploying it as a standby of the new primary; Lift the fence (typed confirm, own session) is only for a fence put on by mistake.'
    },
    {
      type: 'p',
      text: 'After promotion the Hub writes and answers apps at once, ON HOLD: in the same step every run its copy shows as open (promotions, moves, creations, location builds, shared upgrades, scaling, config promotions, provider changes, data runs) is marked interrupted — the old Hub may have finished it after the last backup — and no scheduled job (schedules, trains, rollback rules, autoscaling, backups) and no boot heal runs until an administrator checks those runs and releases the hold (Hub recovery → Release the hold, typed host name, own session). Point the Hub’s name at it (DNS or the proxy route) and remove `HUB_STANDBY` at its next deploy (the stored promotion is then cleared, so setting `HUB_STANDBY` again later really makes it a standby).'
    },
    {
      type: 'p',
      text: 'A Hub starts closed: until it has read its stored role once it refuses every change and runs no scheduled job (503 `HUB_STARTING`), and a failed read keeps it closed — a fenced Hub restarted by its orchestrator never acts as primary meanwhile. A standby that fails to pull or restore 5 times in a row raises an issue and a banner. A refused database write in a backup or restore is reported and logged as the table and the driver code only, never a value.'
    },
    { type: 'h2', id: 'hub-recovery-objectives', text: 'RPO and RTO' },
    {
      type: 'p',
      text: 'The page shows what a loss right now would cost (the age of the newest backup), what the schedule promises (its interval, plus one minute when a standby pulls), and how long the Hub would be gone: about 10 minutes with a standby (promote, move the name), about 45 without (deploy a Hub, restore from the folder, promote, move the name).'
    },
    { type: 'h2', id: 'hub-recovery-env', text: 'Settings' },
    {
      type: 'table',
      head: ['Variable', 'Where', 'Meaning'],
      rows: [
        [
          '`HUB_BACKUP_KEY`',
          'primary and standby',
          '≥ 32 characters, not `ENCRYPTION_KEY`; `_FILE` works. Without it no backup is made or opened (`BACKUP_KEY_MISSING`).'
        ],
        [
          '`HUB_SELF_BACKUP_DIRS`',
          'primary',
          'Comma list of absolute folders a folder target may be under.'
        ],
        [
          '`HUB_DR_TOKEN`',
          'primary and standby',
          '≥ 32 characters, the same on both: opens the feed, the fence and the peer question. Unset = those routes answer 404.'
        ],
        [
          '`HUB_DR_PEER`',
          'primary (recommended)',
          'The standby’s https origin. The peer question (self-fence, split-brain watch) goes there with a plain authenticated fetch, private networks included. Unset: the origin the standby names when it pulls is used through the SSRF guard, so a private address also needs `SSRF_ALLOW_HOSTS`. The last failed question is shown on Hub recovery.'
        ],
        [
          '`HUB_STANDBY`',
          'standby',
          'The primary’s https origin, or an absolute folder of backup files.'
        ]
      ]
    },
    { type: 'h2', id: 'hub-recovery-routes', text: 'Routes' },
    {
      type: 'table',
      head: ['Route', 'Who', 'What'],
      rows: [
        [
          '`GET /api/hub/dr`',
          'admin',
          'Role, epoch, settings, last backup and drill, standby view, RPO / RTO, runs'
        ],
        [
          '`PUT /api/hub/dr/settings`',
          'admin',
          'Target, schedule, keep, drill schedule (primary only)'
        ],
        [
          '`POST /api/hub/dr/backup` · `/drill`',
          'admin',
          'Start now (202); one recovery run at a time (`DR_BUSY`)'
        ],
        ['`GET /api/hub/dr/runs` · `/runs/:id`', 'admin', 'Recovery runs'],
        ['`POST /api/hub/dr/standby/sync`', 'admin', 'A standby pulls now'],
        [
          '`POST /api/hub/dr/standby/promote/plan` · `/promote`',
          'admin, own session',
          'Plan and promote'
        ],
        ['`POST /api/hub/dr/hold/release`', 'admin, own session', 'Release a promoted Hub’s hold'],
        ['`POST /api/hub/dr/fence/lift`', 'admin, own session', 'Lift a mistaken fence'],
        ['`GET /api/hub/dr/role`', 'signed in', 'The banner'],
        [
          '`GET /api/hub/dr/feed` · `/feed/backups/:id` · `POST /feed/fence` · `GET /peer`',
          'bearer `HUB_DR_TOKEN`',
          'Between the two Hubs (20 wrong tokens a minute → 429)'
        ]
      ]
    },
    {
      type: 'p',
      text: 'Every start, save, promotion, fence and lift is in the Hub audit (`hub-dr-*` on `nivaro_hub_dr_runs`).'
    }
  ]
}
