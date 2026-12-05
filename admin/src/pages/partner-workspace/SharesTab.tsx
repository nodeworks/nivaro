import { ConfirmButton, ErrorNotice, toastError } from '@nivaro/shared'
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

const mayLabel = (m: PartnerMay) => MAY_OPTIONS.find((o) => o.value === m)?.label ?? m

function ShareTable({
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
        Records reached through a sharing field do not show here: the field itself is the share.
      </Empty>
    )
  return (
    <TableShell>
      <thead>
        <tr>
          <th className={TH}>{show === 'org' ? 'Record' : 'Organisation'}</th>
          <th className={TH}>May</th>
          <th className={`${TH} ${WIDE}`}>Source</th>
          <th className={`${TH} ${WIDE}`}>Expires</th>
          <th className={TH}>
            <span className='sr-only'>Actions</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {query.data.map((s) => (
          <tr key={s.id} className={cn(s.expired && 'opacity-60')}>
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
              {s.source === 'code' ? (
                <span data-tip={s.sourceRef ?? undefined}>
                  <StatusPill status='used' label='Flow' />
                </span>
              ) : (
                <StatusPill status='disabled' label='By hand' />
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
            <td className={`${TD} text-right`}>
              <ConfirmButton
                title='Stop sharing'
                confirmLabel='Stop sharing?'
                disabled={unshare.isPending}
                onConfirm={() =>
                  unshare.mutate(s.id, {
                    onSuccess: () => toast.success('Share removed'),
                    onError: (err) => toastError(err, 'Could not remove the share')
                  })
                }
                className='inline-flex h-8 items-center rounded-md border border-slate-200 px-2.5 text-[12px] font-medium text-slate-700 hover:bg-slate-50 dark:border-border dark:text-foreground dark:hover:bg-muted'
                armedClassName='border-red-600 bg-red-600 text-white hover:bg-red-700 dark:bg-red-600 dark:text-white'
              >
                Stop sharing
              </ConfirmButton>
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
        title='Shares'
        description='Shares made by hand or by a flow. They add to what sharing fields already give.'
        actions={
          <div
            role='tablist'
            aria-label='List shares by'
            className='inline-flex rounded-md border border-slate-200 p-0.5 dark:border-border'
          >
            {(
              [
                ['org', 'By organisation'],
                ['record', 'By record']
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type='button'
                role='tab'
                aria-selected={by === k}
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
          </div>
        }
      >
        <div className='grid gap-3 border-b border-slate-100 p-4 sm:grid-cols-2 dark:border-border'>
          {by === 'org' ? (
            <div>
              <FieldLabel>Organisation</FieldLabel>
              <Picker
                ariaLabel='Organisation'
                value={org}
                onChange={setOrg}
                options={orgOptions}
                placeholder='Pick an organisation'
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
                <FieldLabel>Record id</FieldLabel>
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
          <Empty title={by === 'org' ? 'Pick an organisation' : 'Pick a collection and a record'}>
            Its shares list here, with where each came from.
          </Empty>
        )}
      </Section>

      <Section
        title='Share a record'
        description='The organisation is told when a record is shared with it.'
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
              onError: (err) => toastError(err, 'Could not share the record')
            })
          }}
        >
          <div>
            <FieldLabel>Organisation</FieldLabel>
            <Picker
              ariaLabel='Share with organisation'
              value={form.org}
              onChange={(v) => setForm((f) => ({ ...f, org: v }))}
              options={orgOptions}
              placeholder='Pick an organisation'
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
            <FieldLabel>Record id</FieldLabel>
            <Input
              value={form.item}
              onChange={(e) => setForm((f) => ({ ...f, item: e.target.value }))}
              className='h-9 font-mono text-[12px]'
              aria-label='Share record id'
            />
          </div>
          <div>
            <FieldLabel>May</FieldLabel>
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
