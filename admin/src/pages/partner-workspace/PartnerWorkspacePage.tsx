import { ErrorNotice, PartnerInsightsView } from '@nivaro/shared'
import { ArrowLeft, Handshake } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { Navigate, NavLink, useParams } from 'react-router'
import { Skeleton } from '@/components/ui/skeleton'
import { useGoBack } from '@/lib/nav'
import { cn } from '@/lib/utils'
import { ActivityTab } from './ActivityTab'
import { usePartnerWorkspace } from './api'
import { CollectionsTab } from './CollectionsTab'
import { HostsTab } from './HostsTab'
import { OrganisationsTab } from './OrganisationsTab'
import { PreviewTab } from './PreviewTab'
import { SettingsTab } from './SettingsTab'
import { SetupTab } from './SetupTab'
import { SharesTab } from './SharesTab'

// Path segments stay as they were (old links keep working); the labels are the plain words.
const TABS = [
  { key: 'setup', label: 'Setup' },
  { key: 'hosts', label: 'Web address' },
  { key: 'collections', label: 'What partners see' },
  { key: 'organisations', label: 'Companies' },
  { key: 'shares', label: 'Who sees what' },
  { key: 'activity', label: 'Activity' },
  { key: 'insights', label: 'Insights' },
  { key: 'preview', label: 'Preview' },
  { key: 'settings', label: 'Settings' }
] as const

type TabKey = (typeof TABS)[number]['key']

/**
 * A partner workspace's configuration (/workspaces/:id/partner/:tab). Each tab is a path segment;
 * everything reads and writes through /api/admin/partner/*.
 */
export function PartnerWorkspacePage() {
  const { id = '', tab } = useParams<{ id: string; tab?: string }>()
  const goBack = useGoBack('/workspaces')
  const ws = usePartnerWorkspace(id)
  const active = (TABS.find((t) => t.key === tab)?.key ?? null) as TabKey | null
  const nav = useRef<HTMLElement>(null)
  // On a narrow screen the strip scrolls: keep the open tab in view (re-run on each tab change).
  // biome-ignore lint/correctness/useExhaustiveDependencies: `active` is the trigger, not a read
  useEffect(() => {
    nav.current
      ?.querySelector('[aria-current="page"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [active])
  if (!active) return <Navigate to={`/workspaces/${id}/partner/setup`} replace />

  return (
    <div className='flex min-h-0 flex-1 flex-col'>
      <div className='sticky top-0 z-10 shrink-0 border-b border-slate-200 bg-white dark:border-border dark:bg-card'>
        <div className='flex items-center gap-3 px-4 pt-4 sm:px-6'>
          <button
            type='button'
            onClick={goBack}
            aria-label='Back to workspaces'
            data-tip='Back to workspaces'
            className='flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan dark:text-muted-foreground dark:hover:bg-muted dark:hover:text-foreground'
          >
            <ArrowLeft className='h-4 w-4' />
          </button>
          <div className='flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-violet-100 text-violet-700 dark:bg-violet-950/60 dark:text-violet-300'>
            <Handshake className='h-4 w-4' aria-hidden />
          </div>
          <div className='min-w-0 flex-1'>
            {ws.isLoading ? (
              <Skeleton className='h-5 w-48' />
            ) : (
              <h1 className='truncate text-[17px] font-semibold tracking-[-0.01em] text-slate-900 dark:text-foreground'>
                {ws.data?.name ?? 'Partner workspace'}
              </h1>
            )}
            <p className='truncate text-[12px] text-slate-500 dark:text-muted-foreground'>
              Partner portal
              {ws.data && (
                <>
                  {' · '}each company is one{' '}
                  <span className='font-mono'>{ws.data.org_collection}</span> record
                </>
              )}
            </p>
          </div>
        </div>
        <nav
          ref={nav}
          aria-label='Partner portal sections'
          className='-mb-px flex gap-1 overflow-x-auto px-4 pt-3 [mask-image:linear-gradient(to_right,black_calc(100%-28px),transparent)] [scrollbar-width:none] sm:px-6 md:[mask-image:none]'
        >
          {TABS.map((t) => (
            <NavLink
              key={t.key}
              to={`/workspaces/${id}/partner/${t.key}`}
              className={cn(
                'shrink-0 border-b-2 px-3 pb-2.5 pt-1 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-nvr-cyan',
                t.key === active
                  ? 'border-nvr-cyan text-slate-900 dark:text-foreground'
                  : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-muted-foreground dark:hover:text-foreground'
              )}
              aria-current={t.key === active ? 'page' : undefined}
            >
              {t.label}
            </NavLink>
          ))}
        </nav>
      </div>

      <div className='relative flex-1 overflow-y-auto bg-slate-50 dark:bg-background'>
        <div className='space-y-5 px-4 pb-20 pt-5 sm:px-6 sm:pt-6'>
          {ws.isError ? (
            <ErrorNotice
              error={ws.error}
              what='this partner workspace'
              onRetry={() => ws.refetch()}
              variant='page'
            />
          ) : !ws.data ? (
            <div className='space-y-3'>
              <Skeleton className='h-24 w-full' />
              <Skeleton className='h-40 w-full' />
            </div>
          ) : active === 'setup' ? (
            <SetupTab workspace={ws.data} />
          ) : active === 'hosts' ? (
            <HostsTab workspace={ws.data} />
          ) : active === 'collections' ? (
            <CollectionsTab workspace={ws.data} />
          ) : active === 'organisations' ? (
            <OrganisationsTab workspace={ws.data} />
          ) : active === 'shares' ? (
            <SharesTab workspace={ws.data} />
          ) : active === 'activity' ? (
            <ActivityTab workspace={ws.data} />
          ) : active === 'insights' ? (
            <PartnerInsightsView
              workspaceId={ws.data.id}
              title={`${ws.data.name} insights`}
              replayHref={(id) => `/analytics/replays?recording=${encodeURIComponent(id)}`}
              crashHref={(id) => `/issues/${id}`}
              trafficMapHref='/traffic-map'
            />
          ) : active === 'preview' ? (
            <PreviewTab workspace={ws.data} />
          ) : (
            <SettingsTab workspace={ws.data} />
          )}
        </div>
      </div>
    </div>
  )
}
