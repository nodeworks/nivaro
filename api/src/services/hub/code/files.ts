import yaml from 'js-yaml'
import { canon, type KindDef, withDefaults } from './kind.js'
import { loadNames } from './refs.js'
import { KINDS, kindOf } from './registry.js'
import {
  type CodeObject,
  type FieldSpec,
  type PlanRefusal,
  SECRET_SET,
  SECRET_UNSET
} from './types.js'

/**
 * Hub as code, the repository side: live state → YAML files (render) and YAML files → objects
 * (parse). Rendering is deterministic: objects sorted, keys sorted, no line folding, one schema
 * (CORE, so a date stays text) for writing and reading, so exporting an unchanged Hub twice
 * gives byte-identical files and parsing what was exported gives back the same objects.
 *
 * Layout under the configured folder:
 *   apps/<app>.yaml          the app, its environments and every app-scoped kind
 *   <kind>.yaml              Hub-wide kinds (regions, runbooks, Hub-wide windows and freezes)
 *   read-only/<kind>.yaml    mirrors the repository never changes (drivers, connections …)
 *   README.md                what this folder is (generated)
 */

export const CODE_VERSION = 1
const SCHEMA = yaml.CORE_SCHEMA
const APP_FILE_RE = /^apps\/([a-z][a-z0-9-]{1,62})\.ya?ml$/

export const objectId = (o: Pick<CodeObject, 'kind' | 'app' | 'name'>) =>
  JSON.stringify([o.kind, o.app, o.name])

export function labelOf(o: Pick<CodeObject, 'kind' | 'app' | 'name'>): string {
  const k = kindOf(o.kind)
  const label = k?.label ?? o.kind
  if (o.kind === 'app') return `App ${o.name}`
  if (k?.shape === 'env') return `${label} of ${o.app}/${o.name}`
  if (k?.shape === 'single') return `${label} of ${o.app}`
  return o.app
    ? `${label} “${o.name}” (${o.app})`
    : `${label} “${o.name}”${k?.scope === 'both' ? ' (Hub-wide)' : ''}`
}

export function fileOf(kind: KindDef, app: string | null): string {
  if (app != null && kind.scope !== 'hub') return `apps/${app}.yaml`
  return kind.file ?? `${kind.key}.yaml`
}

const HEADER = [
  '# Nivaro Hub setup, exported by the Hub (Hub as code).',
  '# Change it in a merge request: the Hub posts the plan, and applies it after the merge once an',
  '# administrator confirms. Secrets never live here: `set` / `not set` only say whether one is',
  '# stored, and applying never changes them.'
].join('\n')

const README = `# Nivaro Hub setup

This folder is the setup of a Nivaro Hub, exported by the Hub itself ("Hub as code").

- \`apps/<app>.yaml\` — one app: its name, owners, environments and everything that belongs to it
  (deploy windows, freezes, pre-deploy checklist, automatic rollback rules, smoke checks, on-call
  rota, cost budget).
- \`regions.yaml\`, \`runbooks.yaml\`, \`deploy-windows.yaml\`, \`freezes.yaml\` — Hub-wide setup.
- \`read-only/\` — deploy locations, outside accounts, resources, status pages and notify routes.
  They are here so a review sees them; the Hub never changes them from this folder.

How a change goes in:

1. Open a merge request that changes these files. The Hub comments the plan: what it would add,
   change or leave alone, and anything it refuses.
2. Merge it. The Hub notices the merge and waits for an administrator to confirm the apply by
   typing the first 7 characters of the commit (or applies it on its own, when an administrator
   turned that on for the kinds it touches).
3. Every change goes through the same Hub pages' rules — freezes, deploy windows, admin-only
   actions, open moves — and a refused change stops the apply where it was refused.

People are written by email. Secrets are never written here: \`set\` / \`not set\` say whether
one is stored, and the Hub never changes a secret from this folder. Something that is in the Hub
but not here is left alone unless an administrator allowed deletes for its kind.
`

