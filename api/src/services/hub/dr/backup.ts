import type { Knex } from 'knex'
import { db } from '../../../db/index.js'
import { readHeader, sealBackup, sha256Hex } from './crypto.js'
import { exportHub } from './dump.js'
import { backupKey, backupKeyProblem } from './env.js'
import { type DrLock, type StartedRun, startDrRun } from './runner.js'
import { keptBackups, patchRun } from './runs.js'
import { readSettings } from './settings.js'
import { readState } from './state.js'
import { backupFileName, sidecarName, type TargetIO, targetIO, targetLabel } from './target.js'
import { DrError, type DrRun, type DrSettings } from './types.js'

/**
 * Hub self-backup: export the Hub's own tables (dump.ts), encrypt with HUB_BACKUP_KEY
 * (crypto.ts), write `<name>.nhb` + `<name>.json` to the target, record the run, then delete
 * the oldest backups THIS Hub recorded past `keep_count` (a file someone else wrote there is
 * never listed, so never deleted). A backup that failed never costs an older one.
 */

export interface BackupDeps {
  knex?: Knex
  io?: TargetIO
  lock?: DrLock
  now?: () => Date
  settings?: DrSettings
}

export function assertBackupKey(): string {
  const problem = backupKeyProblem()
  const key = backupKey()
  if (problem || !key) throw new DrError('BACKUP_KEY_MISSING', problem ?? 'No backup key.')
  return key
}

export async function startSelfBackup(
  o: { by: string | null; via: DrRun['started_via'] },
  deps: BackupDeps = {}
): Promise<StartedRun> {
  const key = assertBackupKey()
  const settings = deps.settings ?? (await readSettings())
  if (!settings.target)
    throw new DrError(
      'NO_TARGET',
      'Choose where the Hub’s backups go first (Hub recovery → Settings).'
    )
  const target = settings.target
  const io = deps.io ?? targetIO(target, settings.target_secret)
  return startDrRun(
    { kind: 'backup', via: o.via, by: o.by },
    async (ctx) => {
      const now = (deps.now ?? (() => new Date()))()
      const state = await readState().catch(() => null)
      const { payload, manifest } = await exportHub(deps.knex ?? db, {
        epoch: state?.epoch ?? 1,
        now
      })
      await ctx.beat()
      const file = sealBackup(payload, manifest, key)
      const name = backupFileName(now, ctx.id)
      const sha256 = sha256Hex(file)
      await patchRun(ctx.id, {
        file_name: name,
        target: { kind: target.kind, where: targetLabel(target) }
      })
      await io.put(name, file)
      // Read back the header: the file on the target is the file we made.
      const back = await io.get(name)
      if (sha256Hex(back) !== sha256) {
        await io.remove(name).catch(() => undefined)
        throw new DrError(
          'TARGET_UNREACHABLE',
          'The file read back from the target is not the file written.',
          502
        )
      }
      readHeader(back)
      await io.put(
        sidecarName(name),
        Buffer.from(JSON.stringify({ file: name, sha256, bytes: file.length, manifest }, null, 2))
      )
      await ctx.beat()
      const retention = await applyRetention(io, settings.keep_count, ctx.id)
      return {
        bytes: file.length,
        sha256,
        manifest,
        result: {
          tables: manifest.tables.length,
          rows: manifest.tables.reduce((a, t) => a + t.rows, 0),
          retention
        }
      }
    },
    { lock: deps.lock }
  )
}

/** Deletes kept backups past `keep` (this run counts as the newest kept). */
export async function applyRetention(
  io: TargetIO,
  keep: number,
  currentId: number
): Promise<{ deleted: number; failed: number }> {
  const kept = (await keptBackups()).filter((r) => r.id !== currentId)
  const drop = kept.slice(0, Math.max(0, kept.length - (keep - 1)))
  let deleted = 0
  let failed = 0
  for (const r of drop) {
    if (!r.file_name) continue
    try {
      await io.remove(r.file_name)
      await io.remove(sidecarName(r.file_name)).catch(() => undefined)
      await patchRun(r.id, { deleted: true })
      deleted++
    } catch {
      failed++
    }
  }
  return { deleted, failed }
}
