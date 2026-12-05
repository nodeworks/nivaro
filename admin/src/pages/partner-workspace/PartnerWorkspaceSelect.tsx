import { SimpleSelect } from '@/components/ui/simple-select'
import { usePartnerWorkspaces } from './api'

/**
 * Picks a partner workspace by id (flow steps). Empty = "whichever workspace shows the
 * collection". A stored id that is no longer a partner workspace stays visible so it is not
 * silently dropped.
 */
export function PartnerWorkspaceSelect({
  value,
  onChange,
  ariaLabel = 'Partner workspace'
}: {
  value: string
  onChange: (v: string) => void
  ariaLabel?: string
}) {
  const workspaces = usePartnerWorkspaces()
  const list = workspaces.data ?? []
  const options = [
    { value: '', label: 'The one that shows the collection' },
    ...list.map((w) => ({ value: w.id, label: w.name }))
  ]
  if (value && !list.some((w) => w.id.toLowerCase() === value.toLowerCase()))
    options.push({
      value,
      label: workspaces.isLoading ? 'Loading…' : `${value} (not a partner workspace)`
    })
  return <SimpleSelect value={value} onChange={onChange} options={options} ariaLabel={ariaLabel} />
}
