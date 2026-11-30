import type { KindDef } from './kind.js'
import {
  appKind,
  checklistKind,
  costBudgetKind,
  deployWindowKind,
  environmentKind,
  freezeKind,
  onCallKind,
  rollbackRuleKind,
  smokeSuiteKind
} from './kinds-apps.js'
import {
  connectionKind,
  driverKind,
  notifyRouteKind,
  regionKind,
  resourceKind,
  runbookKind,
  statusPageKind
} from './kinds-hub.js'

/**
 * Every kind Hub as code knows, in apply order. A new kind (journeys, …) is one KindDef and one
 * line here: export, parse, plan, drift, apply and the page's kind lists all read this list.
 */
export const KINDS: readonly KindDef[] = [
  regionKind,
  appKind,
  environmentKind,
  deployWindowKind,
  freezeKind,
  checklistKind,
  rollbackRuleKind,
  smokeSuiteKind,
  onCallKind,
  costBudgetKind,
  runbookKind,
  driverKind,
  connectionKind,
  resourceKind,
  statusPageKind,
  notifyRouteKind
]

export function kindOf(key: string): KindDef | undefined {
  return KINDS.find((k) => k.key === key)
}

/** Kinds an admin may let auto-apply change. */
export const SAFE_KINDS: readonly string[] = KINDS.filter((k) => k.safe && k.mode === 'apply').map(
  (k) => k.key
)

/** Kinds that have a delete at all (an admin still has to allow it per kind). */
export const DELETABLE_KINDS: readonly string[] = KINDS.filter(
  (k) => k.deletable && k.mode === 'apply'
).map((k) => k.key)

/** The kinds list the page shows (what each one is and what the repository may do to it). */
export function kindsCatalog() {
  return KINDS.map((k) => ({
    key: k.key,
    label: k.label,
    section: k.section,
    file:
      k.scope === 'hub'
        ? k.file
        : k.scope === 'app'
          ? 'apps/<app>.yaml'
          : `apps/<app>.yaml, ${k.file}`,
    mode: k.mode,
    read_only_why: k.readOnlyWhy ?? null,
    safe: k.safe && k.mode === 'apply',
    deletable: k.deletable && k.mode === 'apply'
  }))
}
