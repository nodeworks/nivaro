import type { HubField, HubRoute } from './catalog.js'

/**
 * Catalog entries for the Hub's own disaster recovery (routes/hub-dr.ts, migration 599): its
 * self-backups and drills, the standby feed, promotion and fencing. Kept beside catalog.ts so its
 * list stays one spread line.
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
const o = (description: string, extra: Partial<HubField> = {}): HubField => ({
  type: 'object',
  description,
  ...extra
})
const b = (description: string): HubField => ({ type: 'boolean', description })

const r = (
  method: HubRoute['method'],
  path: string,
  auth: HubRoute['auth'],
  access: HubRoute['access'],
  summary: string,
  extra: Partial<HubRoute> = {}
): HubRoute => ({ method, path, group: 'Hub recovery', auth, access, summary, ...extra })

const BEARER =
  'Bearer HUB_DR_TOKEN (the same on the primary and its standby); 404 when this Hub has no token set, 20 wrong tokens a minute from one address → 429.'

export const DR_ROUTES: HubRoute[] = [
  r(
    'GET',
    '/dr/role',
    'owner',
    'read',
    'This Hub’s role (primary, standby or fenced) for the banner'
  ),
  r(
    'GET',
    '/dr',
    'admin',
    'read',
    'Hub recovery: role, epoch, settings, last backup and drill, standby view, RPO / RTO, newest runs'
  ),
  r('PUT', '/dr/settings', 'admin', 'write', 'Save where and when the Hub backs itself up', {
    body: {
      enabled: b('Scheduled self-backups on'),
      schedule: s('5-field cron, UTC, runs ≥ 1 hour apart'),
      keep_count: n('Backups kept (1–1000)'),
      target: o(
        '{kind: dir, path} under HUB_SELF_BACKUP_DIRS, or {kind: s3, bucket, prefix, region, endpoint}'
      ),
      target_secret: o('{access_key_id, secret_access_key} for an S3 target', { secret: true }),
      drill_enabled: b('Scheduled restore drills on'),
      drill_schedule: s('5-field cron, UTC')
    },
    notes: 'Primary only (409 NOT_PRIMARY on a standby or fenced Hub).'
  }),
  r('POST', '/dr/backup', 'admin', 'write', 'Back the Hub up now', {
    accepted: true,
    notes: 'Needs HUB_BACKUP_KEY and a target; one recovery run at a time (409 DR_BUSY).'
  }),
  r('POST', '/dr/drill', 'admin', 'write', 'Run a restore drill now', {
    accepted: true,
    body: { backup_run_id: n('A kept backup (default: the newest)') }
  }),
  r('GET', '/dr/runs', 'admin', 'read', 'Recovery runs, newest first', {
    query: { kind: s('backup | drill | restore | promote | fence'), limit: n('1–200') }
  }),
  r('GET', '/dr/runs/:id', 'admin', 'read', 'One recovery run'),
  r('POST', '/dr/standby/sync', 'admin', 'write', 'A standby pulls its source now', {
    accepted: true
  }),
  r('POST', '/dr/standby/promote/plan', 'admin', 'plan', 'Plan promoting this standby to primary'),
  r('POST', '/dr/standby/promote', 'admin', 'write', 'Promote this standby to primary', {
    sensitive: true,
    body: {
      plan_hash: s('From the plan', { required: true }),
      confirm: s('This Hub’s host name, typed', { required: true }),
      fence: s('How the old Hub is fenced', { required: true, enum: ['call', 'down'] }),
      checklist: o('{old_stopped, not_restarted, outside_systems}: all true, every fence'),
      gone: s('Folder source only: the sentence the plan names, typed')
    },
    notes:
      'Own browser session only (403 OWN_SESSION_ONLY). Takes the recovery lock (409 DR_BUSY while a standby restore runs). 409 PLAN_CHANGED (with a fresh plan), FENCE_FAILED, PRIMARY_NOT_DOWN; 400 CHECKLIST_INCOMPLETE, CONFIRM_MISMATCH. Answers the copied runs it marked interrupted; the Hub starts on hold.'
  }),
  r(
    'POST',
    '/dr/hold/release',
    'admin',
    'write',
    'Release a promoted Hub’s hold (jobs, boot heals)',
    {
      sensitive: true,
      body: { confirm: s('This Hub’s host name, typed', { required: true }) },
      notes:
        'Own browser session only. A promotion starts on hold: copied open runs are marked interrupted and no scheduled job runs until this.'
    }
  ),
  r('POST', '/dr/fence/lift', 'admin', 'write', 'Lift a fence put on this Hub by mistake', {
    sensitive: true,
    body: { confirm: s('This Hub’s host name, typed', { required: true }) },
    notes: 'Own browser session only.'
  }),
  r('GET', '/dr/feed', 'machine', 'read', 'Standby feed: the newest kept backup', {
    notes: BEARER
  }),
  r(
    'GET',
    '/dr/feed/backups/:id',
    'machine',
    'read',
    'Standby feed: one backup’s encrypted bytes',
    {
      notes: BEARER
    }
  ),
  r('POST', '/dr/feed/fence', 'machine', 'write', 'A standby being promoted fences this Hub', {
    sensitive: true,
    body: { epoch: n('The new Hub’s epoch (> this Hub’s)', { required: true }), note: s('Why') },
    notes: `${BEARER} Works during maintenance.`
  }),
  r('GET', '/dr/peer', 'machine', 'read', 'The self-fence question: this Hub’s role and epoch', {
    notes: BEARER
  })
]
