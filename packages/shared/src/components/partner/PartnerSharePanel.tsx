import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Building2, Check, ChevronsUpDown, Link2, Loader2, Workflow, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { useNivaroClient } from '../../context'
import { del, post } from '../../lib/commands'
import { toastError } from '../../lib/error-toast'
import { cn, formatDate } from '../../lib/utils'
import { ErrorNotice } from '../ErrorNotice'
import { ConfirmButton } from '../profile/primitives'
import { Button } from '../ui/button'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList
} from '../ui/command'
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '../ui/popover'
import { SimpleSelect } from '../ui/SimpleSelect'
import {
  alreadySees,
  fetchPartnerRecordShares,
  type PartnerFieldShare,
  type PartnerMay,
  type PartnerOrgLite,
  type PartnerShareEntry,
  type PartnerShareRow,
  partnerShareKeys,
  shareEntries,
  usePartnerViewsFor
} from './partner-api'

/**
 * "Share with partners…" on a record page (administrators, v1): which partner organisations see this
 * record and why, with add and remove. An anchored popover beside the header button (the
 * helper-surface rule), never a centred dialog.
 *
 * Three reasons an organisation sees a record:
 *  - shared here by staff (manual) — removable;
 *  - shared by a flow or extension (code) — removable, though the flow may share it again;
 *  - named in the record's sharing field — NOT removable here: it follows that field, so the
 *    row says which field and that changing it is how to stop sharing.
 */

const MAY_LABEL: Record<PartnerMay, string> = {
  read: 'Can view',
  reply: 'Can view and reply',
  edit: 'Can edit'
}

const MAY_OPTIONS = [
  { value: 'read', label: 'View', description: 'Sees the fields their workspace shows' },
  { value: 'reply', label: 'View and reply', description: 'Also writes in their comment thread' },
  { value: 'edit', label: 'Edit', description: 'Also changes the fields their workspace lets them' }
]

export function PartnerSharePanel({
  open,
  onOpenChange,
  anchor,
  collection,
  item
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** What the popover sits beside: the Share button (or the More button it was picked from). */
  anchor: HTMLElement | null
  collection: string
  item: string
}) {
  const anchorRef = useMemo(() => ({ current: anchor }), [anchor])
  // Nothing in the record page's DOM until it is asked for.
  if (!open) return null
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor virtualRef={anchorRef as { current: HTMLElement }} />
      <PopoverContent
        align='end'
        collisionPadding={12}
        role='dialog'
        aria-label='Share with partner organisations'
        className='max-h-[min(var(--radix-popover-content-available-height,80vh),640px)] w-[420px] max-w-[calc(100vw-24px)] overflow-y-auto overscroll-contain p-0'
        data-partner-share-panel=''
      >
        <PartnerSharePanelBody collection={collection} item={item} />
      </PopoverContent>
    </Popover>
  )
}

