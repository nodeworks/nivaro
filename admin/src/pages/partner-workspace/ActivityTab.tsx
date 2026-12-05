import { ErrorNotice } from '@nivaro/shared'
import { Download } from 'lucide-react'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import {
  type PartnerWorkspace,
  partnerApi,
  toastPartnerError,
  usePartnerActivity,
  usePartnerOrgs,
  when,
  withJsonErrorBody
} from './api'
import { Empty, FieldLabel, Picker, Section, TableShell, TD, TH } from './ui'

/** "partner_record_read" → "Record read". */
const actionLabel = (a: string) => {
  const s = a.replace(/^partner_/, '').replace(/_/g, ' ')
  return s.charAt(0).toUpperCase() + s.slice(1)
}

export function ActivityTab({ workspace }: { workspace: PartnerWorkspace }) {
  const orgs = usePartnerOrgs(workspace.id)
  const [org, setOrg] = useState('')
  const activity = usePartnerActivity(workspace.id, org)
  const [exporting, setExporting] = useState(false)
  const orgName = orgs.data?.find((o) => o.id === org)?.name ?? 'organisation'

  const exportCsv = async () => {
    setExporting(true)
    try {
      const blob = await partnerApi.activityCsv(workspace.id, org)
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `partner-activity-${orgName.replace(/[^\w-]+/g, '-').toLowerCase()}.csv`
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (err) {
      // The request asked for a blob, so a refusal's JSON body arrives as one: read it back.
      toastPartnerError(await withJsonErrorBody(err), 'Could not export the activity')
    } finally {
      setExporting(false)
    }
  }

  return (
    <Section
      title='Partner activity'
      description='Sign-ins, downloads, writes, moves, comments and shares, one organisation at a time. Opening a record counts once per person per day.'
      actions={
        <Button
          type='button'
          variant='outline'
          size='sm'
          className='h-8 text-[12px]'
          disabled={!org || exporting}
          onClick={exportCsv}
        >
          <Download className='h-3.5 w-3.5' />
          {exporting ? 'Exporting…' : 'Export CSV'}
        </Button>
      }
    >
      <div className='border-b border-slate-100 p-4 dark:border-border'>
        <div className='sm:max-w-xs'>
          <FieldLabel>Organisation</FieldLabel>
          <Picker
            ariaLabel='Organisation'
            value={org}
            onChange={setOrg}
            options={(orgs.data ?? []).map((o) => ({ value: o.id, label: o.name }))}
            placeholder={orgs.data?.length === 0 ? 'No organisations yet' : 'Pick an organisation'}
            disabled={orgs.data?.length === 0}
          />
        </div>
      </div>
      {!org ? (
        <Empty title='Pick an organisation'>Its latest 500 events show here, newest first.</Empty>
      ) : activity.isError ? (
        <div className='p-4'>
          <ErrorNotice
            error={activity.error}
            what='the activity'
            onRetry={() => activity.refetch()}
          />
        </div>
      ) : activity.isLoading ? (
        <div className='space-y-2 p-4'>
          <Skeleton className='h-8 w-full' />
          <Skeleton className='h-8 w-full' />
          <Skeleton className='h-8 w-full' />
        </div>
      ) : !activity.data?.length ? (
        <Empty title='Nothing yet'>
          Nobody from this organisation has done anything that is logged.
        </Empty>
      ) : (
        <TableShell scroll>
          <thead>
            <tr>
              <th className={TH}>When</th>
              <th className={TH}>Who</th>
              <th className={TH}>What</th>
              <th className={TH}>Record</th>
            </tr>
          </thead>
          <tbody>
            {activity.data.map((r) => (
              <tr key={r.id}>
                <td
                  className={`${TD} whitespace-nowrap tabular-nums text-slate-500 dark:text-muted-foreground`}
                >
                  {when(r.createdAt)}
                </td>
                <td className={TD}>{r.userName}</td>
                <td className={TD}>{actionLabel(r.action)}</td>
                <td className={`${TD} font-mono text-[11px]`}>
                  {r.collection ? `${r.collection}${r.item ? ` #${r.item}` : ''}` : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </TableShell>
      )}
    </Section>
  )
}
