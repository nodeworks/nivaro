import { ErrorNotice, QueryErrorState } from '@nivaro/shared'
import { useMutation, useQuery } from '@tanstack/react-query'
import { ArrowUpRight, Play, Sparkles } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { HubEnvTag } from '@/components/hub-brand/HubBits'
import { Skeleton } from '@/components/ui/skeleton'
import { cn, formatDateTime } from '@/lib/utils'
import { fetchHubApp, hubError, hubKeys } from '../hub-api'
import { Field, ghostButton, SectionCard, segmentButton, segmentGroup } from '../hub-parts'
import { SafeAnswer } from '../insight/SafeAnswer'
import { type Prefill, RunbookLauncher, RunList, RunView } from '../runbooks/RunbookParts'
import {
  type Candidate,
  type CandidateKind,
  fetchIncidentRuns,
  fetchLikelyCause,
  runbookKeys,
  summarizeCause
} from '../runbooks/runbook-api'
import type { IncidentDetail } from './incident-api'

/**
 * The incident's operations column (Hub program 2): "Likely cause" — what changed in the six
 * hours before the incident opened, scored the same way every time, each with its evidence and a
 * suggestion — and "Runbooks", the named buttons a person may run from here (each step through
 * its own button's route, as them). A suggestion only fills the runbook form; nothing starts
 * until the person types the environment key. The AI summary is optional and labelled.
 */

const KIND_WORDS: Record<CandidateKind, string> = {
  deploy: 'Deploy',
  rollback: 'Rollback',
  shared_upgrade: 'Shared upgrade',
  config_promotion: 'Config',
  move: 'Move',
  scale: 'Scaling',
  resource_change: 'Outside resource',
  drift: 'Drift',
  certificate: 'Certificate / DNS',
  provider: 'Connection',
  new_errors: 'New errors',
  capacity: 'Load',
  smoke_failed: 'Smoke checks'
}

/** "12 min before" / "3 min after" the incident opened. */
function relativeToOpen(at: string, opened: string): string {
  const mins = Math.round((Date.parse(opened) - Date.parse(at)) / 60_000)
  const abs = Math.abs(mins)
  const words = abs < 60 ? `${abs} min` : `${Math.floor(abs / 60)} h ${abs % 60} min`
  if (abs === 0) return 'as it opened'
  return mins > 0 ? `${words} before` : `${words} after`
}

function ScoreMeter({ score }: { score: number }) {
  return (
    <span
      className='inline-flex shrink-0 items-center gap-1.5'
      data-tip='How closely it lines up with the incident: time, place and outcome (0–100)'
    >
      <span
        aria-hidden
        className='relative h-1.5 w-10 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700'
      >
        <span
          className={cn(
            'absolute inset-y-0 left-0 rounded-full',
            score >= 50 ? 'bg-red-500' : score >= 25 ? 'bg-amber-500' : 'bg-slate-400'
          )}
          style={{ width: `${Math.max(6, score)}%` }}
        />
      </span>
      <span className='text-[11px] tabular-nums text-slate-600 dark:text-slate-300'>
        <span className='sr-only'>Score </span>
        {score}
      </span>
    </span>
  )
}

