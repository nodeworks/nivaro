import { ErrorNotice } from '@nivaro/shared'
import { AlertTriangle, Check, Circle } from 'lucide-react'
import { Link } from 'react-router'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import {
  type PartnerHost,
  type PartnerOrg,
  type PartnerView,
  type PartnerWorkspace,
  useInstanceCloud,
  usePartnerHosts,
  usePartnerOrgs,
  usePartnerViews
} from './api'
import { groupWarnings } from './CollectionsTab'
import { PRIMARY, Section } from './ui'

export interface SetupStep {
  key: string
  done: boolean
  /** Set up but with something to fix (amber), as opposed to not started. */
  warn?: boolean
  title: string
  detail: string
  /** The tab that fixes it (path segment). */
  tab: string
  action: string
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/**
 * What a partner portal needs before partners can use it, worked out from what is stored. Each
 * step names the one tab that fixes it.
 */
export function setupSteps(input: {
  workspace: PartnerWorkspace
  hosts: PartnerHost[]
  views: PartnerView[]
  orgs: PartnerOrg[]
  cloud: boolean
}): SetupStep[] {
  const { workspace, hosts, views, orgs, cloud } = input
  const live = hosts.filter((h) => h.status === 'active' && (cloud || h.has_proof))
  const pendingHost = hosts.find((h) => h.status !== 'disabled' && !live.includes(h))
  const seen = views.filter((v) => v.readable.length > 0)
  const warned = seen.filter((v) => v.warnings?.length)
  const activeOrgs = orgs.filter((o) => o.status === 'active')
  return [
    {
      key: 'address',
      done: live.length > 0,
      title: live.length ? `Portal is live at ${live[0].hostname}` : 'Portal web address',
      detail: live.length
        ? `${plural(live.length, 'address', 'addresses')} active`
        : pendingHost
          ? cloud || pendingHost.has_proof
            ? `${pendingHost.hostname} is added but not set Live yet.`
            : `${pendingHost.hostname} needs its security key, then set it Live.`
          : 'Add the address partners will sign in on.',
      tab: 'hosts',
      action: live.length ? 'View' : 'Set up'
    },
    {
      key: 'role',
      done: !!workspace.partner_role,
      title: workspace.partner_role ? 'Partner role is set' : 'Partner role',
      detail: workspace.partner_role
        ? 'Partners read and act through this role, within the visible fields.'
        : 'Without a role partners read nothing. Pick a role with no app or admin access.',
      tab: 'settings',
      action: workspace.partner_role ? 'View' : 'Pick a role'
    },
    {
      key: 'collections',
      done: seen.length > 0 && warned.length === 0,
      warn: warned.length > 0,
      title: !seen.length
        ? 'What partners see'
        : warned.length
          ? 'What partners see needs a look'
          : 'Partners can see records',
      detail: !seen.length
        ? 'Pick a collection and the fields partners see.'
        : warned.length
          ? `${warned[0].collection}: ${groupWarnings(warned[0].warnings ?? [])[0]}${
              warned.length > 1
                ? ` (and ${plural(warned.length - 1, 'more collection', 'more collections')})`
                : ''
            }`
          : seen
              .map((v) => `${v.collection} (${plural(v.readable.length, 'field', 'fields')})`)
              .join(', '),
      tab: 'collections',
      action: !seen.length ? 'Pick fields' : warned.length ? 'Check' : 'View'
    },
    {
      key: 'companies',
      done: activeOrgs.length > 0,
      title: activeOrgs.length
        ? `${plural(activeOrgs.length, 'company', 'companies')} can use the portal`
        : 'Companies',
      detail: activeOrgs.length
        ? 'Invite people from each company on the Companies tab.'
        : 'Add the first company, then invite its people.',
      tab: 'organisations',
      action: activeOrgs.length ? 'View' : 'Add a company'
    }
  ]
}

export function SetupTab({ workspace }: { workspace: PartnerWorkspace }) {
  const hosts = usePartnerHosts(workspace.id)
  const views = usePartnerViews(workspace.id)
  const orgs = usePartnerOrgs(workspace.id)
  const cloud = useInstanceCloud()
  const failed = hosts.isError ? hosts : views.isError ? views : orgs.isError ? orgs : null
  if (failed)
    return (
      <ErrorNotice error={failed.error} what='the portal setup' onRetry={() => failed.refetch()} />
    )
  if (!hosts.data || !views.data || !orgs.data) return <Skeleton className='h-64 w-full' />

  const steps = setupSteps({
    workspace,
    hosts: hosts.data,
    views: views.data,
    orgs: orgs.data,
    cloud: cloud.data === true
  })
  const left = steps.filter((s) => !s.done).length
  const next = steps.find((s) => !s.done)?.key
  return (
    <Section
      title={
        left
          ? `${plural(left, 'step', 'steps')} left before partners can use it`
          : 'Ready for partners'
      }
      description={
        left
          ? 'Each step opens the tab that finishes it.'
          : 'Everything partners need is in place. Use Preview to check what a company sees.'
      }
    >
      <ol aria-label='Setup steps' className='divide-y divide-slate-100 dark:divide-border'>
        {steps.map((s) => (
          <li
            key={s.key}
            className='flex items-start gap-3 px-4 py-3 transition-colors hover:bg-slate-50 dark:hover:bg-muted/40'
          >
            <span
              className={cn(
                'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full',
                s.done
                  ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                  : s.warn
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-slate-400 dark:text-muted-foreground'
              )}
            >
              {s.done ? (
                <Check className='h-3.5 w-3.5' strokeWidth={2.5} aria-label='Done' />
              ) : s.warn ? (
                <AlertTriangle className='h-4 w-4' aria-label='Needs a look' />
              ) : (
                <Circle className='h-4 w-4' aria-label='To do' />
              )}
            </span>
            <div className='min-w-0 flex-1'>
              <p className='text-[13px] font-medium text-slate-900 dark:text-foreground'>
                {s.title}
              </p>
              <p className='mt-0.5 break-words text-[12px] text-slate-500 dark:text-muted-foreground'>
                {s.detail}
              </p>
            </div>
            <Link
              to={`/workspaces/${workspace.id}/partner/${s.tab}`}
              className={cn(
                'inline-flex h-8 shrink-0 items-center rounded-md px-2.5 text-[12px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan',
                s.done
                  ? 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-muted-foreground dark:hover:bg-muted dark:hover:text-foreground'
                  : s.key === next
                    ? PRIMARY
                    : 'border border-slate-200 bg-white text-slate-800 hover:bg-slate-50 dark:border-border dark:bg-transparent dark:text-foreground dark:hover:bg-muted'
              )}
            >
              {s.action}
              <span className='sr-only'>: {s.title}</span>
            </Link>
          </li>
        ))}
      </ol>
    </Section>
  )
}
