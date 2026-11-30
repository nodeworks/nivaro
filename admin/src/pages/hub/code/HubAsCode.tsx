import { ConfirmButton, QueryErrorState } from '@nivaro/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { GitBranch, GitPullRequestArrow, KeyRound, RefreshCw, Upload } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { HubToolbar } from '@/components/hub-page'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { cn, formatDateTime, formatRelative } from '@/lib/utils'
import { hubToast } from '../hub-api'
import {
  type ChipTone,
  ChoiceCombobox,
  CopyButton,
  dangerArmed,
  dangerGhost,
  Field,
  ghostButton,
  SectionCard,
  segmentButton,
  segmentGroup,
  ToneChip
} from '../hub-parts'
import {
  type CodePlan,
  type CodeRun,
  cancelRun,
  checkDrift,
  codeKeys,
  exportToGit,
  fetchRun,
  fetchSettings,
  fetchStatus,
  type KindInfo,
  newWebhookSecret,
  planBranch,
  RUN_WORDS,
  type RunStatus,
  type SettingsAnswer,
  saveSettings,
  shortSha,
  startRun
} from './code-api'
import { PlanView } from './PlanView'

/**
 * Hub as code (Code and deploys → Hub as code, admins): the Hub's setup in a Git repository.
 * Export to Git, see how the branch and the live Hub differ, review and apply a merged commit
 * (typed short commit), and set where the repository is. `?run=<id>` opens a run (notices link
 * here).
 */
export default function HubAsCode() {
  const [params, setParams] = useSearchParams()
  const focus = Number(params.get('run')) || null
  const setRun = (id: number | null) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p)
        if (id == null) n.delete('run')
        else n.set('run', String(id))
        return n
      },
      { replace: true }
    )
  const status = useQuery({ queryKey: codeKeys.status(), queryFn: fetchStatus })
  const settings = useQuery({ queryKey: codeKeys.settings(), queryFn: fetchSettings })
  return (
    <section aria-labelledby='hub-code-title' className='flex flex-1 min-h-0 flex-col'>
      <h2 id='hub-code-title' className='sr-only'>
        Hub as code
      </h2>
      <HubToolbar description='Keep the Hub’s setup in Git: review changes as merge requests, apply them here. Every change goes through the same checks as the page it belongs to.' />
      <div className='relative flex-1 overflow-y-auto bg-slate-50 p-4 sm:p-6 dark:bg-background'>
        <div className='space-y-4'>
          {status.isError ? (
            <QueryErrorState
              error={status.error}
              what='Hub as code'
              onRetry={() => void status.refetch()}
            />
          ) : (
            <>
              <RepositoryCard status={status.data} loading={status.isLoading} onRun={setRun} />
              {status.data?.settings.configured && <DriftCard counts={status.data.state.drift} />}
              <RunsCard runs={status.data?.runs ?? []} focus={focus} onPick={setRun} />
            </>
          )}
          {settings.data && <SettingsCard data={settings.data} />}
          {settings.data && <KindsCard kinds={settings.data.kinds} />}
        </div>
      </div>
    </section>
  )
}

// ─── Repository ───────────────────────────────────────────────────────────────

