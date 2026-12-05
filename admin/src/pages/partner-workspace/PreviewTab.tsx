import { ErrorNotice } from '@nivaro/shared'
import { Eye } from 'lucide-react'
import { useState } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import {
  describePartnerError,
  type PartnerWorkspace,
  previewCell,
  usePartnerOrgs,
  usePartnerPreview,
  usePartnerViews
} from './api'
import { Empty, FieldLabel, Picker, Section, TD, TH } from './ui'

const cell = previewCell

export function PreviewTab({ workspace }: { workspace: PartnerWorkspace }) {
  const orgs = usePartnerOrgs(workspace.id)
  const views = usePartnerViews(workspace.id)
  const [org, setOrg] = useState('')
  const [collection, setCollection] = useState('')
  const preview = usePartnerPreview(workspace.id, org, collection)
  const view = views.data?.find((v) => v.collection === collection)
  const rows = preview.data ?? []
  // Columns: the view's readable fields in their order, then anything else the answer carried.
  const columns = [
    ...(view?.readable ?? []),
    ...[...new Set(rows.flatMap((r) => Object.keys(r)))].filter(
      (k) => !(view?.readable ?? []).includes(k)
    )
  ]

  return (
    <Section
      title={
        <span className='flex items-center gap-2'>
          <Eye className='h-4 w-4 text-slate-400' aria-hidden /> View as a partner organisation
        </span>
      }
      description='What the organisation would get, read through the same wall and field view as the partner API. A stand-in for the organisation is used; no real partner account is signed in.'
    >
      <div className='border-b border-slate-100 p-4 dark:border-border'>
        <div className='grid gap-3 sm:grid-cols-2 lg:max-w-2xl'>
          <div>
            <FieldLabel>Organisation</FieldLabel>
            <Picker
              ariaLabel='Preview as organisation'
              value={org}
              onChange={setOrg}
              options={(orgs.data ?? []).map((o) => ({ value: o.id, label: o.name }))}
              placeholder='Pick an organisation'
            />
          </div>
          <div>
            <FieldLabel>Collection</FieldLabel>
            <Picker
              ariaLabel='Preview collection'
              value={collection}
              onChange={setCollection}
              options={(views.data ?? []).map((v) => ({
                value: v.collection,
                label: v.collection
              }))}
              placeholder={
                views.data?.length === 0 ? 'No collection has a view' : 'Pick a collection'
              }
              disabled={views.data?.length === 0}
            />
          </div>
        </div>
      </div>
      {!org || !collection ? (
        <Empty title='Pick an organisation and a collection'>
          The first 50 records the organisation can see show here, with only the fields in its view.
        </Empty>
      ) : preview.isError ? (
        <div className='p-4'>
          <ErrorNotice
            description={describePartnerError(preview.error, 'Couldn’t load the preview')}
            onRetry={() => preview.refetch()}
          />
        </div>
      ) : preview.isLoading ? (
        <div className='space-y-2 p-4'>
          <Skeleton className='h-8 w-full' />
          <Skeleton className='h-8 w-full' />
        </div>
      ) : rows.length === 0 ? (
        <Empty title='This organisation sees no records here'>
          Nothing in {collection} is shared with it, through a sharing field or a share.
        </Empty>
      ) : (
        <>
          <p className='px-4 pt-3 text-[11px] text-slate-500 dark:text-muted-foreground'>
            {rows.length} record{rows.length === 1 ? '' : 's'}
            {rows.length === 50 ? ' (first 50)' : ''} · {columns.length} field
            {columns.length === 1 ? '' : 's'} · read-only
          </p>
          <div className='relative overflow-x-auto'>
            <table className='w-full border-collapse text-[12px]'>
              <thead>
                <tr>
                  {columns.map((c) => (
                    <th key={c} className={`${TH} whitespace-nowrap font-mono`}>
                      {c}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={cell(r.id) || i}>
                    {columns.map((c) => (
                      <td
                        key={c}
                        className={`${TD} max-w-[280px] truncate tabular-nums`}
                        data-tip={cell(r[c]).length > 40 ? cell(r[c]) : undefined}
                      >
                        {r[c] == null ? (
                          <span className='text-slate-300 dark:text-slate-600'>—</span>
                        ) : (
                          cell(r[c])
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Section>
  )
}
