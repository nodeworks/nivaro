import { useSyncExternalStore } from 'react'

/** Below Tailwind's `md` breakpoint: phones (and a phone-narrow window). */
export const BELOW_MD_QUERY = '(max-width: 767px)'
/** Below Tailwind's `sm` breakpoint (640 px): a phone held upright. */
export const BELOW_SM_QUERY = '(max-width: 639px)'

function mediaList(query: string): MediaQueryList | null {
  try {
    if (typeof window === 'undefined' || !window.matchMedia) return null
    return window.matchMedia(query)
  } catch {
    return null
  }
}

function subscriber(query: string) {
  return (onChange: () => void): (() => void) => {
    const mql = mediaList(query)
    if (!mql) return () => {}
    mql.addEventListener?.('change', onChange)
    return () => mql.removeEventListener?.('change', onChange)
  }
}

const subscribeMd = subscriber(BELOW_MD_QUERY)
const subscribeSm = subscriber(BELOW_SM_QUERY)
const snapshotMd = () => mediaList(BELOW_MD_QUERY)?.matches ?? false
const snapshotSm = () => mediaList(BELOW_SM_QUERY)?.matches ?? false

/** True while the window is narrower than `md` (768 px); follows resizes and rotation. */
export function useBelowMd(): boolean {
  return useSyncExternalStore(subscribeMd, snapshotMd, () => false)
}

/** True while the window is narrower than `sm` (640 px); follows resizes and rotation. */
export function useBelowSm(): boolean {
  return useSyncExternalStore(subscribeSm, snapshotSm, () => false)
}
