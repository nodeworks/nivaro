import { db } from '../db/index.js'
import type { User } from '../types.js'
import { getAllowedFields } from './permissions.js'
import { prepareOwnerGroups } from './pipeline-engine.js'

/**
 * The owner-impact preview for a non-admin holder of core.pipelines.edit_owner_matrix: every
 * filter must name a field they may read on each collection the preview may count (bound to the
 * pipeline, or holding its instances), hop by hop along a dotted path (a many-to-one into another
 * collection is judged there). Fails closed. Null = allowed.
 */
export async function ownerImpactFilterRefusal(
  user: User,
  templateId: string,
  filters: unknown,
  stateId?: string | null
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
  // Every collection the preview may count: the ones bound to the pipeline AND the ones its
  // instances (in this step) live in — a binding can be gone while instances remain. None, or
  // one that cannot be judged, refuses: this check never fails open.
  const collections = new Set<string>()
  try {
    const bound = (await db('nivaro_workflow_bindings')
      .where({ template: templateId })
      .select('collection')) as Array<{ collection: string | null }>
    const iq = db('nivaro_workflow_instances').where({ template: templateId })
    if (stateId) iq.where({ current_state: stateId })
    const inst = (await iq.distinct('collection')) as Array<{ collection: string | null }>
    for (const r of [...bound, ...inst]) if (r.collection) collections.add(String(r.collection))
  } catch {
    return 'The pipeline could not be checked.'
  }
  if (collections.size === 0) return 'This pipeline has no list to preview.'
  if (fields.length === 0) return null
  const bound = [...collections].map((collection) => ({ collection }))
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
