import type { FastifyInstance } from 'fastify'
import { db } from '../db/index.js'
import { requireAuth } from '../middleware/authenticate.js'
import { can } from '../services/permissions.js'
import { getLabels } from '../services/queues.js'

/**
 * Referenced-by (#644) — "what points AT this record".
 *
 * GET /referenced-by/:collection/:id walks nivaro_relations for plain M2O
 * relations whose one_collection is :collection (junction legs excluded —
 * they carry junction_field as the pairing marker, and their parent alias is
 * a different question), counts rows holding this record's id in the FK, and
 * returns up to 5 sample rows with display labels per relation.
 *
 * Many-to-many links count too (a purchase order's workflows, 2026-12-10: search showed the
 * workflow, the PO page did not): the junction rows holding this record's id name the far
 * records, which are then read AS THE CALLER like every other relation here.
 *
 * nivaro_relations is a CLAIM, not truth — every per-relation query is
 * try/caught and a broken relation degrades to a skip, never a 500.
 */

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const MAX_RELATIONS = 15
const MAX_SAMPLES = 5

interface RelRow {
  many_collection: string | null
  many_field: string | null
}

/** Most far-record ids one many-to-many link reads from its junction. */
const MAX_JUNCTION_IDS = 1000

export interface JunctionLink {
  /** The junction table. */
  junction: string
  /** Its column holding THIS record's id. */
  here: string
  /** Its column holding the far record's id. */
  there: string
  /** The far collection. */
  target: string
  /** The far collection's alias field back to this one (what the panel says "via"). */
  via: string
}

interface FullRelRow {
  many_collection: string | null
  many_field: string | null
  one_collection: string | null
  one_field: string | null
  junction_field: string | null
}

/**
 * Pure: the many-to-many links INTO `collection`, from the relation rows. A junction carries two
 * legs, each naming the other in `junction_field`: the leg whose one_collection is `collection`
 * holds this record's id; its partner names the far collection. Unsafe names, system tables and
 * half-pairs are skipped. Exported for tests.
 */