function RepositoryCard({
  status,
  loading,
  onRun
}: {
  status: Awaited<ReturnType<typeof fetchStatus>> | undefined
  loading: boolean
  onRun: (id: number) => void
}) {
  const qc = useQueryClient()
  const refresh = () => qc.invalidateQueries({ queryKey: codeKeys.all })
  const exporting = useMutation({
    mutationFn: exportToGit,
    onSuccess: (r) => {
      void refresh()
      if (!r.changed) toast.success('The repository already matches the Hub.')
      else if (r.mr)
        toast.success(`Merge request !${r.mr.iid} opened with ${r.changed} changed files.`, {
          action: r.mr.web_url
            ? {
                label: 'Open',
                onClick: () => window.open(r.mr?.web_url ?? '', '_blank', 'noopener')
              }
            : undefined
        })
      else toast.success(`Exported ${r.changed} files to the empty repository.`)
    },
    onError: (e) => hubToast(e, 'Could not export to Git')
  })
  const planning = useMutation({
    mutationFn: () => planBranch(),
    onSuccess: (r) => {
      void refresh()
      onRun(r.run.id)
    },
    onError: (e) => hubToast(e, 'Could not read the repository')
  })
  if (loading || !status)
    return (
      <SectionCard title='Repository'>
        <div className='space-y-2 p-4'>
          <Skeleton className='h-4 w-64' />
          <Skeleton className='h-4 w-40' />
        </div>
      </SectionCard>
    )
  const s = status.settings
  if (!s.configured)
    return (
      <SectionCard
        title='Repository'
        description='Not set up yet. Choose the GitLab project under Settings below, then export the Hub’s setup to it.'
      >
        <p className='m-0 p-4 text-[12px] text-slate-600 dark:text-slate-300'>
          The export writes one YAML file per app and one per Hub-wide kind, never a secret. Merge
          requests that change those files get the Hub’s plan as a comment.
        </p>
      </SectionCard>
    )
  const st = status.state
  return (
    <SectionCard
      title='Repository'
      description={
        <span className='inline-flex flex-wrap items-center gap-x-1.5'>
          <span className='font-mono text-[12px]'>{s.project}</span>
          <span aria-hidden>·</span>
          <GitBranch className='h-3 w-3' aria-hidden />
          <span className='font-mono text-[12px]'>{s.branch}</span>
          <span aria-hidden>·</span>
          <span>
            folder <span className='font-mono text-[12px]'>{s.folder}/</span>
          </span>
        </span>
      }
      actions={
        <>
          <button
            type='button'
            className={ghostButton}
            disabled={planning.isPending}
            onClick={() => planning.mutate()}
          >
            <GitPullRequestArrow className='h-3.5 w-3.5' aria-hidden />
            {planning.isPending ? 'Reading…' : `Plan ${s.branch}`}
          </button>
          <Button
            size='sm'
            className='h-8 bg-nvr-cyan text-[12px] text-white hover:bg-nvr-cyan/90'
            disabled={exporting.isPending}
            onClick={() => exporting.mutate()}
          >
            <Upload className='h-3.5 w-3.5' aria-hidden />
            {exporting.isPending ? 'Exporting…' : 'Export to Git'}
          </Button>
        </>
      }
    >
      <dl className='m-0 grid gap-px overflow-hidden bg-slate-200 sm:grid-cols-3 dark:bg-border'>
        <Meta
          label={`${s.branch} is at`}
          value={st.main_sha ? shortSha(st.main_sha) : 'Not read yet'}
          mono={!!st.main_sha}
          note={st.main_seen_at ? `seen ${formatRelative(st.main_seen_at)}` : undefined}
        />
        <Meta
          label='Last webhook'
          value={st.last_webhook_at ? formatRelative(st.last_webhook_at) : 'None yet'}
          note={
            s.webhook_secret ? undefined : 'No webhook secret: merges are noticed within 10 minutes'
          }
        />
        <Meta
          label='Auto-apply'
          value={s.auto_apply ? `On for ${s.auto_apply_kinds.length} kinds` : 'Off'}
          note={
            s.auto_apply
              ? 'Merges that only touch those kinds apply on their own'
              : 'Every merge waits for you'
          }
        />
      </dl>
    </SectionCard>
  )
}

function Meta({
  label,
  value,
  note,
  mono
}: {
  label: string
  value: string
  note?: string
  mono?: boolean
}) {
  return (
    <div className='bg-white px-4 py-3 dark:bg-card'>
      <dt className='text-[11px] text-slate-500 dark:text-muted-foreground'>{label}</dt>
      <dd
        className={cn(
          'm-0 mt-0.5 text-[13px] font-medium text-slate-900 dark:text-foreground',
          mono && 'font-mono'
        )}
      >
        {value}
      </dd>
      {note && (
        <p className='m-0 mt-0.5 text-[11px] text-slate-500 dark:text-muted-foreground'>{note}</p>
      )}
    </div>
  )
}

