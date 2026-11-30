import { createHash } from 'node:crypto'
import { db } from '../../../db/index.js'
import { labelOf, liveObjects, objectId, oneLine, parseFiles } from './files.js'
import { canon, same } from './kind.js'
import { activePeople } from './refs.js'
import { kindOf } from './registry.js'
import type { CodeObject, CodePlan, FieldChange, PlanOp, PlanRefusal } from './types.js'

/**
 * Hub as code, the plan: what applying the repository's files would do to the live Hub. Every
 * object is matched by its natural key; the answer lists creates, changes, deletes (only for
 * kinds an administrator allowed deletes of), things in the Hub but not in the repository (left
 * alone), differences on read-only kinds (never applied) and every refusal. A plan with a
 * refusal is never applied. `hash` binds an apply to exactly this plan (STALE_PLAN otherwise).
 */

export interface RefSets {
  apps: Set<string>
  /** `app/env` */
  envs: Set<string>
  people: Set<string>
  /** Docker host names → how many drivers carry the name */
  hosts: Map<string, number>
}

export interface DiffInput {
  repo: CodeObject[]
  repoRefusals: PlanRefusal[]
  live: CodeObject[]
  ambiguous: Set<string>
  refs: RefSets
  allowDelete: readonly string[]
  source: CodePlan['source']
}

function changesOf(kindKey: string, before: CodeObject, after: CodeObject): FieldChange[] {
  const kind = kindOf(kindKey)
  if (!kind) return []
  const out: FieldChange[] = []
  for (const [f, spec] of Object.entries(kind.fields)) {
    if (spec.secret) continue // never compared, never applied
    if (!same(before.data[f], after.data[f]))
      out.push({ field: f, before: before.data[f] ?? null, after: after.data[f] ?? null })
  }
  return out
}

/**
 * Auto-apply rule: a change is safe only when its kind is safe AND it does not loosen a control
 * (the kind's `loosens` on this diff); a delete never is. Everything else needs the typed confirm.
 */
function judgeSafe(op: PlanOp): void {
  const kind = kindOf(op.kind)
  if (!kind?.safe || kind.mode !== 'apply') {
    op.safe = false
    return
  }
  const why =
    op.action === 'delete'
      ? 'A delete always needs a person to confirm it.'
      : (kind.loosens?.(op) ?? null)
  op.safe = !why
  if (why) op.confirm_why = why
}