function dump(doc: Record<string, unknown>): string {
  return `${HEADER}\n${yaml.dump(canon(doc), {
    schema: SCHEMA,
    // version first, then every key in order.
    sortKeys: (a: string, b: string) =>
      a === 'version' ? -1 : b === 'version' ? 1 : a < b ? -1 : a > b ? 1 : 0,
    lineWidth: -1,
    noRefs: true,
    noCompatMode: true
  })}`
}

/** Objects → files (path relative to the folder → text). */
export function renderFiles(objects: CodeObject[]): Map<string, string> {
  const docs = new Map<string, Record<string, unknown>>()
  const sorted = [...objects].sort((a, b) => objectId(a).localeCompare(objectId(b)))
  for (const o of sorted) {
    const kind = kindOf(o.kind)
    if (!kind) continue
    const path = fileOf(kind, o.app)
    const doc = docs.get(path) ?? { version: CODE_VERSION }
    docs.set(path, doc)
    if (kind.shape === 'single') doc[kind.section] = o.data
    else {
      const section = (doc[kind.section] as Record<string, unknown> | undefined) ?? {}
      section[o.name] = o.data
      doc[kind.section] = section
    }
  }
  const out = new Map<string, string>()
  for (const path of [...docs.keys()].sort())
    out.set(path, dump(docs.get(path) as Record<string, unknown>))
  out.set('README.md', README)
  return out
}

/** Live Hub → objects with every field filled; duplicates of a natural key are renamed. */
export async function liveObjects(): Promise<{ objects: CodeObject[]; ambiguous: Set<string> }> {
  const names = await loadNames()
  const all: CodeObject[] = []
  for (const k of KINDS) {
    for (const o of await k.live(names)) all.push({ ...o, data: withDefaults(k.fields, o.data) })
  }
  // Two objects with one natural key (two windows named "Weekdays" for one app): the second is
  // written as "Weekdays (2)" and none of them may be changed from the repository until one is
  // renamed in the Hub (plan refusal AMBIGUOUS_NAME).
  const seen = new Map<string, number>()
  const ambiguous = new Set<string>()
  const objects: CodeObject[] = []
  for (const o of all) {
    const id = objectId(o)
    const n = (seen.get(id) ?? 0) + 1
    seen.set(id, n)
    if (n === 1) objects.push(o)
    else {
      ambiguous.add(id)
      const renamed = { ...o, name: `${o.name} (${n})` }
      ambiguous.add(objectId(renamed))
      objects.push(renamed)
    }
  }
  return { objects, ambiguous }
}

export async function exportFiles(): Promise<Map<string, string>> {
  return renderFiles((await liveObjects()).objects)
}

// ─── parse ──────────────────────────────────────────────────────────────────────────────

/** Limits a repository is read within, checked BEFORE anything walks or copies a parsed tree. */
export const PARSE_LIMITS = {
  files: 400,
  fileBytes: 1024 * 1024,
  totalBytes: 8 * 1024 * 1024,
  /** Values in one file (every map, list and scalar). */
  nodes: 50_000,
  depth: 32
}

/** A line break or other control character (a name must hold none). */
const isControl = (code: number) =>
  code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029

export function hasControl(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (isControl(s.charCodeAt(i))) return true
  return false
}

/** One line: every run of control characters becomes one space. */
export function oneLine(s: string): string {
  let out = ''
  let gap = false
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (isControl(c)) {
      if (!gap) out += ' '
      gap = true
    } else {
      out += s[i]
      gap = false
    }
  }
  return out
}

/** Repository text said in a refusal: one line, short, control characters as spaces. */
export function said(v: unknown, max = 60): string {
  return oneLine(String(v)).slice(0, max)
}

/**
 * Why a parsed YAML tree may not be read, else null: a node reached twice (an anchor + alias —
 * a "billion laughs" file shares one list thousands of times and would explode when copied),
 * more than PARSE_LIMITS.nodes values, or nesting deeper than PARSE_LIMITS.depth. Walks each
 * node once, so it costs what the file costs, never what an expansion would.
 */