// ─── Drift ────────────────────────────────────────────────────────────────────

function DriftCard({
  counts
}: {
  counts: { sha: string | null; checked_at: string; counts: Record<string, number> } | null
}) {
  const qc = useQueryClient()
  const [plan, setPlan] = useState<CodePlan | null>(null)
  const check = useMutation({
    mutationFn: checkDrift,
    onSuccess: (r) => {
      setPlan(r.plan)
      if (!r.plan) toast.info(r.note ?? 'The repository has no branch yet: export first.')
      void qc.invalidateQueries({ queryKey: codeKeys.status() })
    },
    onError: (e) => hubToast(e, 'Could not compare with the repository')
  })
  const c = counts?.counts ?? {}
  const differs = (c.only_in_repo ?? 0) + (c.different ?? 0) + (c.only_in_hub ?? 0)
  return (
    <SectionCard
      title='Drift'
      description={
        counts
          ? `The branch head ${shortSha(counts.sha)} against the live Hub, checked ${formatRelative(counts.checked_at)}.`
          : 'Not compared yet.'
      }
      actions={
        <button
          type='button'
          className={ghostButton}
          disabled={check.isPending}
          onClick={() => check.mutate()}
        >
          <RefreshCw className={cn('h-3.5 w-3.5', check.isPending && 'animate-spin')} aria-hidden />
          {check.isPending ? 'Comparing…' : 'Compare now'}
        </button>
      }
    >
      <div className='space-y-3 p-4'>
        {plan ? (
          <PlanView plan={plan} drift />
        ) : counts ? (
          differs === 0 && !c.refused ? (
            <p className='m-0 text-[12px] text-slate-600 dark:text-slate-300'>
              The repository and the Hub hold the same setup.
            </p>
          ) : (
            <div className='flex flex-wrap items-center gap-1.5'>
              {[
                ['only in the repository', c.only_in_repo, 'ok'],
                ['different', c.different, 'live'],
                ['only in the Hub', c.only_in_hub, 'neutral'],
                ['refused', c.refused, 'down']
              ]
                .filter(([, n]) => Number(n) > 0)
                .map(([label, n, tone]) => (
                  <ToneChip key={String(label)} tone={tone as ChipTone}>
                    <span className='tabular-nums'>{Number(n)}</span> {String(label)}
                  </ToneChip>
                ))}
              <span className='text-[12px] text-slate-500 dark:text-muted-foreground'>
                Compare now to see each one.
              </span>
            </div>
          )
        ) : (
          <p className='m-0 text-[12px] text-slate-600 dark:text-slate-300'>
            Compare to see what the branch and the Hub disagree on.
          </p>
        )}
      </div>
    </SectionCard>
  )
}

// ─── Runs ─────────────────────────────────────────────────────────────────────

const RUN_TONE: Record<RunStatus, ChipTone> = {
  planned: 'warn',
  applying: 'live',
  applied: 'ok',
  failed: 'down',
  stale: 'neutral',
  interrupted: 'down',
  cancelled: 'neutral',
  exported: 'ok',
  unchanged: 'neutral'
}

const TRIGGER_WORDS: Record<string, string> = {
  manual: 'by hand',
  webhook: 'merge (webhook)',
  poll: 'merge (seen by the Hub)',
  auto: 'auto-apply'
}