/** The panel's content (also what the tests render). */
export function PartnerSharePanelBody({ collection, item }: { collection: string; item: string }) {
  const client = useNivaroClient()
  const qc = useQueryClient()
  const views = usePartnerViewsFor(collection, true)
  const viewList = views.data ?? []
  const record = useQuery({
    queryKey: partnerShareKeys.record(collection, item),
    queryFn: () => fetchPartnerRecordShares(client, collection, item, viewList),
    enabled: viewList.length > 0,
    staleTime: 0,
    retry: false
  })
  const entries = useMemo(
    () => (record.data ? shareEntries(record.data.rows, record.data.fieldShares) : []),
    [record.data]
  )
  const manyWorkspaces = viewList.length > 1
  const refresh = () =>
    qc.invalidateQueries({ queryKey: partnerShareKeys.record(collection, item) })

  const remove = useMutation({
    mutationFn: (id: number) => client.request(del(`/admin/partner/shares/${id}`)),
    onSuccess: (_r, id) => {
      const gone = entries.find((e) => e.kind === 'row' && e.row.id === id)
      toast.success(gone ? `No longer shared with ${gone.orgName}` : 'Share removed')
      void refresh()
    },
    onError: (err) => toastError(err, 'The share was not removed')
  })

  const loading = views.isLoading || (viewList.length > 0 && record.isLoading)
  const error = views.error ?? record.error

  return (
    <div className='text-slate-900 dark:text-slate-100'>
      <div className='px-4 pb-3 pt-3.5'>
        <p className='text-[13.5px] font-semibold'>Share with partner organisations</p>
        <p className='mt-0.5 text-[12px] leading-snug text-slate-500 dark:text-slate-400'>
          People at these organisations see this record on their partner site — only the fields
          their workspace shows.
        </p>
      </div>

      <div className='border-t border-slate-100 px-4 py-3 dark:border-border/60'>
        {loading ? (
          <div className='space-y-2' aria-busy='true'>
            {[0, 1].map((k) => (
              <div
                key={k}
                className='h-10 animate-pulse rounded-md bg-slate-100 dark:bg-[hsl(var(--nvr-skeleton))]'
              />
            ))}
          </div>
        ) : error ? (
          <ErrorNotice
            error={error}
            what='who this record is shared with'
            onRetry={() => {
              void views.refetch()
              void record.refetch()
            }}
          />
        ) : entries.length === 0 ? (
          // Nothing listed AND the sharing field unread is "can't tell", never "nobody".
          record.data?.fieldUnknown ? null : (
            <p
              className='py-2 text-[12.5px] text-slate-500 dark:text-slate-400'
              data-partner-share-empty
            >
              No organisation sees this record yet.
            </p>
          )
        ) : (
          <ul className='-mx-1 space-y-0.5' aria-label='Organisations that see this record'>
            {entries.map((e) => (
              <ShareRow
                key={e.key}
                entry={e}
                showWorkspace={manyWorkspaces}
                removing={remove.isPending && e.kind === 'row' && remove.variables === e.row.id}
                onRemove={(id) => remove.mutate(id)}
              />
            ))}
          </ul>
        )}
        {record.data?.fieldUnknown && (
          <p
            className={cn(
              'text-[11.5px] leading-snug text-amber-700 dark:text-amber-300',
              entries.length > 0 && 'mt-2'
            )}
            data-partner-share-field-unknown=''
          >
            {entries.length === 0
              ? 'Who sees this record could not be read, so an organisation may still see it.'
              : 'Who sees this record could not be fully read, so an organisation may be missing here.'}
          </p>
        )}
      </div>

      {record.data && (
        <AddShare
          collection={collection}
          item={item}
          orgs={record.data.orgs}
          rows={record.data.rows}
          fieldShares={record.data.fieldShares}
          workspaceName={(id) =>
            manyWorkspaces
              ? (viewList.find((v) => v.workspace.id.toLowerCase() === id.toLowerCase())?.workspace
                  .name ?? null)
              : null
          }
          onShared={refresh}
        />
      )}
    </div>
  )
}

function SourceLine({ entry }: { entry: PartnerShareEntry }) {
  if (entry.kind === 'field')
    return (
      <span className='inline-flex items-center gap-1'>
        <Link2 className='h-3 w-3' aria-hidden />
        From {entry.fieldLabel}
      </span>
    )
  if (entry.row.source === 'code')
    return (
      <span
        className='inline-flex items-center gap-1'
        data-tip={entry.row.sourceRef ? `Shared by ${entry.row.sourceRef}` : undefined}
      >
        <Workflow className='h-3 w-3' aria-hidden />
        Shared by a flow
      </span>
    )
  return <span>Shared by staff</span>
}