/** The pure diff (tests drive it directly; buildPlan feeds it the live Hub). */
export function diffPlan(input: DiffInput): CodePlan {
  const refusals: PlanRefusal[] = [...input.repoRefusals]
  const liveById = new Map(input.live.map((o) => [objectId(o), o]))
  const repoById = new Map(input.repo.map((o) => [objectId(o), o]))
  const ops: PlanOp[] = []
  let unchanged = 0

  const refuse = (id: string, code: string, message: string) => refusals.push({ id, code, message })

  const knownRef = (ref: { type: string; value: string; app?: string }): boolean => {
    switch (ref.type) {
      case 'app':
        return input.refs.apps.has(ref.value)
      case 'env':
        return input.refs.envs.has(`${ref.app}/${ref.value}`)
      case 'person':
        return input.refs.people.has(ref.value.trim().toLowerCase())
      case 'driver':
        return input.refs.hosts.get(ref.value) === 1
      default:
        return true
    }
  }

  for (const [id, after] of repoById) {
    const kind = kindOf(after.kind)
    if (!kind) continue
    const before = liveById.get(id) ?? null
    const label = labelOf(after)
    if (kind.mode === 'read-only') {
      const changes = before ? changesOf(kind.key, before, after) : []
      if (!before || changes.length)
        ops.push({
          id,
          kind: kind.key,
          app: after.app,
          name: after.name,
          label,
          action: 'read_only',
          changes,
          after: after.data,
          before: before?.data ?? null,
          safe: false
        })
      else unchanged++
      continue
    }
    let changes: FieldChange[] = []
    if (before) {
      for (const c of changesOf(kind.key, before, after)) {
        const ro = kind.fields[c.field]?.readOnly
        if (ro) refuse(id, 'READ_ONLY_FIELD', `${label}: ${c.field} cannot change here. ${ro}`)
        else changes.push(c)
      }
      if (!changes.length) {
        unchanged++
        continue
      }
    } else {
      changes = Object.entries(after.data)
        .filter(([f]) => !kind.fields[f]?.secret)
        .map(([field, v]) => ({ field, before: null, after: v }))
    }
    const op: PlanOp = {
      id,
      kind: kind.key,
      app: after.app,
      name: after.name,
      label,
      action: before ? 'update' : 'create',
      changes,
      after: after.data,
      before: before?.data ?? null,
      safe: false
    }
    judgeSafe(op)
    ops.push(op)
    if (input.ambiguous.has(id))
      refuse(
        id,
        'AMBIGUOUS_NAME',
        `${label}: the Hub holds more than one with this name. Rename one in the Hub, export again, then change it here.`
      )
    if (after.app && kind.key !== 'app' && !input.refs.apps.has(after.app))
      refuse(id, 'UNKNOWN_REF', `${label}: no app ${after.app} in the Hub or the repository.`)
    for (const ref of kind.refs?.(after) ?? []) {
      if (
        ref.type === 'driver' &&
        op.action === 'update' &&
        !changes.some((c) => c.field === ref.field)
      )
        continue
      if (!knownRef(ref))
        refuse(
          id,
          'UNKNOWN_REF',
          ref.type === 'person'
            ? `${label}: ${ref.field} names ${ref.value}, who is not a person the Hub can use.`
            : ref.type === 'driver'
              ? `${label}: ${ref.field} names the Docker host “${ref.value}”, which the Hub does not have (or has more than one of).`
              : ref.type === 'env'
                ? `${label}: ${ref.field} names ${ref.app}/${ref.value}, which is neither in the Hub nor in the repository.`
                : `${label}: ${ref.field} names the app ${ref.value}, which is neither in the Hub nor in the repository.`
        )
    }
    const why = kind.changeRefusal?.(op)
    if (why) refuse(id, 'NOT_FROM_REPO', `${label}: ${why}`)
  }

  for (const [id, before] of liveById) {
    if (repoById.has(id)) continue
    const kind = kindOf(before.kind)
    if (!kind) continue
    const deletes = kind.mode === 'apply' && kind.deletable && input.allowDelete.includes(kind.key)
    ops.push({
      id,
      kind: kind.key,
      app: before.app,
      name: before.name,
      label: labelOf(before),
      action: deletes ? 'delete' : 'not_in_repo',
      changes: [],
      after: null,
      before: before.data,
      safe: false
    })
    if (deletes) judgeSafe(ops[ops.length - 1])
    if (deletes && input.ambiguous.has(id))
      refuse(
        id,
        'AMBIGUOUS_NAME',
        `${labelOf(before)}: the Hub holds more than one with this name.`
      )
  }

  const order = (o: PlanOp) => kindOf(o.kind)?.order ?? 99
  const rank = (o: PlanOp) =>
    o.action === 'delete' ? 2 : o.action === 'not_in_repo' || o.action === 'read_only' ? 3 : 1
  ops.sort((a, b) => {
    const r = rank(a) - rank(b)
    if (r) return r
    // Deletes in reverse apply order (an environment before its app).
    const k = a.action === 'delete' ? order(b) - order(a) : order(a) - order(b)
    return k || a.id.localeCompare(b.id)
  })

  const counts = { create: 0, update: 0, delete: 0, not_in_repo: 0, read_only: 0, unchanged }
  for (const o of ops) counts[o.action]++
  const applied = ops.filter(
    (o) => o.action === 'create' || o.action === 'update' || o.action === 'delete'
  )
  const hash = createHash('sha256')
    .update(
      JSON.stringify(
        canon({
          sha: input.source.sha,
          ops: applied.map((o) => ({
            id: o.id,
            action: o.action,
            after: o.after,
            before: o.before
          })),
          refusals: refusals.map((r) => `${r.code}:${r.id ?? r.file ?? ''}`)
        })
      )
    )
    .digest('hex')
  return {
    source: input.source,
    ops,
    refusals,
    counts,
    hash,
    kinds: [...new Set(applied.map((o) => o.kind))].sort()
  }
}

/**
 * Auto-apply only: a create of something that was in the repository at the branch's previous
 * head (and is not in the Hub, so a person removed it there) needs a person's confirm, and so
 * does every create when the Hub saw no previous head to compare with. Changes `safe` only: the
 * plan hash does not cover it.
 */
export function markRecreations(plan: CodePlan, previous: Set<string> | null): void {
  for (const op of plan.ops) {
    if (op.action !== 'create' || !op.safe) continue
    if (!previous) {
      op.safe = false
      op.confirm_why = 'The Hub has no earlier commit of the branch to compare with.'
    } else if (previous.has(op.id)) {
      op.safe = false
      op.confirm_why =
        'It was in the repository before and is not in the Hub: someone removed it in the Hub.'
    }
  }
}

export async function refSets(repo: CodeObject[]): Promise<RefSets> {
  const [apps, envs, people, drivers] = await Promise.all([
    db('nivaro_hub_apps').select('key') as Promise<Array<{ key: string }>>,
    db('nivaro_hub_environments as e')
      .join('nivaro_hub_apps as a', 'a.id', 'e.app_id')
      .select('a.key as app', 'e.key as env') as Promise<Array<{ app: string; env: string }>>,
    activePeople(),
    db('nivaro_hub_drivers').where({ kind: 'docker' }).select('name') as Promise<
      Array<{ name: string }>
    >
  ])
  const hosts = new Map<string, number>()
  for (const d of drivers) hosts.set(String(d.name), (hosts.get(String(d.name)) ?? 0) + 1)
  return {
    apps: new Set([
      ...apps.map((a) => String(a.key)),
      ...repo.filter((o) => o.kind === 'app').map((o) => o.name)
    ]),
    envs: new Set([
      ...envs.map((e) => `${e.app}/${e.env}`),
      ...repo.filter((o) => o.kind === 'environment').map((o) => `${o.app}/${o.name}`)
    ]),
    people: new Set(people.keys()),
    hosts
  }
}