export function junctionLinksInto(collection: string, rows: FullRelRow[]): JunctionLink[] {
  const out: JunctionLink[] = []
  const seen = new Set<string>()
  for (const leg of rows) {
    if (leg.one_collection !== collection || !leg.junction_field) continue
    const junction = leg.many_collection
    const here = leg.many_field
    const there = leg.junction_field
    if (!junction || !here) continue
    const partner = rows.find(
      (r) =>
        r.many_collection === junction &&
        r.many_field === there &&
        r.junction_field === here &&
        !!r.one_collection
    )
    if (!partner?.one_collection) continue
    const target = partner.one_collection
    if (![junction, here, there, target].every((n) => IDENT_RE.test(n))) continue
    if (/^(nivaro|directus)_/i.test(target) || /^(nivaro|directus)_/i.test(junction)) continue
    const key = `${junction}.${here}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ junction, here, there, target, via: partner.one_field || junction })
  }
  return out
}

export async function referencedByRoutes(app: FastifyInstance) {
  app.get<{ Params: { collection: string; id: string } }>(
    '/:collection/:id',
    { preHandler: requireAuth },
    async (req, reply) => {
      const { collection, id } = req.params
      if (!IDENT_RE.test(collection) || /^(nivaro|directus)_/i.test(collection)) {
        return reply.code(400).send({ error: 'Business collections only' })
      }
      if (!req.isAdmin && !(await can(req.user!, 'read', collection))) {
        return reply.code(403).send({ error: 'Forbidden' })
      }

      const rels = (await db('nivaro_relations')
        .where({ one_collection: collection })
        .whereNull('junction_field')
        .select('many_collection', 'many_field')) as RelRow[]

      // Junction tables sometimes appear via corrupt legacy rows with a null
      // junction_field — anything that is a junction elsewhere is excluded.
      const junctionRows = (await db('nivaro_relations')
        .whereNotNull('junction_field')
        .select('many_collection')) as Array<{ many_collection: string | null }>
      const junctionCollections = new Set(
        junctionRows.map((r) => r.many_collection).filter(Boolean) as string[]
      )

      const seen = new Set<string>()
      const candidates = rels
        .filter((r): r is { many_collection: string; many_field: string } => {
          if (!r.many_collection || !r.many_field) return false
          if (!IDENT_RE.test(r.many_collection) || !IDENT_RE.test(r.many_field)) return false
          if (/^(nivaro|directus)_/i.test(r.many_collection)) return false
          if (junctionCollections.has(r.many_collection)) return false
          const key = `${r.many_collection}.${r.many_field}`
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
        .slice(0, MAX_RELATIONS)

      const links = junctionLinksInto(
        collection,
        (await db('nivaro_relations')
          .whereNotNull('junction_field')
          .select(
            'many_collection',
            'many_field',
            'one_collection',
            'one_field',
            'junction_field'
          )) as FullRelRow[]
      ).slice(0, MAX_RELATIONS)

      // Counts and samples resolve THROUGH readItems as the caller: a
      // referencing collection the user cannot read contributes nothing (its
      // existence is not disclosed), and RLS row filters + User Scopes bound
      // both the count and the sample ids — a raw count here would leak rows
      // the user's own list views hide.
      const { readItems } = await import('../services/items.js')
      const resolved = (
        await Promise.all(
          candidates.map(async (rel) => {
            try {
              if (!req.isAdmin && !(await can(req.user!, 'read', rel.many_collection))) return null
              const page = await readItems(req.user!, rel.many_collection, {
                filter: { [rel.many_field]: { _eq: id } },
                fields: ['id'],
                sort: ['-id'],
                limit: MAX_SAMPLES
              })
              const count = Number(page.total ?? 0)
              if (count === 0) return null
              return {
                collection: rel.many_collection,
                field: rel.many_field,
                count,
                sample_ids: (page.data as Array<{ id: string | number }>).map((r) => String(r.id))
              }
            } catch {
              // Stale relation row / unreadable table — skip, never fail the panel.
              return null
            }
          })
        )
      ).filter(Boolean) as Array<{
        collection: string
        field: string
        count: number
        sample_ids: string[]
      }>

      // Many-to-many: the junction names the far ids (pairs of ids only); the far records are
      // read as the caller, so a far record the caller cannot open is neither counted nor shown.
      // The junction itself is read raw (roles carry no policy on junction tables; the items
      // service reads them the same way for a many-to-many field), so it is read only when the
      // caller can open THIS record: then the links shown are what its own many-to-many field
      // would show them.
      const { readOne } = await import('../services/items.js')
      const selfVisible =
        links.length > 0 &&
        !!(await readOne(
          req.user!,
          collection,
          id,
          req.workspaceId ?? undefined,
          ['id'],
          req
        ).catch(() => null))
      const viaJunction = (
        await Promise.all(
          (selfVisible ? links : []).map(async (l) => {
            try {
              if (!req.isAdmin && !(await can(req.user!, 'read', l.target))) return null
              const farIds = (
                (await db(l.junction)
                  .where(l.here, id)
                  .whereNotNull(l.there)
                  .limit(MAX_JUNCTION_IDS)
                  .pluck(l.there)) as Array<string | number>
              ).map(String)
              if (farIds.length === 0) return null
              const page = await readItems(req.user!, l.target, {
                filter: { id: { _in: [...new Set(farIds)] } },
                fields: ['id'],
                sort: ['-id'],
                limit: MAX_SAMPLES
              })
              const count = Number(page.total ?? 0)
              if (count === 0) return null
              return {
                collection: l.target,
                field: l.via,
                count,
                sample_ids: (page.data as Array<{ id: string | number }>).map((r) => String(r.id))
              }
            } catch {
              return null
            }
          })
        )
      ).filter(Boolean) as typeof resolved
      // A far collection already listed through a plain link keeps both rows: they are
      // different links ("via" says which).
      resolved.push(...viaJunction)

      if (resolved.length === 0) return reply.send({ data: [] })

      // Labels + display names in one pass each.
      const labelMap = new Map<string, Set<string>>()
      for (const r of resolved) {
        const set = labelMap.get(r.collection) ?? new Set<string>()
        for (const sid of r.sample_ids) set.add(sid)
        labelMap.set(r.collection, set)
      }
      const labels = await getLabels(labelMap).catch(() => ({}) as Record<string, string>)
      const metaRows = (await db('nivaro_collections')
        .whereIn('collection', [...new Set(resolved.map((r) => r.collection))])
        .select('collection', 'display_name')
        .catch(() => [])) as Array<{ collection: string; display_name: string | null }>
      const displayNames = new Map(metaRows.map((m) => [m.collection, m.display_name]))

      const data = resolved
        .sort((a, b) => b.count - a.count)
        .map((r) => ({
          collection: r.collection,
          display_name: displayNames.get(r.collection) ?? null,
          field: r.field,
          count: r.count,
          samples: r.sample_ids.map((sid) => ({
            id: sid,
            // Empty display values (e.g. label field unset) fall back too —
            // `??` alone lets '' through and renders an invisible link.
            label: (labels[`${r.collection}:${sid}`] ?? '').trim() || `#${sid}`
          }))
        }))

      return reply.send({ data })
    }
  )
}
