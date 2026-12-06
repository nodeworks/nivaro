import { ConfirmButton, ErrorNotice } from '@nivaro/shared'
import { Share2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SimpleSelect } from '@/components/ui/simple-select'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import {
  MAY_OPTIONS,
  type PartnerMay,
  type PartnerShare,
  type PartnerWorkspace,
  partnerApi,
  toastPartnerError,
  usePartnerMutation,
  usePartnerOrgs,
  usePartnerSharesByOrg,
  usePartnerSharesByRecord,
  usePartnerViews,
  when
} from './api'
import {
  Empty,
  FieldLabel,
  Picker,
  PRIMARY,
  Section,
  StatusPill,
  TableShell,
  TD,
  TH,
  WIDE
} from './ui'

/** The sharing field's label: the server's, else the key title-cased ("supplier_id" -> "Supplier Id"). */
export function shareFieldLabel(s: Pick<PartnerShare, 'fieldLabel' | 'sourceRef'>): string {
  const label = s.fieldLabel?.trim()
  if (label) return label
  const key = (s.sourceRef ?? '').trim()
  if (!key) return 'Sharing field'
  return key
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ')
}

/** Where a hand or code share came from, in plain words: "Added automatically · Dec 4". */
export function shareSourceText(s: Pick<PartnerShare, 'source' | 'createdAt'>): string {
  const how = s.source === 'code' ? 'Added automatically' : 'Added by hand'
  return s.createdAt ? `${how} · ${when(s.createdAt)}` : how
}

/** The tooltip on an automatic share: which extension or flow made it. */
export function shareCodeTip(ref: string | null): string {
  const r = (ref ?? '').trim()
  if (r.startsWith('ext:')) return `By the ${r.slice(4)} extension`
  if (r.startsWith('flow:')) return 'By a flow'
  return r ? `By ${r}` : 'By a flow or an extension'
}

const mayLabel = (m: PartnerMay) => MAY_OPTIONS.find((o) => o.value === m)?.label ?? m