/** Repository files at one commit → the plan against the live Hub now. */
export async function buildPlan(
  files: Map<string, string>,
  opts: { allowDelete: readonly string[]; ref: string | null; sha: string | null }
): Promise<CodePlan> {
  const parsed = parseFiles(files)
  const live = await liveObjects()
  return diffPlan({
    repo: parsed.objects,
    repoRefusals: parsed.refusals,
    live: live.objects,
    ambiguous: live.ambiguous,
    refs: await refSets(parsed.objects),
    allowDelete: opts.allowDelete,
    source: {
      ref: opts.ref,
      sha: opts.sha,
      files: [...files.keys()].filter((p) => /\.ya?ml$/.test(p)).length
    }
  })
}

// ─── words ──────────────────────────────────────────────────────────────────────────────

/**
 * Repository text made inert for a GitLab comment: one line (every control character a space),
 * no backtick (it could close the fence), every `@` and a leading `/` broken by a zero-width
 * joiner (no mention, no quick action even if a client ignored the fence), clipped.
 */
export function inert(v: unknown, max = 160): string {
  const s = oneLine(typeof v === 'string' ? v : (JSON.stringify(canon(v ?? null)) ?? 'null'))
    .replace(/[`]/g, "'")
    .replace(/@/g, '@\u200d')
    .replace(/^\s*\//, (m) => `${m}\u200d`)
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

const VERBS: Record<string, string> = {
  create: '+ add    ',
  update: '~ change ',
  delete: '- delete ',
  read_only: '  read-only, not applied: '
}

/**
 * The plan as Markdown (the merge request comment and the page's "copy as text"). Only words the
 * Hub wrote are Markdown; everything that came from the repository or the Hub's data (names,
 * paths, values, refusal messages) sits inside ONE fenced code block, made inert line by line, so
 * nothing in a merge request can mention people, run a GitLab quick action or load an image. The
 * Hub's own objects that are only in the Hub are counted, never listed. No secret is ever in a
 * plan (secret fields are not compared).
 */
export function planMarkdown(plan: CodePlan, opts: { hubUrl?: string | null } = {}): string {
  const c = plan.counts
  const sha =
    plan.source.sha && /^[0-9a-f]{7,64}$/i.test(plan.source.sha)
      ? `\`${plan.source.sha.slice(0, 7)}\``
      : 'these files'
  const lines: string[] = [
    `**Nivaro Hub plan** for ${sha}`,
    '',
    `${c.create} to add · ${c.update} to change · ${c.delete} to delete · ${c.unchanged} unchanged` +
      (c.not_in_repo ? ` · ${c.not_in_repo} in the Hub but not here (left alone)` : '') +
      (c.read_only
        ? ` · ${c.read_only} read-only difference${c.read_only === 1 ? '' : 's'} (never applied)`
        : '') +
      (plan.refusals.length ? ` · **${plan.refusals.length} refused**` : '')
  ]
  const body: string[] = []
  for (const r of plan.refusals.slice(0, 50)) body.push(`! refused: ${inert(r.message, 400)}`)
  if (plan.refusals.length > 50) body.push(`! … and ${plan.refusals.length - 50} more refusals`)
  const shown = plan.ops.filter((o) => o.action !== 'not_in_repo').slice(0, 80)
  for (const o of shown) {
    body.push(`${VERBS[o.action] ?? '  '}${inert(o.label, 200)}`)
    if (o.action === 'update' || o.action === 'read_only')
      for (const x of o.changes.slice(0, 6))
        body.push(`      ${inert(x.field, 60)}: ${inert(x.before, 100)} -> ${inert(x.after, 100)}`)
    if (o.changes.length > 6 && o.action !== 'create')
      body.push(`      … ${o.changes.length - 6} more`)
  }
  const hidden = plan.ops.filter((o) => o.action !== 'not_in_repo').length - shown.length
  if (hidden > 0) body.push(`  … ${hidden} more`)
  if (body.length) lines.push('', '```text', ...body, '```')
  lines.push(
    '',
    plan.refusals.length
      ? '_Fix the refusals before merging._'
      : c.create + c.update + c.delete
        ? `_After the merge, a Hub administrator confirms the apply${opts.hubUrl && /^https?:\/\/[^\s`@]+$/.test(opts.hubUrl) ? ` in the Hub (${opts.hubUrl}/hub/as-code)` : ' in the Hub (People and access → Hub as code)'}._`
        : '_Merging this changes nothing in the Hub._'
  )
  return lines.join('\n')
}