function ShareRow({
  entry,
  showWorkspace,
  removing,
  onRemove
}: {
  entry: PartnerShareEntry
  showWorkspace: boolean
  removing: boolean
  onRemove: (id: number) => void
}) {
  const row = entry.kind === 'row' ? entry.row : null
  const expired = row?.expired === true
  return (
    <li
      data-partner-share-row={entry.key}
      data-source={entry.kind === 'field' ? 'field' : entry.row.source}
      className='rounded-md px-1 py-1.5'
    >
      <div className='flex items-start gap-2.5'>
        <span className='mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-violet-50 text-violet-700 dark:bg-violet-500/15 dark:text-violet-200'>
          <Building2 className='h-3.5 w-3.5' aria-hidden />
        </span>
        <div className='min-w-0 flex-1'>
          <p className='truncate text-[13px] font-medium'>
            {entry.orgName}
            {showWorkspace && entry.kind === 'field' && (
              <span className='font-normal text-slate-500 dark:text-slate-400'>
                {' '}
                · {entry.workspaceName}
              </span>
            )}
          </p>
          <p className='mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11.5px] text-slate-500 dark:text-slate-400'>
            <span className={cn(expired && 'line-through')}>{MAY_LABEL[entry.may]}</span>
            <span aria-hidden>·</span>
            <SourceLine entry={entry} />
            {row?.expiresAt && (
              <>
                <span aria-hidden>·</span>
                {expired ? (
                  <span className='font-medium text-amber-700 dark:text-amber-300'>Expired</span>
                ) : (
                  <span>until {formatDate(row.expiresAt)}</span>
                )}
              </>
            )}
          </p>
          {entry.kind === 'field' && (
            <p
              className='mt-1 text-[11.5px] leading-snug text-slate-500 dark:text-slate-400'
              data-partner-share-field-why=''
            >
              Follows the {entry.fieldLabel} field on this record, so it can’t be removed here —
              change that field to stop sharing.
            </p>
          )}
        </div>
        {row && row.removable !== false && (
          <ConfirmButton
            onConfirm={() => onRemove(row.id)}
            disabled={removing}
            title={
              row.source === 'code'
                ? `Stop sharing with ${entry.orgName} (a flow shared it and may share it again)`
                : `Stop sharing with ${entry.orgName}`
            }
            confirmLabel='Remove?'
            className='inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium text-slate-500 transition-colors hover:bg-red-50 hover:text-red-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan disabled:opacity-50 dark:text-slate-400 dark:hover:bg-red-500/10 dark:hover:text-red-400'
            armedClassName='bg-red-600 text-white hover:bg-red-700 hover:text-white dark:bg-red-600 dark:text-white dark:hover:bg-red-700'
          >
            <span data-partner-share-remove='' className='inline-flex items-center gap-1'>
              {removing ? (
                <Loader2 className='h-3 w-3 animate-spin' aria-hidden />
              ) : (
                <X className='h-3 w-3' aria-hidden />
              )}
              Remove
            </span>
          </ConfirmButton>
        )}
      </div>
    </li>
  )
}

