import { db } from '../db/index.js'
import type { User } from '../types.js'
import { getAllowedFields } from './permissions.js'
import { prepareOwnerGroups } from './pipeline-engine.js'

/**
 * The owner-impact preview for a non-admin holder of core.pipelines.edit_owner_matrix: every
 * filter must name a field they may read on each collection bound to the pipeline, hop by hop
 * along a dotted path (a many-to-one into another collection is judged there). Null = allowed.
 */
export async function ownerImpactFilterRefusal(
  user: User,
  templateId: string,
  filters: unknown
): Promise<string | null> {
  let fields: string[]
  try {
    fields = prepareOwnerGroups([
      {
        id: 'preview',
        template: templateId,
        state: '',
        name: 'preview',
        filters: JSON.stringify(Array.isArray(filters) ? filters : []),
        sort: 0,
        is_default: false,
        priority: 0,
        max_wip: null
      } as never
    ]).filterFields
  } catch {
    return 'These filters cannot be read.'
  }
  if (fields.length === 0) return null
  const bound = (await db('nivaro_workflow_bindings')
    .where({ template: templateId })
    .select('collection')) as Array<{ collection: string }>
  const readable = new Map<string, Set<string> | '*'>()
  const readOf = async (c: string) => {
    let r = readable.get(c)
    if (!r) {
      const list = (await getAllowedFields(user, 'read', c).catch(() => [])) as string[]
      r = list.includes('*') ? '*' : new Set(list.map((f) => String(f)))
      readable.set(c, r)
    }
    return r
  }
  for (const { collection } of bound) {
    for (const path of fields) {
      let c: string | null = String(collection)
      for (const seg of String(path).split('.')) {
        if (!c) return `You cannot filter on ${path}.`
        const r = await readOf(c)
        if (r !== '*' && !r.has(seg)) return `You cannot filter on ${path}.`
        const rel = (await db('nivaro_relations')
          .where({ many_collection: c, many_field: seg })
          .first('one_collection')) as { one_collection: string | null } | undefined
        c = rel?.one_collection ? String(rel.one_collection) : null
      }
    }
  }
  return null
}