export function ShareTable({
  query,
  show
}: {
  query: {
    data?: PartnerShare[]
    isLoading: boolean
    isError: boolean
    error: unknown
    refetch: () => unknown
  }
  show: 'org' | 'record'
}) {
  const unshare = usePartnerMutation((id: number) => partnerApi.unshare(id))
  const fieldRow = (s: PartnerShare) =>
    s.source === 'field' || s.removable === false || s.id == null
  if (query.isError)
    return (
      <div className='p-4'>
        <ErrorNotice error={query.error} what='the shares' onRetry={() => query.refetch()} />
      </div>
    )
  if (query.isLoading)
    return (
      <div className='p-4'>
        <Skeleton className='h-10 w-full' />
      </div>
    )
  if (!query.data?.length)
    return (
      <Empty title='No shares'>
        {show === 'org'
          ? 'Nothing was shared with this company by hand or by a flow. Records it reaches through a sharing field show under By record.'
          : 'No company sees this record: nothing was shared by hand or by a flow, and no sharing field names one.'}
      </Empty>
    )
  return (
    <TableShell>
      <thead>
        <tr>
          <th className={TH}>{show === 'org' ? 'Record' : 'Company'}</th>
          <th className={TH}>Access</th>
          <th className={`${TH} ${WIDE}`}>Why they see it</th>
          <th className={`${TH} ${WIDE}`}>Expires</th>
          <th className={TH}>
            <span className='sr-only'>Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {query.data.map((s) => (
          <tr
            key={`${s.source}:${s.orgId}:${s.id ?? `${s.collection}:${s.item}`}`}
            className={cn(s.expired && 'opacity-60')}
          >
            <td className={TD}>
              {show === 'org' ? (
                <span className='font-mono'>
                  {s.collection}{' '}
                  <span className='text-slate-400 dark:text-muted-foreground'>#</span>
                  {s.item}
                </span>
              ) : (
                s.orgName || s.orgId
              )}
            </td>
            <td className={TD}>{mayLabel(s.may)}</td>
            <td className={`${TD} ${WIDE}`}>
              {s.source === 'field' ? (
                <span data-share-source='field'>
                  <StatusPill status='active' label={`Named in ${shareFieldLabel(s)}`} />
                </span>
              ) : (
                <span
                  data-share-source={s.source}
                  data-tip={s.source === 'code' ? shareCodeTip(s.sourceRef) : undefined}
                  className='text-[12px] text-slate-700 dark:text-foreground'
                >
                  {shareSourceText(s)}
                </span>
              )}
            </td>
            <td className={`${TD} ${WIDE} whitespace-nowrap`}>
              {s.expired ? (
                <StatusPill status='expired' />
              ) : s.expiresAt ? (
                when(s.expiresAt)
              ) : (
                'Never'
              )}
            </td>
            <td className={cn(TD, !fieldRow(s) && 'text-right')}>
              {fieldRow(s) ? (
                <span
                  data-share-field-why=''
                  className='block max-w-[18rem] text-left text-[12px] leading-snug text-slate-600 dark:text-muted-foreground'
                >
                  Follows the {shareFieldLabel(s)} field on the record. Change that field to stop
                  sharing.
                </span>
              ) : (
                <ConfirmButton
                  title='Stop sharing'
                  confirmLabel='Stop sharing?'
                  disabled={unshare.isPending}
                  onConfirm={() =>
                    unshare.mutate(s.id as number, {
                      onSuccess: () => toast.success('Share removed'),
                      onError: (err) => toastPartnerError(err, 'Could not remove the share')
                    })
                  }
                  className='inline-flex h-8 items-center rounded-md border border-slate-200 px-2.5 text-[12px] font-medium text-slate-700 hover:bg-slate-50 dark:border-border dark:text-foreground dark:hover:bg-muted'
                  armedClassName='border-red-600 bg-red-600 text-white hover:bg-red-700 dark:bg-red-600 dark:text-white'
                >
                  Stop sharing
                </ConfirmButton>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </TableShell>
  )
}

export function SharesTab({ workspace }: { workspace: PartnerWorkspace }) {
  const orgs = usePartnerOrgs(workspace.id)
  const views = usePartnerViews(workspace.id)
  const [by, setBy] = useState<'org' | 'record'>('org')
  const [org, setOrg] = useState('')
  const [collection, setCollection] = useState('')
  const [item, setItem] = useState('')
  const [form, setForm] = useState({
    org: '',
    collection: '',
    item: '',
    may: 'read' as PartnerMay,
    expires: ''
  })
  const byOrg = usePartnerSharesByOrg(by === 'org' ? org : '')
  const byRecord = usePartnerSharesByRecord(
    by === 'record' ? collection : '',
    by === 'record' ? item.trim() : ''
  )
  const orgOptions = (orgs.data ?? []).map((o) => ({ value: o.id, label: o.name }))
  const collectionOptions = (views.data ?? []).map((v) => ({
    value: v.collection,
    label: v.collection
  }))
  const share = usePartnerMutation(() =>
    partnerApi.share({
      org: form.org,
      collection: form.collection,
      item: form.item.trim(),
      may: form.may,
      expires_at: form.expires ? new Date(`${form.expires}T23:59:59`).toISOString() : null
    })
  )

  return (
    <>
      <Section
        title='Who sees what'
        description='Every record a company can see, and why: added by hand, added automatically, or named in a field on the record.'
        actions={
          <fieldset
            aria-label='List shares by'
            className='m-0 inline-flex min-w-0 rounded-md border border-slate-200 p-0.5 dark:border-border'
          >
            {(
              [
                ['org', 'By company'],
                ['record', 'By record']
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type='button'
                aria-pressed={by === k}
                onClick={() => setBy(k)}
                className={cn(
                  'rounded px-2.5 py-1 text-[12px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan',
                  by === k
                    ? 'bg-accent text-slate-900 dark:text-foreground'
                    : 'text-slate-500 hover:text-slate-800 dark:text-muted-foreground dark:hover:text-foreground'
                )}
              >
                {label}
              </button>
            ))}
          </fieldset>
        }
      >
        <div className='grid gap-3 border-b border-slate-100 p-4 sm:grid-cols-2 dark:border-border'>
          {by === 'org' ? (
            <div>
              <FieldLabel>Company</FieldLabel>
              <Picker
                ariaLabel='Company'
                value={org}
                onChange={setOrg}
                options={orgOptions}
                placeholder='Pick a company'
              />
            </div>
          ) : (
            <>
              <div>
                <FieldLabel>Collection</FieldLabel>
                <Picker
                  ariaLabel='Collection'
                  value={collection}
                  onChange={setCollection}
                  options={collectionOptions}
                  placeholder='Pick a collection'
                />
              </div>
              <div>
                <FieldLabel>Record ID</FieldLabel>
                <Input
                  value={item}
                  onChange={(e) => setItem(e.target.value)}
                  className='h-9 font-mono text-[12px]'
                  aria-label='Record id'
                  placeholder='42'
                />
              </div>
            </>
          )}
        </div>
        {(by === 'org' ? org : collection && item.trim()) ? (
          <ShareTable query={by === 'org' ? byOrg : byRecord} show={by} />
        ) : (
          <Empty title={by === 'org' ? 'Pick a company' : 'Pick a collection and a record'}>
            The records it can see list here, with why.
          </Empty>
        )}
      </Section>

      <Section
        title='Share a record'
        description='The company is told when a record is shared with it.'
      >
        <form
          className='grid gap-3 p-4 md:grid-cols-2 xl:grid-cols-[1fr_1fr_120px_180px_160px_auto] xl:items-end'
          onSubmit={(e) => {
            e.preventDefault()
            share.mutate(undefined, {
              onSuccess: (r) => {
                toast.success(
                  r.created
                    ? 'Record shared'
                    : r.changed
                      ? 'Share updated'
                      : 'Already shared that way'
                )
                setForm((f) => ({ ...f, item: '' }))
              },
              onError: (err) => toastPartnerError(err, 'Could not share the record')
            })
          }}
        >
          <div>
            <FieldLabel>Company</FieldLabel>
            <Picker
              ariaLabel='Share with company'
              value={form.org}
              onChange={(v) => setForm((f) => ({ ...f, org: v }))}
              options={orgOptions}
              placeholder='Pick a company'
            />
          </div>
          <div>
            <FieldLabel>Collection</FieldLabel>
            <Picker
              ariaLabel='Share collection'
              value={form.collection}
              onChange={(v) => setForm((f) => ({ ...f, collection: v }))}
              options={collectionOptions}
              placeholder={
                collectionOptions.length ? 'Pick a collection' : 'No collection has a view'
              }
              disabled={!collectionOptions.length}
            />
          </div>
          <div>
            <FieldLabel>Record ID</FieldLabel>
            <Input
              value={form.item}
              onChange={(e) => setForm((f) => ({ ...f, item: e.target.value }))}
              className='h-9 font-mono text-[12px]'
              aria-label='Share record id'
            />
          </div>
          <div>
            <FieldLabel>Access</FieldLabel>
            <SimpleSelect
              ariaLabel='Share level'
              value={form.may}
              onChange={(v) => setForm((f) => ({ ...f, may: v as PartnerMay }))}
              options={MAY_OPTIONS}
              className='h-9 text-[12px]'
            />
          </div>
          <div>
            <FieldLabel>Expires (optional)</FieldLabel>
            <Input
              type='date'
              value={form.expires}
              onChange={(e) => setForm((f) => ({ ...f, expires: e.target.value }))}
              className='h-9 text-[12px] dark:[color-scheme:dark]'
              aria-label='Expires'
            />
          </div>
          <Button
            type='submit'
            size='sm'
            className={PRIMARY}
            disabled={!form.org || !form.collection || !form.item.trim() || share.isPending}
          >
            <Share2 className='h-3.5 w-3.5' />
            {share.isPending ? 'Sharing…' : 'Share'}
          </Button>
        </form>
      </Section>
    </>
  )
}