export function treeProblem(doc: unknown): string | null {
  const seen = new Set<object>()
  let nodes = 0
  // Breadth first: a shared node is met twice at its own level, before any depth is reached.
  const queue: Array<[unknown, number]> = [[doc, 0]]
  for (let head = 0; head < queue.length; head++) {
    const [v, depth] = queue[head]
    if (++nodes > PARSE_LIMITS.nodes) return `holds more than ${PARSE_LIMITS.nodes} values`
    if (depth > PARSE_LIMITS.depth) return `is nested deeper than ${PARSE_LIMITS.depth} levels`
    if (!v || typeof v !== 'object') continue
    if (seen.has(v))
      return 'uses YAML anchors and aliases (&name / *name), which the Hub does not read'
    seen.add(v)
    for (const x of Array.isArray(v) ? v : Object.values(v)) queue.push([x, depth + 1])
    if (queue.length > PARSE_LIMITS.nodes) return `holds more than ${PARSE_LIMITS.nodes} values`
  }
  return null
}

function typeError(spec: FieldSpec, v: unknown): string | null {
  if (v === null) return spec.nullable || spec.default === undefined ? null : 'may not be empty'
  switch (spec.type) {
    case 'string':
      return typeof v === 'string' ? null : 'is text'
    case 'number':
      return typeof v === 'number' && Number.isFinite(v) ? null : 'is a number'
    case 'boolean':
      return typeof v === 'boolean' ? null : 'is true or false'
    case 'list':
      return Array.isArray(v) ? null : 'is a list'
    case 'object':
      return v && typeof v === 'object' && !Array.isArray(v) ? null : 'is a map'
    default:
      return null
  }
}

function parseData(
  kind: KindDef,
  raw: unknown,
  where: string,
  refusals: PlanRefusal[],
  file: string
): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    refusals.push({ file, code: 'BAD_OBJECT', message: `${where} is not a map of fields.` })
    return null
  }
  const data = raw as Record<string, unknown>
  let ok = true
  for (const f of Object.keys(data)) {
    const spec = Object.hasOwn(kind.fields, f) ? kind.fields[f] : undefined
    if (!spec) {
      refusals.push({
        file,
        code: 'UNKNOWN_FIELD',
        message: `${where}: unknown field “${said(f)}”.`
      })
      ok = false
      continue
    }
    if (spec.secret) {
      if (data[f] !== SECRET_SET && data[f] !== SECRET_UNSET) {
        // Never echo the value: it may be a real credential someone pasted.
        refusals.push({
          file,
          code: 'SECRET_IN_REPO',
          message: `${where}: ${f} holds a value. Secrets never come from the repository — write “${SECRET_SET}” or “${SECRET_UNSET}”, and remove the value from the branch’s history.`
        })
        ok = false
      }
      continue
    }
    const bad = typeError(spec, data[f])
    if (bad) {
      refusals.push({ file, code: 'BAD_FIELD', message: `${where}: ${f} ${bad}.` })
      ok = false
    }
  }
  return ok ? withDefaults(kind.fields, data) : null
}