/** A searchable pick of an organisation (names search; ids never shown). */
function OrgPicker({
  orgs,
  value,
  onChange,
  workspaceName,
  seesWhy
}: {
  orgs: PartnerOrgLite[]
  value: string
  onChange: (id: string) => void
  workspaceName: (id: string) => string | null
  /** Why an organisation already sees the record (shown beside it); `locked` = field-driven,
   *  which a manual share must not duplicate, so it cannot be picked. */
  seesWhy: (id: string) => { text: string; locked: boolean } | null
}) {
  const [open, setOpen] = useState(false)
  const picked = orgs.find((o) => o.id === value)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type='button'
          variant='outline'
          role='combobox'
          aria-expanded={open}
          aria-label='Organisation'
          data-partner-share-org=''
          className='h-8 w-full justify-between px-2.5 text-[12.5px] font-normal'
        >
          <span className={cn('truncate', !picked && 'text-muted-foreground')}>
            {picked ? picked.name : 'Pick an organisation…'}
          </span>
          <ChevronsUpDown className='ml-1 h-3 w-3 shrink-0 opacity-50' aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align='start' className='w-[var(--radix-popover-trigger-width)] p-0'>
        <Command>
          <CommandInput placeholder='Search organisations…' className='h-8 text-[12.5px]' />
          <CommandList>
            <CommandEmpty className='py-3 text-center text-[12px] text-muted-foreground'>
              No organisation by that name
            </CommandEmpty>
            <CommandGroup>
              {orgs.map((o) => {
                const ws = workspaceName(o.workspace_id)
                const sees = seesWhy(o.id)
                return (
                  <CommandItem
                    key={o.id}
                    value={o.id}
                    keywords={[o.name, ...(ws ? [ws] : [])]}
                    disabled={sees?.locked === true}
                    data-partner-share-org-option={o.id}
                    data-sees={sees ? (sees.locked ? 'field' : 'share') : undefined}
                    onSelect={() => {
                      if (sees?.locked) return
                      onChange(o.id)
                      setOpen(false)
                    }}
                    className='text-[12.5px]'
                  >
                    <Check
                      className={cn(
                        'mr-2 h-3 w-3 shrink-0',
                        value === o.id ? 'opacity-100' : 'opacity-0'
                      )}
                      aria-hidden
                    />
                    <span className='min-w-0 flex-1'>
                      <span className='block truncate'>{o.name}</span>
                      {sees && (
                        <span className='block truncate text-[11px] text-muted-foreground'>
                          {sees.text}
                        </span>
                      )}
                    </span>
                    {ws && (
                      <span className='shrink-0 pl-2 text-[11px] text-muted-foreground'>{ws}</span>
                    )}
                  </CommandItem>
                )
              })}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

function endOfDayIso(date: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const d = new Date(`${date}T23:59:59`)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

function todayLocal(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function AddShare({
  collection,
  item,
  orgs,
  rows,
  fieldShares,
  workspaceName,
  onShared
}: {
  collection: string
  item: string
  orgs: PartnerOrgLite[]
  rows: PartnerShareRow[]
  fieldShares: PartnerFieldShare[]
  workspaceName: (id: string) => string | null
  onShared: () => void
}) {
  const client = useNivaroClient()
  const active = useMemo(
    () => orgs.filter((o) => o.status === 'active').sort((a, b) => a.name.localeCompare(b.name)),
    [orgs]
  )
  const [org, setOrg] = useState('')
  const [may, setMay] = useState<PartnerMay>('read')
  const [until, setUntil] = useState('')
  const seesWhy = (id: string) => {
    const s = alreadySees(id, rows, fieldShares)
    if (!s) return null
    // Field-driven first: it already gives access, and a manual share beside it would only
    // linger after the field changes.
    if (s.field) return { text: `Already sees it — from ${s.field.fieldLabel}`, locked: true }
    if (s.manual) return { text: 'Already shared by staff — pick to change access', locked: false }
    return { text: 'Already shared by a flow', locked: false }
  }
  const updating = !!org && alreadySees(org, rows, fieldShares)?.manual === true
  const share = useMutation({
    mutationFn: () =>
      client.request<{ data: { id: number; created: boolean; changed: boolean } }>(
        post('/admin/partner/shares', {
          org,
          collection,
          item,
          may,
          expires_at: until ? endOfDayIso(until) : null
        })
      ),
    onSuccess: (r) => {
      const name = active.find((o) => o.id === org)?.name ?? 'the organisation'
      const d = r?.data
      toast.success(
        d?.created
          ? `Shared with ${name}`
          : d?.changed
            ? `Access updated for ${name}`
            : `Already shared with ${name} this way`
      )
      setOrg('')
      setUntil('')
      setMay('read')
      onShared()
    },
    onError: (err) => toastError(err, 'The record was not shared')
  })
  if (active.length === 0)
    return (
      <div className='border-t border-slate-100 px-4 py-3 text-[12px] text-slate-500 dark:border-border/60 dark:text-slate-400'>
        No active organisation in the partner workspaces that show this collection. Add one under
        Workspaces → the partner workspace → Organisations.
      </div>
    )
  return (
    <form
      className='sticky bottom-0 z-10 space-y-1.5 border-t border-slate-100 bg-slate-50 px-3 pb-2.5 pt-2 sm:space-y-2.5 sm:px-4 sm:pb-4 sm:pt-3 dark:border-border/60 dark:bg-popover'
      data-partner-share-add=''
      onSubmit={(e) => {
        e.preventDefault()
        if (org && !share.isPending && !seesWhy(org)?.locked) share.mutate()
      }}
    >
      <p className='hidden text-[12px] font-medium text-slate-700 sm:block dark:text-slate-200'>
        Share with an organisation
      </p>
      <OrgPicker
        orgs={active}
        value={org}
        onChange={setOrg}
        workspaceName={workspaceName}
        seesWhy={seesWhy}
      />
      <div className='grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto]'>
        <SimpleSelect
          ariaLabel='Access'
          value={may}
          onChange={(v) => setMay(v as PartnerMay)}
          options={MAY_OPTIONS}
          className='h-8 w-full text-[12.5px]'
          triggerProps={{ 'data-partner-share-may': '' }}
        />
        <label className='flex h-8 items-center gap-1.5 rounded-md border border-input bg-background px-2 text-[12px] text-slate-500 focus-within:ring-2 focus-within:ring-nvr-cyan dark:text-slate-400'>
          <span>Until</span>
          <input
            type='date'
            value={until}
            min={todayLocal()}
            onChange={(e) => setUntil(e.target.value)}
            aria-label='Share until (optional)'
            className='h-7 min-w-0 bg-transparent text-[12px] text-slate-900 outline-none [color-scheme:light] dark:text-slate-100 dark:[color-scheme:dark]'
          />
        </label>
      </div>
      <div className='flex items-center justify-end gap-3 sm:justify-between'>
        <p className='hidden text-[11px] text-slate-500 sm:block dark:text-slate-400'>
          {until ? 'Access ends at the end of that day.' : 'No end date: shared until removed.'}
        </p>
        <Button
          type='submit'
          size='sm'
          disabled={!org || share.isPending}
          className='bg-nvr-cyan text-white hover:bg-nvr-cyan/90'
          data-partner-share-submit=''
        >
          {share.isPending ? 'Sharing…' : updating ? 'Update access' : 'Share'}
        </Button>
      </div>
    </form>
  )
}