function CandidateRow({
  c,
  openedAt,
  canRun,
  onSuggest
}: {
  c: Candidate
  openedAt: string
  canRun: boolean
  onSuggest: (p: Prefill & { envId: number }) => void
}) {
  const s = c.suggestion
  return (
    <li className='grid gap-1 border-b border-slate-100 px-4 py-3 last:border-0 dark:border-border'>
      <div className='flex flex-wrap items-center gap-x-2 gap-y-1'>
        <span className='text-[11px] font-medium text-slate-500 dark:text-muted-foreground'>
          {KIND_WORDS[c.kind]}
        </span>
        <span className='text-[11px] text-slate-400 dark:text-slate-500' aria-hidden>
          ·
        </span>
        <time
          dateTime={c.at}
          data-tip={formatDateTime(c.at)}
          className='text-[11px] tabular-nums text-slate-500 dark:text-muted-foreground'
        >
          {relativeToOpen(c.at, openedAt)}
        </time>
        {c.environment_key && <HubEnvTag envKey={c.environment_key} />}
        {c.failed && (
          <span className='text-[11px] font-medium text-red-700 dark:text-red-300'>failed</span>
        )}
        <span className='ml-auto'>
          <ScoreMeter score={c.score} />
        </span>
      </div>
      <p className='m-0 text-[13px] font-medium leading-snug text-slate-900 dark:text-foreground'>
        {c.title}
      </p>
      {c.evidence.length > 0 && (
        <ul className='m-0 list-none space-y-0.5 p-0 text-[12px] text-slate-600 dark:text-slate-300'>
          {c.evidence.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      )}
      {s && (
        <div className='pt-1'>
          {s.runbook && canRun ? (
            <button
              type='button'
              className={cn(ghostButton, 'h-7 px-2 text-nvr-cyan')}
              onClick={() =>
                onSuggest({
                  key: s.runbook?.key ?? '',
                  params: s.runbook?.params,
                  envId: s.runbook?.environment_id ?? 0,
                  nonce: Date.now()
                })
              }
            >
              <Play className='h-3 w-3' aria-hidden /> {s.label}…
            </button>
          ) : s.link ? (
            <Link
              to={s.link}
              className='inline-flex items-center gap-1 text-[12px] font-medium text-nvr-cyan underline-offset-2 hover:underline'
            >
              {s.label} <ArrowUpRight className='h-3 w-3' aria-hidden />
            </Link>
          ) : null}
        </div>
      )}
    </li>
  )
}

function AiSummary({ incidentId, available }: { incidentId: number; available: boolean }) {
  const go = useMutation({ mutationFn: () => summarizeCause(incidentId) })
  if (!available)
    return (
      <p className='m-0 border-t border-slate-100 px-4 py-2.5 text-[11.5px] text-slate-500 dark:border-border dark:text-muted-foreground'>
        AI is not set up on this Hub, so there is no written summary. The list is the Hub’s own
        reading of its records.
      </p>
    )
  return (
    <div className='border-t border-slate-100 px-4 py-3 dark:border-border'>
      {go.data ? (
        <div className='space-y-1.5'>
          <p className='m-0 flex items-center gap-1.5 text-[11px] font-medium text-violet-700 dark:text-violet-300'>
            <Sparkles className='h-3 w-3' aria-hidden /> AI summary — check it against the evidence
            above
          </p>
          <div className='text-[12.5px] text-slate-800 dark:text-foreground'>
            <SafeAnswer text={go.data.summary} />
          </div>
        </div>
      ) : (
        <div className='flex flex-wrap items-center gap-2'>
          <button
            type='button'
            className={ghostButton}
            disabled={go.isPending}
            onClick={() => go.mutate()}
          >
            <Sparkles className='h-3.5 w-3.5' aria-hidden />
            {go.isPending ? 'Writing…' : 'Explain with AI'}
          </button>
          <span className='text-[11px] text-slate-500 dark:text-muted-foreground'>
            Reads only this list; uses your AI allowance.
          </span>
          {go.isError && (
            <div className='w-full'>
              <ErrorNotice
                description={hubError(go.error, 'The AI summary could not be made')}
                onRetry={() => go.mutate()}
              />
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function LikelyCauseCard({
  inc,
  onSuggest,
  canRun
}: {
  inc: IncidentDetail
  onSuggest: (p: Prefill & { envId: number }) => void
  canRun: boolean
}) {
  const q = useQuery({
    queryKey: runbookKeys.cause(inc.id),
    queryFn: () => fetchLikelyCause(inc.id),
    refetchInterval: inc.status === 'open' ? 60_000 : false
  })
  return (
    <SectionCard
      title='Likely cause'
      description='What changed in the six hours before this incident opened, closest in time and place first. Suggestions only fill in a runbook; you start it.'
    >
      {q.isPending ? (
        <Skeleton className='m-4 h-24' />
      ) : q.isError ? (
        <div className='p-4'>
          <QueryErrorState
            error={q.error}
            what='the likely cause'
            onRetry={() => void q.refetch()}
          />
        </div>
      ) : (
        <>
          {q.data.candidates.length === 0 ? (
            <p className='m-0 px-4 py-3 text-[12.5px] text-slate-600 dark:text-slate-300'>
              The Hub saw no deploy, move, scaling, configuration, certificate or error change in
              the six hours before this incident. Look at the app itself and the services it calls.
            </p>
          ) : (
            <ol className='m-0 list-none p-0'>
              {q.data.candidates.map((c) => (
                <CandidateRow
                  key={c.id}
                  c={c}
                  openedAt={inc.opened_at}
                  canRun={canRun}
                  onSuggest={onSuggest}
                />
              ))}
            </ol>
          )}
          {q.data.skipped.length > 0 && (
            <p className='m-0 border-t border-slate-100 px-4 py-2 text-[11px] text-slate-500 dark:border-border dark:text-muted-foreground'>
              Not read on this Hub: {q.data.skipped.join(', ')}.
            </p>
          )}
          {q.data.candidates.length > 0 && (
            <AiSummary incidentId={inc.id} available={q.data.ai_available} />
          )}
        </>
      )}
    </SectionCard>
  )
}

function RunbooksCard({
  inc,
  envId,
  setEnvId,
  prefill
}: {
  inc: IncidentDetail
  envId: number | null
  setEnvId: (id: number) => void
  prefill: Prefill | null
}) {
  const app = useQuery({
    queryKey: hubKeys.app(inc.app_id),
    queryFn: () => fetchHubApp(inc.app_id)
  })
  const runs = useQuery({
    queryKey: runbookKeys.incidentRuns(inc.id),
    queryFn: () => fetchIncidentRuns(inc.id),
    refetchInterval: 15_000
  })
  const [openRun, setOpenRun] = useState<number | null>(null)
  const envs = (app.data?.environments ?? []).filter(
    (e) => String(e.status ?? '').toLowerCase() !== 'archived'
  )
  return (
    <SectionCard
      title='Runbooks'
      description='Named steps you may run from here. Each one runs as you, through the same checks as its own button, and lands on the timeline.'
    >
      <div className='space-y-4 p-4'>
        {envs.length > 1 && (
          <Field id={`inc-${inc.id}-rb-env`} label='Environment'>
            <fieldset className={cn(segmentGroup, 'flex w-fit')} id={`inc-${inc.id}-rb-env`}>
              <legend className='sr-only'>Environment</legend>
              {envs.map((e) => (
                <button
                  key={e.id}
                  type='button'
                  aria-pressed={envId === e.id}
                  className={segmentButton(envId === e.id)}
                  onClick={() => setEnvId(e.id)}
                >
                  {e.key}
                </button>
              ))}
            </fieldset>
          </Field>
        )}
        {envId != null ? (
          <RunbookLauncher
            key={envId}
            envId={envId}
            incidentId={inc.status === 'open' ? inc.id : null}
            prefill={prefill}
          />
        ) : app.isPending ? (
          <Skeleton className='h-16' />
        ) : (
          <p className='m-0 text-[12.5px] text-slate-600 dark:text-slate-300'>
            Pick the environment to run against.
          </p>
        )}
      </div>
      {(runs.data?.length ?? 0) > 0 && (
        <div className='border-t border-slate-200 dark:border-border'>
          <p className='m-0 px-4 pt-3 pb-1 text-[12px] font-medium text-slate-700 dark:text-foreground'>
            Run from this incident
          </p>
          <RunList
            runs={runs.data ?? []}
            selected={openRun}
            onPick={(id) => setOpenRun((x) => (x === id ? null : id))}
            empty=''
          />
          {openRun != null && (
            <div className='border-t border-slate-100 p-4 dark:border-border'>
              <RunView id={openRun} />
            </div>
          )}
        </div>
      )}
    </SectionCard>
  )
}

/** Likely cause + Runbooks for one incident (owners and administrators). */
export function IncidentOps({ inc }: { inc: IncidentDetail }) {
  const app = useQuery({
    queryKey: hubKeys.app(inc.app_id),
    queryFn: () => fetchHubApp(inc.app_id)
  })
  const [envId, setEnvId] = useState<number | null>(inc.environment_id)
  const [prefill, setPrefill] = useState<Prefill | null>(null)
  const runbooksRef = useRef<HTMLDivElement>(null)
  // Default: the incident's environment, else the app's last (production-most) one.
  useEffect(() => {
    if (envId != null) return
    const envs = app.data?.environments ?? []
    const prod = envs.find((e) => e.key === 'production') ?? envs.at(-1)
    if (prod) setEnvId(prod.id)
  }, [app.data, envId])
  return (
    <>
      <LikelyCauseCard
        inc={inc}
        canRun={inc.status === 'open'}
        onSuggest={(p) => {
          if (p.envId) setEnvId(p.envId)
          setPrefill({ key: p.key, params: p.params, nonce: p.nonce })
          requestAnimationFrame(() =>
            runbooksRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
          )
        }}
      />
      <div ref={runbooksRef} className='scroll-mt-4'>
        <RunbooksCard inc={inc} envId={envId} setEnvId={setEnvId} prefill={prefill} />
      </div>
    </>
  )
}
