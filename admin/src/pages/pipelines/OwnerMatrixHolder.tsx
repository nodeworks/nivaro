import { createNivaro } from '@nivaro/sdk'
import { ItemEditAuthContext, NivaroProvider, OwnerMatrix, QueryErrorState } from '@nivaro/shared'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft, GitBranch, Grid3x3, Search } from 'lucide-react'
import { type ComponentProps, useState } from 'react'
import { useNavigate } from 'react-router'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { api } from '@/lib/api'
import { useAuth } from '@/lib/auth'
import { useGoBack } from '@/lib/nav'

/**
 * The pipelines pages for someone who holds `core.pipelines.edit_owner_matrix` and is not an
 * administrator: the pipelines by name, and one pipeline's owner matrix — nothing else of the
 * editor (its routes stay with administrators). Reads only the holder routes
 * (GET /pipelines/owner-matrix/templates, GET /pipelines/:id/owner-matrix/outline).
 */

type HolderTemplate = {
  id: string
  name: string
  description?: string | null
  color?: string | null
  collections: string[]
}

type MatrixProps = ComponentProps<typeof OwnerMatrix>
type Outline = HolderTemplate & {
  states: MatrixProps['states']
  bindings: MatrixProps['bindings']
}

const client = createNivaro(window.location.origin, { timeoutMs: 90_000 })

export function OwnerMatrixPipelineList() {
  const navigate = useNavigate()
  const [search, setSearch] = useState('')
  const { data, isLoading, error, refetch } = useQuery<HolderTemplate[]>({
    queryKey: ['pipeline-owner-matrix-templates'],
    queryFn: () =>
      api
        .get<{ data: HolderTemplate[] }>('/pipelines/owner-matrix/templates')
        .then((r) => r.data.data)
  })
  const q = search.trim().toLowerCase()
  const rows = (data ?? []).filter(
    (t) => !q || t.name.toLowerCase().includes(q) || (t.description ?? '').toLowerCase().includes(q)
  )

  return (
    <div className='flex flex-1 min-h-0 flex-col'>
      <div className='sticky top-0 z-10 shrink-0 border-b border-slate-200 bg-white px-6 py-4 dark:border-border dark:bg-card'>
        <h1 className='text-[17px] font-semibold tracking-[-0.01em] text-slate-900 dark:text-foreground'>
          Owner matrices
        </h1>
        <p className='mt-0.5 text-[12px] text-slate-500 dark:text-muted-foreground'>
          Pick a pipeline to change who owns each of its steps.
        </p>
      </div>
      <div className='flex flex-1 min-h-0 flex-col overflow-hidden bg-white dark:bg-card'>
        <div className='shrink-0 border-b border-slate-100 px-6 py-3 dark:border-border'>
          <div className='relative max-w-xs'>
            <Search className='absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400' />
            <Input
              className='h-8 pl-8 text-[13px]'
              placeholder='Filter pipelines…'
              aria-label='Filter pipelines'
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>
        <div className='flex-1 overflow-y-auto'>
          {error ? (
            <QueryErrorState error={error} what='pipelines' onRetry={() => void refetch()} />
          ) : isLoading ? (
            <div className='space-y-px p-6'>
              {[1, 2, 3].map((k) => (
                <div key={k} className='rounded-lg py-3'>
                  <Skeleton className='mb-2 h-4 w-1/3' />
                  <Skeleton className='h-3 w-1/4' />
                </div>
              ))}
            </div>
          ) : rows.length === 0 ? (
            <div className='flex flex-col items-center justify-center p-12 text-center'>
              <GitBranch className='mb-2 h-7 w-7 text-slate-300 dark:text-slate-600' />
              <p className='text-[12px] font-medium text-slate-500 dark:text-muted-foreground'>
                {search ? 'No matching pipelines' : 'No pipelines yet'}
              </p>
            </div>
          ) : (
            <ul className='divide-y divide-slate-100 dark:divide-border'>
              {rows.map((t) => (
                <li key={t.id}>
                  <button
                    type='button'
                    onClick={() => navigate(`/pipelines/${t.id}`)}
                    className='w-full px-6 py-3 text-left transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-nvr-cyan dark:hover:bg-muted/50'
                  >
                    <div className='mb-1 flex items-center gap-2'>
                      <span
                        aria-hidden
                        className='h-1.5 w-1.5 shrink-0 rounded-full'
                        style={{ backgroundColor: t.color || '#cbd5e1' }}
                      />
                      <span className='truncate text-[13px] font-medium text-slate-800 dark:text-slate-200'>
                        {t.name}
                      </span>
                    </div>
                    <div className='flex items-center gap-2 pl-3.5 text-[11px] text-slate-500 dark:text-muted-foreground'>
                      <span className='shrink-0 whitespace-nowrap'>
                        {t.collections.length} collection{t.collections.length === 1 ? '' : 's'}
                      </span>
                      {t.description && <span className='min-w-0 truncate'>· {t.description}</span>}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  )
}

export function OwnerMatrixOnlyEditor({ templateId }: { templateId: string }) {
  const goBack = useGoBack('/pipelines')
  const { user } = useAuth()
  const { data, isLoading, error, refetch } = useQuery<Outline>({
    queryKey: ['pipeline-owner-matrix-outline', templateId],
    queryFn: () =>
      api
        .get<{ data: Outline }>(`/pipelines/${templateId}/owner-matrix/outline`)
        .then((r) => r.data.data)
  })

  return (
    <div className='flex flex-1 min-h-0 flex-col'>
      <div className='sticky top-0 z-10 flex shrink-0 items-center gap-3 border-b border-slate-200 bg-white px-6 py-4 dark:border-border dark:bg-card'>
        <button
          type='button'
          onClick={goBack}
          aria-label='Back to pipelines'
          className='rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:hover:bg-muted dark:hover:text-foreground'
        >
          <ArrowLeft className='h-4 w-4' />
        </button>
        <div className='min-w-0'>
          <h1 className='truncate text-[17px] font-semibold tracking-[-0.01em] text-slate-900 dark:text-foreground'>
            {data?.name ?? 'Pipeline'}
          </h1>
          <p className='mt-0.5 flex items-center gap-1.5 text-[12px] text-slate-500 dark:text-muted-foreground'>
            <Grid3x3 className='h-3.5 w-3.5' aria-hidden />
            Owner matrix. The rest of this pipeline stays with administrators.
          </p>
        </div>
      </div>
      <div className='flex-1 overflow-y-auto bg-slate-50 p-4 sm:p-6 dark:bg-background'>
        {error ? (
          <QueryErrorState error={error} what='this pipeline' onRetry={() => void refetch()} />
        ) : isLoading || !data ? (
          <div className='space-y-2'>
            <Skeleton className='h-6 w-1/3' />
            <Skeleton className='h-48 w-full' />
          </div>
        ) : (
          <NivaroProvider client={client}>
            <ItemEditAuthContext.Provider
              value={{ isAdmin: false, userId: String(user?.id ?? '') }}
            >
              <div className='rounded-lg border border-slate-200 bg-white p-4 dark:border-border dark:bg-card'>
                <OwnerMatrix
                  templateId={templateId}
                  states={data.states}
                  bindings={data.bindings}
                />
              </div>
            </ItemEditAuthContext.Provider>
          </NivaroProvider>
        )}
      </div>
    </div>
  )
}
