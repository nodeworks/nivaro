import { useEffect, useRef } from 'react'
import { getLayoutSlot, type LayoutSlotHandle } from '../../lib/layout-slots'
import { cn } from '../../lib/utils'
import { useLayoutDesign } from '../layout-editor/design-context'

/**
 * Extension layout slot host (#425): mounts a window-registered DOM plugin as
 * a layout section. Resolution happens ONCE at mount (useRef — the hooks-order
 * rule from the field-interface registry applies here too); bundles register
 * during app bootstrap, so mount-time resolution is correct.
 *
 * A key no extension registered in THIS app renders nothing on the record page
 * (a layout serves several apps; the one that registers the panel shows it).
 * The layout editor keeps a placeholder so the placement can be found and moved.
 * `frameless`: placed inside a section or tab body, which is the card already.
 */
export function ExtLayoutSlot({
  slotKey,
  collection,
  itemId,
  draft,
  frameless = false
}: {
  slotKey: string
  collection: string
  itemId: string | null
  draft: Record<string, unknown>
  frameless?: boolean
}) {
  const design = useLayoutDesign()
  const elRef = useRef<HTMLDivElement>(null)
  const pluginRef = useRef(getLayoutSlot(slotKey))
  const handleRef = useRef<LayoutSlotHandle | void>(undefined)

  // biome-ignore lint/correctness/useExhaustiveDependencies: mounts once; update() carries changes
  useEffect(() => {
    const el = elRef.current
    const plugin = pluginRef.current
    if (!el || !plugin) return
    handleRef.current = plugin.mount(el, { collection, itemId, draft })
    return () => {
      handleRef.current?.destroy?.()
      el.innerHTML = ''
    }
  }, [])
  useEffect(() => {
    handleRef.current?.update?.({ collection, itemId, draft })
  }, [collection, itemId, draft])

  if (!pluginRef.current) {
    if (design == null) return null
    return (
      <div
        data-ext-slot-missing={slotKey}
        className='rounded-lg border border-dashed border-slate-200 px-4 py-3 text-[12px] text-slate-400 dark:border-border'
      >
        Extension slot "{slotKey}" — no extension has registered it in this app.
      </div>
    )
  }
  return (
    <div
      ref={elRef}
      data-ext-slot={slotKey}
      className={cn(
        !frameless &&
          'rounded-lg border border-slate-200 bg-white p-4 dark:border-border dark:bg-card'
      )}
    />
  )
}