function RunsCard({
  runs,
  focus,
  onPick
}: {
  runs: CodeRun[]
  focus: number | null
  onPick: (id: number | null) => void
}) {
  const waiting = runs.filter((r) => r.status === 'planned').length
  return (
    <SectionCard
      title='Applies and exports'
      description={
        waiting
          ? `${waiting} waiting to be applied. Open one to review its plan and confirm it.`
          : 'Plans of merged commits, applies and exports, newest first.'
      }
    >
      {focus != null && !runs.some((r) => r.id === focus) && (
        <RunDetail id={focus} onClose={() => onPick(null)} />
      )}
      {runs.length === 0 ? (
        <p className='m-0 p-4 text-[12px] text-slate-500 dark:text-muted-foreground'>
          Nothing yet. Export the Hub to the repository, or plan the branch.
        </p>
      ) : (
        <ul className='m-0 list-none divide-y divide-slate-100 p-0 dark:divide-border'>
          {runs.map((r) => (
            <li key={r.id}>
              <button
                type='button'
                onClick={() => onPick(r.id === focus ? null : r.id)}
                aria-expanded={r.id === focus}
                className={cn(
                  'flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 text-left hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-nvr-cyan/50 dark:hover:bg-muted',
                  r.id === focus && 'bg-accent'
                )}
              >
                <ToneChip tone={RUN_TONE[r.status]} compact>
                  {RUN_WORDS[r.status]}
                </ToneChip>
                <span className='text-[13px] text-slate-900 dark:text-foreground'>
                  {r.kind === 'export' ? 'Export' : 'Apply'}{' '}
                  <span className='font-mono text-[12px]'>{shortSha(r.source_sha)}</span>
                  {r.mr_iid ? <span className='text-slate-500'> · !{r.mr_iid}</span> : null}
                </span>
                {r.plan && r.kind === 'apply' && (
                  <span className='text-[12px] text-slate-500 tabular-nums dark:text-muted-foreground'>
                    {r.plan.counts.create} add · {r.plan.counts.update} change ·{' '}
                    {r.plan.counts.delete} delete
                  </span>
                )}
                <span className='ml-auto text-[11px] text-slate-500 dark:text-muted-foreground'>
                  {TRIGGER_WORDS[r.trigger] ?? r.trigger}
                  {r.created_at ? ` · ${formatRelative(r.created_at)}` : ''}
                </span>
              </button>
              {r.id === focus && <RunDetail id={r.id} inline onClose={() => onPick(null)} />}
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  )
}

function RunDetail({
  id,
  inline,
  onClose
}: {
  id: number
  /** Under its own row: the row already names the status and the commit. */
  inline?: boolean
  onClose: () => void
}) {
  const qc = useQueryClient()
  const q = useQuery({
    queryKey: codeKeys.run(id),
    queryFn: () => fetchRun(id),
    refetchInterval: (query) => (query.state.data?.status === 'applying' ? 2000 : false)
  })
  const [confirm, setConfirm] = useState('')
  const run = q.data
  useEffect(() => {
    if (run && run.status !== 'applying') void qc.invalidateQueries({ queryKey: codeKeys.status() })
  }, [run?.status, qc, run])
  const start = useMutation({
    mutationFn: () => startRun(id, confirm.trim(), run?.plan_hash ?? ''),
    onSuccess: () => {
      setConfirm('')
      void qc.invalidateQueries({ queryKey: codeKeys.all })
    },
    onError: (e) => {
      hubToast(e, 'Could not apply')
      void qc.invalidateQueries({ queryKey: codeKeys.all })
    }
  })
  const cancel = useMutation({
    mutationFn: () => cancelRun(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: codeKeys.all }),
    onError: (e) => hubToast(e, 'Could not cancel')
  })
  if (q.isError)
    return (
      <div className='border-b border-slate-200 p-4 dark:border-border'>
        <QueryErrorState error={q.error} what='this run' onRetry={() => void q.refetch()} />
      </div>
    )
  if (!run)
    return (
      <div className='space-y-2 border-b border-slate-200 p-4 dark:border-border'>
        <Skeleton className='h-4 w-56' />
        <Skeleton className='h-16 w-full' />
      </div>
    )
  const short = shortSha(run.source_sha)
  const canApply =
    run.status === 'planned' &&
    !!run.plan &&
    run.plan.refusals.length === 0 &&
    run.plan.counts.create + run.plan.counts.update + run.plan.counts.delete > 0
  return (
    <div className='relative space-y-4 border-t border-slate-200 bg-slate-50/60 p-4 dark:border-border dark:bg-muted/30'>
      <div className='flex flex-wrap items-center gap-2'>
        {!inline && <ToneChip tone={RUN_TONE[run.status]}>{RUN_WORDS[run.status]}</ToneChip>}
        <p
          className={cn('m-0 text-[13px] text-slate-900 dark:text-foreground', inline && 'sr-only')}
        >
          {run.kind === 'export' ? 'Export' : 'Commit'} <span className='font-mono'>{short}</span>
          {run.source_ref && run.source_ref !== run.source_sha ? (
            <span className='text-slate-500 dark:text-muted-foreground'> on {run.source_ref}</span>
          ) : null}
        </p>
        <span className='text-[12px] text-slate-500 dark:text-muted-foreground'>
          {run.acted_as ? `applied as ${run.acted_as}` : null}
          {run.finished_at ? ` · ${formatDateTime(run.finished_at)}` : null}
        </span>
        <button type='button' className={cn(ghostButton, 'ml-auto')} onClick={onClose}>
          Close
        </button>
      </div>
      {run.error && (
        <p
          role='alert'
          className='m-0 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-800 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200'
        >
          {run.error}
          {run.error_code ? (
            <span className='ml-1 font-mono text-[11px] opacity-80'>({run.error_code})</span>
          ) : null}
        </p>
      )}
      {run.plan && run.kind === 'apply' && <PlanView plan={run.plan} />}
      {run.steps.length > 0 && <Steps run={run} />}
      {canApply && (
        <form
          className='space-y-2 rounded-md border border-slate-200 bg-white p-3 dark:border-border dark:bg-card'
          onSubmit={(e) => {
            e.preventDefault()
            if (confirm.trim().toLowerCase() === short.toLowerCase()) start.mutate()
          }}
        >
          <label
            htmlFor={`code-confirm-${run.id}`}
            className='block text-[12px] font-medium text-slate-700 dark:text-foreground'
          >
            Type <span className='font-mono'>{short}</span> to apply this commit
          </label>
          <div className='flex flex-wrap items-center gap-2'>
            <Input
              id={`code-confirm-${run.id}`}
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              autoComplete='off'
              spellCheck={false}
              placeholder={short}
              className='h-8 w-36 font-mono text-[13px]'
            />
            <Button
              type='submit'
              size='sm'
              className='h-8 bg-nvr-cyan text-[12px] text-white hover:bg-nvr-cyan/90'
              disabled={start.isPending || confirm.trim().toLowerCase() !== short.toLowerCase()}
            >
              {start.isPending ? 'Starting…' : 'Apply'}
            </Button>
            <ConfirmButton
              className={cn(dangerGhost, 'sm:ml-auto')}
              armedClassName={dangerArmed}
              confirmLabel='Cancel it?'
              onConfirm={() => cancel.mutate()}
            >
              Cancel this plan
            </ConfirmButton>
          </div>
          <p className='m-0 text-[11px] text-slate-500 dark:text-muted-foreground'>
            Each change runs as you, through its own page’s checks. A refused change stops the apply
            there.
          </p>
        </form>
      )}
      {run.status === 'planned' && !canApply && run.plan && run.plan.refusals.length > 0 && (
        <p className='m-0 text-[12px] text-slate-600 dark:text-slate-300'>
          Fix the refusals in a new merge request; the next merge is planned again.
        </p>
      )}
    </div>
  )
}

function Steps({ run }: { run: CodeRun }) {
  return (
    <div>
      <h4 className='m-0 mb-1.5 text-[12px] font-semibold text-slate-700 dark:text-foreground'>
        Steps ({run.steps.filter((s) => s.ok).length} of {run.steps.length} made)
      </h4>
      <ol className='m-0 list-none space-y-1 p-0'>
        {run.steps.map((s, i) => (
          <li
            key={`${s.op}-${i}`}
            className='flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[12px] text-slate-700 dark:text-slate-200'
          >
            <ToneChip tone={s.ok ? 'ok' : 'down'} compact>
              {s.ok ? 'Done' : 'Refused'}
            </ToneChip>
            <span>{s.what}</span>
            {!s.ok && s.message && (
              <span className='basis-full pl-1 text-red-700 dark:text-red-300'>
                {s.message}
                {s.code ? (
                  <span className='ml-1 font-mono text-[11px] opacity-80'>({s.code})</span>
                ) : null}
              </span>
            )}
          </li>
        ))}
      </ol>
    </div>
  )
}

// ─── Settings ─────────────────────────────────────────────────────────────────

function KindSwitches({
  idPrefix,
  kinds,
  value,
  onChange
}: {
  idPrefix: string
  kinds: KindInfo[]
  value: string[]
  onChange: (v: string[]) => void
}) {
  return (
    <div className='grid gap-x-6 gap-y-2 sm:grid-cols-2'>
      {kinds.map((k) => (
        <label
          key={k.key}
          htmlFor={`${idPrefix}-${k.key}`}
          className='flex cursor-pointer items-center gap-2 text-[12px] text-slate-700 dark:text-slate-200'
        >
          <Switch
            id={`${idPrefix}-${k.key}`}
            checked={value.includes(k.key)}
            onCheckedChange={(on) =>
              onChange(on ? [...value, k.key] : value.filter((x) => x !== k.key))
            }
          />
          {k.label}
        </label>
      ))}
    </div>
  )
}

function SettingsCard({ data }: { data: SettingsAnswer }) {
  const qc = useQueryClient()
  const s = data.settings
  const [source, setSource] = useState<'connection' | 'target'>(s.source ?? 'connection')
  const [sourceId, setSourceId] = useState(s.source_id ? String(s.source_id) : '')
  const [project, setProject] = useState(s.project)
  const [branch, setBranch] = useState(s.branch)
  const [folder, setFolder] = useState(s.folder)
  const [allowDelete, setAllowDelete] = useState(s.allow_delete)
  const [auto, setAuto] = useState(s.auto_apply)
  const [autoKinds, setAutoKinds] = useState(s.auto_apply_kinds)
  const [key, setKey] = useState('')
  const [secret, setSecret] = useState<string | null>(null)
  const save = useMutation({
    mutationFn: () =>
      saveSettings({
        source,
        source_id: sourceId ? Number(sourceId) : null,
        project,
        branch,
        folder,
        allow_delete: allowDelete,
        auto_apply_kinds: autoKinds,
        ...(key.trim() ? { auto_apply_key: key.trim() } : {}),
        auto_apply: auto
      }),
    onSuccess: () => {
      setKey('')
      toast.success('Saved.')
      void qc.invalidateQueries({ queryKey: codeKeys.all })
    },
    onError: (e) => hubToast(e, 'Could not save')
  })
  const rotate = useMutation({
    mutationFn: newWebhookSecret,
    onSuccess: (r) => {
      setSecret(r.secret)
      void qc.invalidateQueries({ queryKey: codeKeys.all })
    },
    onError: (e) => hubToast(e, 'Could not make a webhook secret')
  })
  const options =
    source === 'connection'
      ? data.sources.connections.map((c) => ({ value: String(c.id), label: c.name }))
      : data.sources.targets.map((t) => ({ value: String(t.id), label: t.name }))
  const deletable = data.kinds.filter((k) => k.deletable)
  const safe = data.kinds.filter((k) => k.safe)
  return (
    <SectionCard
      title='Settings'
      description='Where the repository is, what an apply may delete, and what may apply on its own.'
    >
      <form
        className='max-w-3xl space-y-6 p-4'
        onSubmit={(e) => {
          e.preventDefault()
          save.mutate()
        }}
      >
        <fieldset className='m-0 space-y-4 border-0 p-0'>
          <legend className='mb-2 p-0 text-[12px] font-semibold text-slate-900 dark:text-foreground'>
            Repository
          </legend>
          <fieldset className='m-0 border-0 p-0'>
            <legend className='mb-1.5 p-0 text-[12px] font-medium text-slate-700 dark:text-foreground'>
              Reach GitLab through
            </legend>
            <div className={segmentGroup}>
              {(['connection', 'target'] as const).map((v) => (
                <button
                  key={v}
                  type='button'
                  aria-pressed={source === v}
                  className={segmentButton(source === v)}
                  onClick={() => {
                    setSource(v)
                    setSourceId('')
                  }}
                >
                  {v === 'connection' ? 'An outside account' : 'A GitLab target'}
                </button>
              ))}
            </div>
          </fieldset>
          <div className='grid gap-4 md:grid-cols-2'>
            <Field
              id='code-source'
              label={source === 'connection' ? 'GitLab account' : 'GitLab target'}
              hint={
                options.length
                  ? 'Its token reads and writes the project; it is never copied here.'
                  : source === 'connection'
                    ? 'No GitLab account yet: connect one under People and access → Outside accounts.'
                    : 'No GitLab target yet: add one under Apps → New app defaults.'
              }
            >
              <ChoiceCombobox
                id='code-source'
                value={sourceId}
                onChange={setSourceId}
                options={options}
                placeholder='Pick one'
              />
            </Field>
            <Field id='code-project' label='Project' hint='The GitLab project path (group/name).'>
              <Input
                id='code-project'
                value={project}
                onChange={(e) => setProject(e.target.value)}
                placeholder='ops/hub-setup'
                spellCheck={false}
                className='h-8 font-mono text-[13px]'
              />
            </Field>
            <Field id='code-branch' label='Branch' hint='Merges into it are planned and applied.'>
              <Input
                id='code-branch'
                value={branch}
                onChange={(e) => setBranch(e.target.value)}
                spellCheck={false}
                className='h-8 font-mono text-[13px]'
              />
            </Field>
            <Field id='code-folder' label='Folder' hint='Where the files live in the repository.'>
              <Input
                id='code-folder'
                value={folder}
                onChange={(e) => setFolder(e.target.value)}
                spellCheck={false}
                className='h-8 font-mono text-[13px]'
              />
            </Field>
          </div>
        </fieldset>

        <fieldset className='m-0 space-y-2 border-0 p-0'>
          <legend className='mb-1 p-0 text-[12px] font-semibold text-slate-900 dark:text-foreground'>
            Deletes
          </legend>
          <p className='m-0 text-[12px] text-slate-500 dark:text-muted-foreground'>
            Something in the Hub that is not in the repository is left alone, unless its kind is on
            here. Then removing it from the repository deletes it from the Hub.
          </p>
          <KindSwitches
            idPrefix='code-del'
            kinds={deletable}
            value={allowDelete}
            onChange={setAllowDelete}
          />
        </fieldset>

        <fieldset className='m-0 space-y-3 border-0 p-0'>
          <legend className='mb-1 p-0 text-[12px] font-semibold text-slate-900 dark:text-foreground'>
            Auto-apply
          </legend>
          <label
            htmlFor='code-auto'
            className='flex cursor-pointer items-center gap-2 text-[12px] text-slate-700 dark:text-slate-200'
          >
            <Switch id='code-auto' checked={auto} onCheckedChange={setAuto} />
            Apply a merge without asking when it only changes the kinds below — and only changes
            that cannot loosen a control (a short freeze of one app, a region’s name)
          </label>
          <KindSwitches
            idPrefix='code-auto'
            kinds={safe}
            value={autoKinds}
            onChange={setAutoKinds}
          />
          <Field
            id='code-key'
            label='API key it acts with'
            hint={
              s.auto_apply_key
                ? `A key ending …${s.auto_apply_key_hint ?? ''} is kept. Type a new one to replace it.`
                : 'A Hub administrator’s API key with the hub:write scope (an address allow-list on it must include 127.0.0.1). Every change still meets its page’s checks, and the audit names the key.'
            }
          >
            <Input
              id='code-key'
              type='password'
              autoComplete='new-password'
              spellCheck={false}
              value={key}
              onChange={(e) => setKey(e.target.value)}
              placeholder={s.auto_apply_key ? '••••••' : 'nvk_…'}
              className='h-8 max-w-sm font-mono text-[13px]'
            />
          </Field>
        </fieldset>

        <div className='flex justify-end'>
          <Button
            type='submit'
            size='sm'
            className='h-8 bg-nvr-cyan text-[12px] text-white hover:bg-nvr-cyan/90'
            disabled={save.isPending}
          >
            {save.isPending ? 'Saving…' : 'Save settings'}
          </Button>
        </div>
      </form>

      <div className='space-y-3 border-t border-slate-200 p-4 dark:border-border'>
        <div className='flex flex-wrap items-center gap-2'>
          <h4 className='m-0 text-[12px] font-semibold text-slate-900 dark:text-foreground'>
            GitLab webhook
          </h4>
          <ToneChip tone={s.webhook_secret ? 'ok' : 'neutral'} compact>
            {s.webhook_secret ? `Secret set (…${s.webhook_secret_hint ?? ''})` : 'No secret'}
          </ToneChip>
        </div>
        <p className='m-0 max-w-3xl text-[12px] text-slate-500 dark:text-muted-foreground'>
          In the GitLab project, add a webhook for merge request and push events with this address
          and the secret token. Merge requests then get the plan as a comment, and merges show up
          here at once.
        </p>
        {data.webhook_url && (
          <div className='flex flex-wrap items-center gap-2'>
            <code className='break-all rounded bg-slate-100 px-1.5 py-0.5 text-[12px] text-slate-800 dark:bg-muted dark:text-slate-200'>
              {data.webhook_url}
            </code>
            <CopyButton value={data.webhook_url} label='Copy the webhook address' compact />
          </div>
        )}
        {secret ? (
          <div className='rounded-md border border-amber-200 bg-amber-50 p-3 dark:border-amber-900/60 dark:bg-amber-950/30'>
            <p className='m-0 text-[12px] font-medium text-amber-900 dark:text-amber-200'>
              Copy the secret now — it is not shown again.
            </p>
            <div className='mt-2 flex flex-wrap items-center gap-2'>
              <code className='break-all rounded bg-white px-1.5 py-0.5 text-[12px] text-slate-800 dark:bg-card dark:text-slate-200'>
                {secret}
              </code>
              <CopyButton value={secret} label='Copy the webhook secret' />
            </div>
          </div>
        ) : (
          <ConfirmButton
            className={ghostButton}
            armedClassName='bg-slate-900 text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900'
            confirmLabel={s.webhook_secret ? 'Replace the secret?' : 'Make it?'}
            onConfirm={() => rotate.mutate()}
          >
            <KeyRound className='h-3.5 w-3.5' aria-hidden />
            {s.webhook_secret ? 'Make a new secret' : 'Make a webhook secret'}
          </ConfirmButton>
        )}
      </div>
    </SectionCard>
  )
}

// ─── What the repository holds ───────────────────────────────────────────────

function KindsCard({ kinds }: { kinds: KindInfo[] }) {
  return (
    <SectionCard
      title='What the repository holds'
      description='Secrets are never written: “set” or “not set” only says whether one is stored.'
    >
      <div className='overflow-x-auto'>
        <table className='w-full text-[12px]'>
          <thead>
            <tr className='border-b border-slate-200 text-left text-[11px] text-slate-500 dark:border-border dark:text-muted-foreground'>
              <th className='px-4 py-2 font-medium'>Kind</th>
              <th className='px-4 py-2 font-medium'>File</th>
              <th className='px-4 py-2 font-medium'>From the repository</th>
            </tr>
          </thead>
          <tbody className='divide-y divide-slate-100 dark:divide-border'>
            {kinds.map((k) => (
              <tr key={k.key}>
                <td className='px-4 py-2 text-slate-900 dark:text-foreground'>{k.label}</td>
                <td className='px-4 py-2 font-mono text-[11.5px] text-slate-600 dark:text-slate-300'>
                  {k.file}
                </td>
                <td className='px-4 py-2 text-slate-600 dark:text-slate-300'>
                  {k.mode === 'read-only' ? (
                    <span data-tip={k.read_only_why ?? undefined}>
                      Read-only (shown for review)
                    </span>
                  ) : (
                    <span>
                      Applied{k.deletable ? ', can delete' : ''}
                      {k.safe ? ', auto-apply possible' : ''}
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </SectionCard>
  )
}
