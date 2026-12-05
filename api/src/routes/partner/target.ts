import { partnerViewFor } from '../../services/partner/config.js'
import { PartnerRefusal } from '../../services/partner/errors.js'
import { partnerItemKey } from '../../services/partner/shares.js'
import {
  PARTNER_IDENT_RE,
  type PartnerCaller,
  type PartnerCollectionView,
  type PartnerMay
} from '../../services/partner/types.js'
import { partnerMayOn } from '../../services/partner/wall.js'

/** A record id in a path: plain ids and uuids only (anything else cannot exist = NOT_FOUND). */
export const PARTNER_PATH_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

/** The caller's view of `raw` (the path's collection); NOT_FOUND when there is none (an unknown,
 *  unconfigured or system collection), with no query beyond the cached config. */
export async function partnerViewOf(
  caller: PartnerCaller,
  raw: unknown
): Promise<PartnerCollectionView> {
  if (typeof raw !== 'string' || !PARTNER_IDENT_RE.test(raw)) throw new PartnerRefusal('NOT_FOUND')
  let view: PartnerCollectionView | null
  try {
    view = await partnerViewFor(caller.workspaceId, raw)
  } catch {
    throw new PartnerRefusal('BUSY')
  }
  if (!view || !PARTNER_IDENT_RE.test(view.collection)) throw new PartnerRefusal('NOT_FOUND')
  return view
}

/**
 * One record a partner route acts on (files, comments), judged in this order so a missing and a
 * walled record cost the same and answer the same NOT_FOUND:
 *  1. the collection has a view in the caller's workspace (else NOT_FOUND, no query);
 *  2. the wall on the id AS TYPED (`partnerMayOn`, one query shape whatever the row);
 *  3. only then the stored key (`partnerItemKey`, how the share tables spell the id: an exact
 *     match first, refused when several case variants exist), and the wall AGAIN on that key,
 *     whose answer is the one returned.
 * Never reads a table that has no view, nor a row the wall refused.
 */
export async function partnerRecordTarget(
  caller: PartnerCaller,
  rawCollection: unknown,
  rawId: unknown
): Promise<{ view: PartnerCollectionView; key: string; may: PartnerMay }> {
  const view = await partnerViewOf(caller, rawCollection)
  if (typeof rawId !== 'string' || !PARTNER_PATH_ID_RE.test(rawId))
    throw new PartnerRefusal('NOT_FOUND')
  if (!(await partnerMayOn(caller, view.collection, rawId))) throw new PartnerRefusal('NOT_FOUND')
  const key = await partnerItemKey(view.collection, rawId)
  if (key === null) throw new PartnerRefusal('NOT_FOUND')
  // Bound to the row the route acts on: the wall is judged again on the resolved key, and that
  // answer is the one used (a raw id that resolves to a row the org cannot see = NOT_FOUND).
  const may = await partnerMayOn(caller, view.collection, key)
  if (!may) throw new PartnerRefusal('NOT_FOUND')
  return { view, key, may }
}
