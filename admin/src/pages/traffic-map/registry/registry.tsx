import { Component, createContext, type ReactNode, useContext } from 'react'

/**
 * Shared plumbing for the Traffic Map plug-in registries (one file per registry beside this one).
 * Features push into a registry from their own module; `register` replaces by id so a hot reload
 * never doubles an entry.
 */
export interface Registered {
  id: string
  order?: number
}

/** Add (or replace, by id) an entry. */
export function register<T extends Registered>(list: T[], item: T): void {
  const i = list.findIndex((x) => x.id === item.id)
  if (i >= 0) list[i] = item
  else list.push(item)
}

/** Entries in display order: `order` ascending (default 100), then registration order. */
export function byOrder<T extends Registered>(list: readonly T[]): T[] {
  return list
    .map((x, i) => ({ x, i }))
    .sort((a, b) => (a.x.order ?? 100) - (b.x.order ?? 100) || a.i - b.i)
    .map((e) => e.x)
}

/**
 * Read-only map (special permission core.traffic_map.view, not an administrator): the holder
 * may read only the map itself (api routes/traffic-map.ts TRAFFIC_MAP_HOLDER_ROUTES). Every
 * plug-in control, panel, tile, menu and inspector part is left out — they act, or read routes
 * that stay with administrators — except these, which only change the view or read holder routes.
 * TrafficMap.tsx provides it (ReadOnlyMapContext) from the signed-in person.
 */
const READ_ONLY_SAFE: ReadonlySet<string> = new Set([
  'nodes',
  'pins-only',
  'topology-poller',
  'export-image',
  'copy-view'
])
/** True on a holder's read-only map. TrafficMap.tsx provides it; nothing writes module state. */
export const ReadOnlyMapContext = createContext(false)
export function useReadOnlyMap(): boolean {
  return useContext(ReadOnlyMapContext)
}

/** `byOrder`, minus what a read-only viewer never gets. Every UI registry reads through this. */
export function forViewer<T extends Registered>(list: readonly T[], readOnly: boolean): T[] {
  const ordered = byOrder(list)
  return readOnly ? ordered.filter((x) => READ_ONLY_SAFE.has(x.id)) : ordered
}

/** `applies` that throws counts as not applying. */
export function safeApplies(fn: () => boolean): boolean {
  try {
    return fn()
  } catch {
    return false
  }
}

/**
 * A feature's component that throws renders nothing — or `fallback` — (and warns once) instead
 * of taking the page down; `resetKey` changing (e.g. a new selection) gives it another try.
 */
export class FeatureBoundary extends Component<
  { id: string; resetKey?: string; children: ReactNode; fallback?: ReactNode },
  { failed: boolean; key?: string }
> {
  state: { failed: boolean; key?: string } = { failed: false, key: this.props.resetKey }
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }
  static getDerivedStateFromProps(
    props: { resetKey?: string },
    state: { failed: boolean; key?: string }
  ): { failed: boolean; key?: string } | null {
    return props.resetKey !== state.key ? { failed: false, key: props.resetKey } : null
  }
  componentDidCatch(err: unknown): void {
    // biome-ignore lint/suspicious/noConsole: one line per failing feature, the page keeps going
    console.warn(`[traffic-map] feature "${this.props.id}" failed to render`, err)
  }
  render(): ReactNode {
    return this.state.failed ? (this.props.fallback ?? null) : this.props.children
  }
}