/** Repository files (path relative to the folder → text) → objects, with every refusal. */
export function parseFiles(files: Map<string, string>): {
  objects: CodeObject[]
  refusals: PlanRefusal[]
} {
  const objects: CodeObject[] = []
  const refusals: PlanRefusal[] = []
  const ids = new Set<string>()
  const yamlFiles = [...files]
    .filter(([p]) => /\.ya?ml$/.test(p))
    .sort(([a], [b]) => a.localeCompare(b))
  if (yamlFiles.length > PARSE_LIMITS.files)
    return {
      objects,
      refusals: [
        {
          code: 'TOO_MANY_FILES',
          message: `The folder holds ${yamlFiles.length} YAML files; the Hub reads at most ${PARSE_LIMITS.files}.`
        }
      ]
    }
  let total = 0
  for (const [rawPath, text] of yamlFiles) {
    const path = said(rawPath, 300)
    if (hasControl(rawPath)) {
      refusals.push({
        file: path,
        code: 'BAD_FILE',
        message: `A file name holds a line break or control character (${path}).`
      })
      continue
    }
    const bytes = Buffer.byteLength(text)
    total += bytes
    if (bytes > PARSE_LIMITS.fileBytes || total > PARSE_LIMITS.totalBytes) {
      refusals.push({
        file: path,
        code: 'FILE_TOO_BIG',
        message: `${path} is larger than the Hub reads (1 MB a file, 8 MB in all).`
      })
      continue
    }
    let doc: unknown
    try {
      doc = yaml.load(text, { schema: SCHEMA, filename: path })
    } catch (e) {
      const mark = (e as { mark?: { line?: number } }).mark
      refusals.push({
        file: path,
        code: 'BAD_YAML',
        message: `${path} is not valid YAML${mark?.line != null ? ` (line ${mark.line + 1})` : ''}.`
      })
      continue
    }
    if (doc == null) continue
    const problem = treeProblem(doc)
    if (problem) {
      refusals.push({ file: path, code: 'BAD_YAML', message: `${path} ${problem}.` })
      continue
    }
    if (typeof doc !== 'object' || Array.isArray(doc)) {
      refusals.push({ file: path, code: 'BAD_FILE', message: `${path} is not a map of sections.` })
      continue
    }
    const d = doc as Record<string, unknown>
    if (d.version !== CODE_VERSION) {
      refusals.push({
        file: path,
        code: 'BAD_VERSION',
        message: `${path} says version ${said(d.version ?? 'none', 20)}; this Hub reads version ${CODE_VERSION}.`
      })
      continue
    }
    const appMatch = APP_FILE_RE.exec(path)
    const app = appMatch ? appMatch[1] : null
    const allowed = KINDS.filter((k) =>
      app ? k.scope !== 'hub' : k.scope !== 'app' && k.file === path
    )
    if (!app && !allowed.length) {
      refusals.push({
        file: path,
        code: 'UNKNOWN_FILE',
        message: `${path} is not a file the Hub reads (apps/<app>.yaml, regions.yaml, runbooks.yaml, deploy-windows.yaml, freezes.yaml, read-only/*.yaml).`
      })
      continue
    }
    if (app && d.app === undefined)
      refusals.push({
        file: path,
        code: 'NO_APP_SECTION',
        message: `${path} has no “app” section (name, owners …).`
      })
    for (const [section, body] of Object.entries(d)) {
      if (section === 'version') continue
      const kind = allowed.find((k) => k.section === section)
      if (!kind) {
        refusals.push({
          file: path,
          code: 'UNKNOWN_SECTION',
          message: `${path}: unknown section “${said(section)}”.`
        })
        continue
      }
      const add = (name: string, raw: unknown) => {
        const where = `${path} ${section}${kind.shape === 'single' ? '' : ` → ${said(name, 120)}`}`
        if (!name.trim() || name.length > 500 || hasControl(name)) {
          refusals.push({
            file: path,
            code: 'BAD_NAME',
            message: `${where}: a name is 1–500 characters on one line, with no control characters.`
          })
          return
        }
        const data = parseData(kind, raw, where, refusals, path)
        if (!data) return
        const o: CodeObject = { kind: kind.key, app, name, data }
        const id = objectId(o)
        if (ids.has(id)) {
          refusals.push({ file: path, code: 'DUPLICATE', message: `${where} is written twice.` })
          return
        }
        ids.add(id)
        objects.push(o)
      }
      if (kind.shape === 'single') add(kind.key === 'app' ? (app as string) : kind.key, body)
      else if (!body || typeof body !== 'object' || Array.isArray(body))
        refusals.push({
          file: path,
          code: 'BAD_SECTION',
          message: `${path}: ${section} is a map (name → fields).`
        })
      else for (const [name, raw] of Object.entries(body as Record<string, unknown>)) add(name, raw)
    }
  }
  return { objects, refusals }
}
