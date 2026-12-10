/**
 * Host display rows: a `__host_<key>__` layout placement shows a read-only value the HOST
 * app draws (lib/placement-behaviour.ts isHostDisplayField). The host registers a
 * component under `<key>` once at boot; the record form and the read view hand it the
 * form's live draft (an unsaved record included) and the record id. Nothing is stored or
 * written. An unregistered key shows a dash, so a layout shared by two apps stays safe.
 *
 *   registerHostDisplay('efp-net-terms', NetTermsValue)
 *
 * A host BLOCK (`{ block: true }`) is a whole panel instead of a value: the form draws it
 * bare across its section or tab (no label row, no input box), so a host can hand a layout
 * its own cards (EFP's bid Overview and Vendor panels) and an admin places them, in any
 * section or tab, from the layout editor's Add panel, which lists every registered key.
 *
 *   registerHostDisplay('efp-bid-overview', BidOverviewBlock, { block: true, label: 'Bid overview' })
 */
import type { ReactNode } from 'react'

export interface HostDisplayProps {
  /** The form's current values (read view: the stored record). */
  draft: Record<string, unknown>
  /** The record id, or null / 'new' while it is being created. */
  itemId: string | null
  collection: string
  /** The placement, `__host_<key>__`. */
  field: string
}

export type HostDisplayComponent = (props: HostDisplayProps) => ReactNode

export interface HostDisplayOptions {
  /** A whole panel: drawn bare across its section or tab, with no label row or input box. */
  block?: boolean
  /** The name the layout editor shows (default: the key). */
  label?: string
  /** One line under the name in the editor's Add panel. */
  hint?: string
}

export interface HostDisplayEntry extends HostDisplayOptions {
  key: string
}

const registry = new Map<string, HostDisplayComponent>()
const options = new Map<string, HostDisplayOptions>()
const listeners = new Set<() => void>()
let version = 0

export function registerHostDisplay(
  key: string,
  component: HostDisplayComponent,
  opts?: HostDisplayOptions
): void {
  if (!key || typeof component !== 'function') return
  registry.set(key, component)
  options.set(key, {
    block: opts?.block === true,
    label: typeof opts?.label === 'string' && opts.label.trim() ? opts.label.trim() : undefined,
    hint: typeof opts?.hint === 'string' && opts.hint.trim() ? opts.hint.trim() : undefined
  })
  version++
  for (const l of listeners) l()
}

export function getHostDisplay(key: string | null | undefined): HostDisplayComponent | null {
  return key ? (registry.get(key) ?? null) : null
}

/** What the host said about this key, or null when nothing registered it. */
export function getHostDisplayOptions(key: string | null | undefined): HostDisplayOptions | null {
  return key ? (options.get(key) ?? null) : null
}

/** Every registered key with its options, by name: the layout editor's Add panel lists them. */
export function listHostDisplays(): HostDisplayEntry[] {
  return [...options.entries()]
    .map(([key, o]) => ({ key, ...o }))
    .sort((a, b) => (a.label ?? a.key).localeCompare(b.label ?? b.key))
}

/** For useSyncExternalStore: a registration after mount redraws the rows. */
export function subscribeHostDisplays(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}
export function hostDisplaysVersion(): number {
  return version
}
