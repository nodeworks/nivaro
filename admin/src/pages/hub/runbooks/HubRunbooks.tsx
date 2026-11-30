import { ConfirmButton, QueryErrorState } from '@nivaro/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, Copy, Pencil, Plus, Trash2, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { MonCombobox } from '@/components/filter-combobox'
import { HubToolbar } from '@/components/hub-page'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SimpleSelect } from '@/components/ui/simple-select'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { useAuth } from '@/lib/auth'
import { cn } from '@/lib/utils'
import { fetchHubApp, fetchHubApps, hubKeys, hubToast } from '../hub-api'
import {
  dangerArmed,
  dangerGhost,
  Field,
  ghostButton,
  SectionCard,
  segmentButton,
  segmentGroup
} from '../hub-parts'
import { RunbookLauncher, RunList, RunView } from './RunbookParts'
import {
  type ActionInfo,
  type ArgSpec,
  type ArgType,
  AUDIENCE_WORDS,
  type Audience,
  type Binding,
  deleteRunbook,
  fetchLibrary,
  fetchRuns,
  type RunbookDef,
  runbookKeys,
  saveRunbook
} from './runbook-api'

/**
 * Runbooks (Code and deploys → Runbooks, Hub program 2): run a named list of steps on one
 * environment, see approvals waiting and recent runs, and — administrators — define runbooks
 * from the actions the Hub already performs. `?run=<id>` opens a run (notifications link here),
 * `?environment=<id>` (the app page's link) opens the launcher on that environment.
 */
export default function HubRunbooks() {
  const { user } = useAuth()
  const isAdmin = !!(user as { is_admin?: boolean } | null)?.is_admin
  const [params, setParams] = useSearchParams()
  const focusRun = Number(params.get('run')) || null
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
  return (
    <section aria-labelledby='hub-runbooks-title' className='flex flex-1 min-h-0 flex-col'>
      <h2 id='hub-runbooks-title' className='sr-only'>
        Runbooks
      </h2>
      <HubToolbar description='Each step runs as you, through the same checks as its own button. Steps you may not run are marked before anything starts.' />
      <div className='relative flex-1 overflow-y-auto bg-slate-50 p-4 sm:p-6 dark:bg-background'>
        <div className='space-y-4'>
          <RunCard
            initialApp={Number(params.get('app')) || null}
            initialEnv={Number(params.get('env')) || null}
            onStarted={setRun}
          />
          <RunsCard focus={focusRun} onPick={setRun} />
          {isAdmin && <LibraryCard />}
        </div>
      </div>
    </section>
  )
}

// ─── Run one ──────────────────────────────────────────────────────────────────

function RunCard({
  initialApp,
  initialEnv,
  onStarted
}: {
  initialApp: number | null
  initialEnv: number | null
  onStarted: (id: number) => void
}) {
  const apps = useQuery({ queryKey: hubKeys.apps(), queryFn: fetchHubApps })
  const [appId, setAppId] = useState(initialApp ? String(initialApp) : '')
  const [envId, setEnvId] = useState<number | null>(initialApp ? initialEnv : null)
  const app = useQuery({
    queryKey: hubKeys.app(Number(appId)),
    queryFn: () => fetchHubApp(Number(appId)),
    enabled: !!appId
  })
  const envs = (app.data?.environments ?? []).filter(
    (e) => String(e.status ?? '').toLowerCase() !== 'archived'
  )
  return (
    <SectionCard
      title='Run a runbook'
      description='Pick where, then the runbook. You see every step before anything runs; steps you may not run are marked.'
    >
      <div className='max-w-3xl space-y-4 p-4'>
        <div className='grid gap-4 md:grid-cols-2'>
          <Field id='rb-app' label='App'>
            <MonCombobox
              value={appId}
              onChange={(v) => {
                setAppId(v)
                setEnvId(null)
              }}
              options={(apps.data ?? []).map((a) => ({
                value: String(a.id),
                label: a.name || a.key
              }))}
              placeholder='Pick the app'
              className='w-full'
            />
          </Field>
          {appId && (
            <Field id='rb-env' label='Environment'>
              {app.isPending ? (
                <Skeleton className='h-8' />
              ) : (
                <fieldset className={cn(segmentGroup, 'flex w-fit')} id='rb-env'>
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
              )}
            </Field>
          )}
        </div>
        {envId != null && appId && (
          <RunbookLauncher key={envId} envId={envId} onStarted={(r) => onStarted(r.id)} />
        )}
      </div>
    </SectionCard>
  )
}

// ─── Runs ─────────────────────────────────────────────────────────────────────

function RunsCard({
  focus,
  onPick
}: {
  focus: number | null
  onPick: (id: number | null) => void
}) {
  const q = useQuery({ queryKey: runbookKeys.runs(), queryFn: fetchRuns, refetchInterval: 15_000 })
  const waiting = (q.data ?? []).filter(
    (r) => r.status === 'awaiting_approval' || r.status === 'approved'
  )
  const rest = (q.data ?? []).filter((r) => !waiting.includes(r))
  return (
    <SectionCard
      title='Runs'
      description='Requests waiting for an approval first, then the latest runs on your apps.'
    >
      {q.isPending ? (
        <Skeleton className='m-4 h-24' />
      ) : q.isError ? (
        <div className='p-4'>
          <QueryErrorState error={q.error} what='the runs' onRetry={() => void q.refetch()} />
        </div>
      ) : (
        <div className='grid md:grid-cols-[minmax(0,360px)_minmax(0,1fr)]'>
          <div className='border-b border-slate-200 md:border-r md:border-b-0 dark:border-border'>
            {waiting.length > 0 && (
              <>
                <p className='m-0 px-4 pt-3 pb-1 text-[12px] font-medium text-amber-800 dark:text-amber-200'>
                  Waiting ({waiting.length})
                </p>
                <RunList runs={waiting} selected={focus} onPick={onPick} empty='' />
              </>
            )}
            <p className='m-0 px-4 pt-3 pb-1 text-[12px] font-medium text-slate-700 dark:text-foreground'>
              Latest
            </p>
            <RunList runs={rest} selected={focus} onPick={onPick} empty='No runbook has run yet.' />
          </div>
          <div className='min-w-0 p-4'>
            {focus != null ? (
              <div className='space-y-3'>
                <RunView id={focus} />
                <button type='button' className={ghostButton} onClick={() => onPick(null)}>
                  <X className='h-3.5 w-3.5' aria-hidden /> Close
                </button>
              </div>
            ) : (
              <p className='m-0 text-[12.5px] text-slate-500 dark:text-muted-foreground'>
                Pick a run to see its steps.
              </p>
            )}
          </div>
        </div>
      )}
    </SectionCard>
  )
}

// ─── Library + editor (administrators) ───────────────────────────────────────

function LibraryCard() {
  const qc = useQueryClient()
  const q = useQuery({ queryKey: runbookKeys.library(), queryFn: fetchLibrary })
  const apps = useQuery({ queryKey: hubKeys.apps(), queryFn: fetchHubApps })
  const [editing, setEditing] = useState<{ def: RunbookDef; existing: boolean } | null>(null)
  const del = useMutation({
    mutationFn: (key: string) => deleteRunbook(key),
    onSuccess: () => {
      toast.success('Runbook deleted')
      void qc.invalidateQueries({ queryKey: runbookKeys.all() })
    },
    onError: (err) => hubToast(err, 'Could not delete the runbook')
  })
  const appName = (id: number | null) =>
    id == null ? 'Every app' : (apps.data?.find((a) => a.id === id)?.name ?? `App ${id}`)
  return (
    <SectionCard
      title='Library'
      description='Built-in runbooks are on every app and read-only (copy one to change it). Steps are only actions the Hub already does — never a shell or SQL step.'
      actions={
        !editing && (
          <button
            type='button'
            className={ghostButton}
            onClick={() => setEditing({ def: blankRunbook(), existing: false })}
          >
            <Plus className='h-3.5 w-3.5' aria-hidden /> New runbook
          </button>
        )
      }
    >
      {q.isPending ? (
        <Skeleton className='m-4 h-24' />
      ) : q.isError ? (
        <div className='p-4'>
          <QueryErrorState error={q.error} what='the runbooks' onRetry={() => void q.refetch()} />
        </div>
      ) : editing ? (
        <RunbookEditor
          initial={editing.def}
          existing={editing.existing}
          actions={q.data.actions}
          apps={(apps.data ?? []).map((a) => ({ value: String(a.id), label: a.name || a.key }))}
          onDone={() => setEditing(null)}
        />
      ) : (
        <ul className='m-0 list-none p-0'>
          {q.data.runbooks.map((rb) => (
            <li
              key={rb.key}
              className='flex flex-wrap items-start gap-x-3 gap-y-1 border-b border-slate-100 px-4 py-3 last:border-0 dark:border-border'
            >
              <div className='min-w-0 flex-[1_1_320px]'>
                <p className='m-0 text-[13px] font-medium text-slate-900 dark:text-foreground'>
                  {rb.name}
                  {!rb.enabled && (
                    <span className='ml-1.5 text-[11px] font-normal text-slate-500'>(off)</span>
                  )}
                </p>
                <p className='m-0 mt-0.5 text-[12px] text-slate-600 dark:text-slate-300'>
                  {rb.steps
                    .map((s) => q.data.actions.find((a) => a.key === s.action)?.label ?? s.action)
                    .join(' → ')}
                </p>
                <p className='m-0 mt-0.5 text-[11px] text-slate-500 dark:text-muted-foreground'>
                  {rb.builtin ? 'Built in' : appName(rb.app_id)} ·{' '}
                  {rb.audience.map((a) => AUDIENCE_WORDS[a]).join(', ')}
                  {rb.approval ? ' · second-person approval' : ''} · {rb.cooldown_minutes} min
                  between starts
                </p>
              </div>
              <div className='flex flex-wrap items-center gap-1'>
                {!rb.builtin && (
                  <button
                    type='button'
                    className={ghostButton}
                    onClick={() => setEditing({ def: rb, existing: true })}
                  >
                    <Pencil className='h-3.5 w-3.5' aria-hidden /> Edit
                  </button>
                )}
                <button
                  type='button'
                  className={ghostButton}
                  onClick={() =>
                    setEditing({
                      def: {
                        ...rb,
                        id: null,
                        builtin: false,
                        key: `${rb.key.replace(/^builtin-/, '')}-copy`.slice(0, 64),
                        name: `${rb.name} (copy)`.slice(0, 120)
                      },
                      existing: false
                    })
                  }
                >
                  <Copy className='h-3.5 w-3.5' aria-hidden /> Copy
                </button>
                {!rb.builtin && (
                  <ConfirmButton
                    className={dangerGhost}
                    armedClassName={dangerArmed}
                    confirmLabel='Delete it?'
                    onConfirm={() => del.mutate(rb.key)}
                  >
                    <Trash2 className='h-3.5 w-3.5' aria-hidden /> Delete
                  </ConfirmButton>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  )
}

function blankRunbook(): RunbookDef {
  return {
    id: null,
    key: '',
    name: '',
    description: null,
    app_id: null,
    environment_id: null,
    params: [],
    steps: [{ action: 'restart_stack', args: {}, on_fail: 'stop' }],
    audience: ['admins', 'owners'],
    approval: false,
    cooldown_minutes: 5,
    max_per_hour: 6,
    enabled: true,
    builtin: false,
    rev: 1
  }
}

let seq = 0
const newId = () => `row-${++seq}`

const TYPE_OPTIONS: Array<{ value: ArgType; label: string }> = [
  { value: 'int', label: 'Whole number' },
  { value: 'text', label: 'Text' },
  { value: 'choice', label: 'One of a list' },
  { value: 'version', label: 'Version' }
]

const isParam = (b: Binding | undefined): b is { param: string } =>
  !!b && typeof b === 'object' && 'param' in b

function RunbookEditor({
  initial,
  existing,
  actions,
  apps,
  onDone
}: {
  initial: RunbookDef
  existing: boolean
  actions: ActionInfo[]
  apps: Array<{ value: string; label: string }>
  onDone: () => void
}) {
  const qc = useQueryClient()
  const [d, setD] = useState<RunbookDef>(initial)
  // Stable row keys for the editable lists (rows move and are removed).
  const [stepIds, setStepIds] = useState(() => initial.steps.map(() => newId()))
  const [paramIds, setParamIds] = useState(() => initial.params.map(() => newId()))
  const set = <K extends keyof RunbookDef>(k: K, v: RunbookDef[K]) =>
    setD((x) => ({ ...x, [k]: v }))
  const actionOf = (key: string) => actions.find((a) => a.key === key)
  const save = useMutation({
    mutationFn: () =>
      saveRunbook(
        {
          key: d.key.trim(),
          name: d.name.trim(),
          description: d.description,
          app_id: d.app_id,
          environment_id: null,
          params: d.params,
          steps: d.steps,
          audience: d.audience,
          approval: d.approval,
          cooldown_minutes: d.cooldown_minutes,
          max_per_hour: d.max_per_hour,
          enabled: d.enabled,
          ...(existing ? { rev: d.rev } : {})
        },
        existing
      ),
    onSuccess: () => {
      toast.success(existing ? 'Runbook saved' : 'Runbook created')
      void qc.invalidateQueries({ queryKey: runbookKeys.all() })
      onDone()
    },
    onError: (err) => hubToast(err, 'Could not save the runbook')
  })
  const paramOptions = (arg: ArgSpec) =>
    d.params
      .filter((p) => p.type === arg.type)
      .map((p) => ({ value: p.name, label: `From “${p.label || p.name}”` }))
  const moveStep = (i: number, by: number) => {
    const move = <T,>(xs: T[]) => {
      const out = [...xs]
      const [v] = out.splice(i, 1)
      out.splice(i + by, 0, v)
      return out
    }
    setD((x) => ({ ...x, steps: move(x.steps) }))
    setStepIds(move)
  }
  const audienceToggle = (a: Audience, on: boolean) =>
    set('audience', on ? [...new Set([...d.audience, a])] : d.audience.filter((x) => x !== a))
  const usedParams = useMemo(
    () =>
      new Set(
        d.steps.flatMap((s) =>
          Object.values(s.args)
            .filter(isParam)
            .map((b) => b.param)
        )
      ),
    [d.steps]
  )
  return (
    <form
      autoComplete='off'
      className='max-w-5xl space-y-5 p-4'
      onSubmit={(e) => {
        e.preventDefault()
        save.mutate()
      }}
    >
      <div className='grid gap-4 md:grid-cols-2'>
        <Field id='rbe-name' label='Name'>
          <Input
            id='rbe-name'
            value={d.name}
            maxLength={120}
            onChange={(e) => set('name', e.target.value)}
            placeholder='Restart and check production'
            className='h-8 text-[13px]'
          />
        </Field>
        <Field
          id='rbe-key'
          label='Key'
          hint={existing ? 'Fixed once created.' : 'Lower-case letters, digits and dashes.'}
        >
          <Input
            id='rbe-key'
            value={d.key}
            disabled={existing}
            maxLength={64}
            onChange={(e) => set('key', e.target.value.toLowerCase())}
            placeholder='restart-and-check'
            className='h-8 font-mono text-[13px]'
          />
        </Field>
        <div className='md:col-span-2'>
          <Field id='rbe-desc' label='What it is for (optional)'>
            <Textarea
              id='rbe-desc'
              value={d.description ?? ''}
              maxLength={1000}
              onChange={(e) => set('description', e.target.value || null)}
              className='min-h-[60px] text-[13px]'
            />
          </Field>
        </div>
        <Field id='rbe-app' label='App' hint='Empty: every app.'>
          <MonCombobox
            value={d.app_id == null ? '' : String(d.app_id)}
            onChange={(v) => set('app_id', v ? Number(v) : null)}
            options={apps}
            placeholder='Every app'
            className='w-full'
          />
        </Field>
        <fieldset className='m-0 space-y-1.5 border-0 p-0'>
          <legend className='mb-1.5 text-[12px] font-medium text-slate-700 dark:text-foreground'>
            Who may run it
          </legend>
          {(['admins', 'owners', 'on_call'] as const).map((a) => (
            <label
              key={a}
              htmlFor={`rbe-aud-${a}`}
              className='flex items-center gap-2 text-[12.5px] text-slate-700 dark:text-foreground'
            >
              <Switch
                id={`rbe-aud-${a}`}
                checked={d.audience.includes(a)}
                onCheckedChange={(on) => audienceToggle(a, on)}
              />
              {AUDIENCE_WORDS[a]}
            </label>
          ))}
          <p className='m-0 text-[11px] text-slate-500 dark:text-muted-foreground'>
            Each step still needs its own permission: owners cannot scale or rotate tokens.
          </p>
        </fieldset>
      </div>

      <div className='space-y-2'>
        <div className='flex flex-wrap items-center gap-2'>
          <h4 className='m-0 flex-1 text-[12.5px] font-semibold text-slate-900 dark:text-foreground'>
            Parameters
          </h4>
          <button
            type='button'
            className={ghostButton}
            disabled={d.params.length >= 8}
            onClick={() => {
              set('params', [
                ...d.params,
                { name: `p${d.params.length + 1}`, label: '', type: 'int', required: true }
              ])
              setParamIds((x) => [...x, newId()])
            }}
          >
            <Plus className='h-3.5 w-3.5' aria-hidden /> Add a parameter
          </button>
        </div>
        {d.params.length === 0 ? (
          <p className='m-0 text-[12px] text-slate-500 dark:text-muted-foreground'>
            None: every value is fixed in the steps. Add one to ask for a value at run time.
          </p>
        ) : (
          <ul className='m-0 list-none space-y-2 p-0'>
            {d.params.map((p, i) => {
              const upd = (patch: Partial<ArgSpec>) =>
                set(
                  'params',
                  d.params.map((x, k) => (k === i ? { ...x, ...patch } : x))
                )
              return (
                <li
                  key={paramIds[i] ?? i}
                  className='grid gap-3 rounded-md border border-slate-200 p-3 sm:grid-cols-2 lg:grid-cols-4 dark:border-border'
                >
                  <Field
                    id={`rbe-p${i}-name`}
                    label='Name'
                    hint={usedParams.has(p.name) ? undefined : 'Not used by a step yet'}
                  >
                    <Input
                      id={`rbe-p${i}-name`}
                      value={p.name}
                      maxLength={32}
                      onChange={(e) => upd({ name: e.target.value.toLowerCase() })}
                      className='h-8 font-mono text-[13px]'
                    />
                  </Field>
                  <Field id={`rbe-p${i}-label`} label='Label'>
                    <Input
                      id={`rbe-p${i}-label`}
                      value={p.label}
                      maxLength={80}
                      onChange={(e) => upd({ label: e.target.value })}
                      className='h-8 text-[13px]'
                    />
                  </Field>
                  <Field id={`rbe-p${i}-type`} label='Kind'>
                    <SimpleSelect
                      value={p.type}
                      onChange={(v) =>
                        upd({
                          type: v as ArgType,
                          options: undefined,
                          min: undefined,
                          max: undefined
                        })
                      }
                      ariaLabel='Kind'
                      className='h-8 text-[13px]'
                      triggerProps={{ id: `rbe-p${i}-type` }}
                      options={TYPE_OPTIONS}
                    />
                  </Field>
                  <Field id={`rbe-p${i}-default`} label='Default (optional)'>
                    <Input
                      id={`rbe-p${i}-default`}
                      value={p.default == null ? '' : String(p.default)}
                      onChange={(e) =>
                        upd({
                          default:
                            e.target.value === ''
                              ? undefined
                              : p.type === 'int'
                                ? Number(e.target.value)
                                : e.target.value
                        })
                      }
                      className='h-8 text-[13px]'
                    />
                  </Field>
                  {p.type === 'int' && (
                    <>
                      <Field id={`rbe-p${i}-min`} label='Lowest'>
                        <Input
                          id={`rbe-p${i}-min`}
                          inputMode='numeric'
                          value={p.min ?? ''}
                          onChange={(e) =>
                            upd({ min: e.target.value === '' ? undefined : Number(e.target.value) })
                          }
                          className='h-8 text-[13px]'
                        />
                      </Field>
                      <Field id={`rbe-p${i}-max`} label='Highest'>
                        <Input
                          id={`rbe-p${i}-max`}
                          inputMode='numeric'
                          value={p.max ?? ''}
                          onChange={(e) =>
                            upd({ max: e.target.value === '' ? undefined : Number(e.target.value) })
                          }
                          className='h-8 text-[13px]'
                        />
                      </Field>
                    </>
                  )}
                  {p.type === 'choice' && (
                    <div className='sm:col-span-2'>
                      <Field id={`rbe-p${i}-opts`} label='Choices' hint='Separated by commas.'>
                        <Input
                          id={`rbe-p${i}-opts`}
                          value={(p.options ?? []).join(', ')}
                          onChange={(e) =>
                            upd({
                              options: e.target.value
                                .split(',')
                                .map((x) => x.trim())
                                .filter(Boolean)
                            })
                          }
                          className='h-8 text-[13px]'
                        />
                      </Field>
                    </div>
                  )}
                  <div className='flex flex-wrap items-end gap-3 sm:col-span-2 lg:col-span-4'>
                    <label
                      htmlFor={`rbe-p${i}-req`}
                      className='flex items-center gap-2 text-[12.5px] text-slate-700 dark:text-foreground'
                    >
                      <Switch
                        id={`rbe-p${i}-req`}
                        checked={p.required}
                        onCheckedChange={(on) => upd({ required: on })}
                      />
                      Required
                    </label>
                    <button
                      type='button'
                      className={cn(dangerGhost, 'ml-auto')}
                      onClick={() => {
                        set(
                          'params',
                          d.params.filter((_, k) => k !== i)
                        )
                        setParamIds((x) => x.filter((_, k) => k !== i))
                      }}
                    >
                      <Trash2 className='h-3.5 w-3.5' aria-hidden /> Remove
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      <div className='space-y-2'>
        <div className='flex flex-wrap items-center gap-2'>
          <h4 className='m-0 flex-1 text-[12.5px] font-semibold text-slate-900 dark:text-foreground'>
            Steps, in order
          </h4>
          <button
            type='button'
            className={ghostButton}
            disabled={d.steps.length >= 12}
            onClick={() => {
              set('steps', [...d.steps, { action: 'smoke', args: {}, on_fail: 'stop' }])
              setStepIds((x) => [...x, newId()])
            }}
          >
            <Plus className='h-3.5 w-3.5' aria-hidden /> Add a step
          </button>
        </div>
        <ol className='m-0 list-none space-y-2 p-0'>
          {d.steps.map((s, i) => {
            const a = actionOf(s.action)
            const upd = (patch: Partial<RunbookDef['steps'][number]>) =>
              set(
                'steps',
                d.steps.map((x, k) => (k === i ? { ...x, ...patch } : x))
              )
            return (
              <li
                key={stepIds[i] ?? i}
                className='space-y-3 rounded-md border border-slate-200 p-3 dark:border-border'
              >
                <div className='flex items-center gap-2'>
                  <span className='text-[12px] font-medium tabular-nums text-slate-500 dark:text-muted-foreground'>
                    Step {i + 1}
                  </span>
                  <div className='ml-auto flex items-center gap-0.5'>
                    <button
                      type='button'
                      aria-label='Move up'
                      className={ghostButton}
                      disabled={i === 0}
                      onClick={() => moveStep(i, -1)}
                    >
                      <ArrowUp className='h-3.5 w-3.5' aria-hidden />
                    </button>
                    <button
                      type='button'
                      aria-label='Move down'
                      className={ghostButton}
                      disabled={i === d.steps.length - 1}
                      onClick={() => moveStep(i, 1)}
                    >
                      <ArrowDown className='h-3.5 w-3.5' aria-hidden />
                    </button>
                    <button
                      type='button'
                      aria-label='Remove step'
                      className={dangerGhost}
                      disabled={d.steps.length === 1}
                      onClick={() => {
                        set(
                          'steps',
                          d.steps.filter((_, k) => k !== i)
                        )
                        setStepIds((x) => x.filter((_, k) => k !== i))
                      }}
                    >
                      <Trash2 className='h-3.5 w-3.5' aria-hidden />
                    </button>
                  </div>
                </div>
                <Field
                  id={`rbe-s${i}-action`}
                  label='Action'
                  hint={
                    a
                      ? [
                          a.access === 'admin'
                            ? 'Administrators only'
                            : 'Owners and administrators',
                          a.docker ? 'Docker stacks' : null,
                          a.incident ? 'From an incident' : null
                        ]
                          .filter(Boolean)
                          .join(' · ')
                      : undefined
                  }
                >
                  <SimpleSelect
                    value={s.action}
                    onChange={(v) => upd({ action: v, args: {} })}
                    ariaLabel='Action'
                    className='h-8 text-[13px] sm:max-w-sm'
                    triggerProps={{ id: `rbe-s${i}-action` }}
                    options={actions.map((x) => ({ value: x.key, label: x.label }))}
                  />
                </Field>
                {a && a.args.length > 0 && (
                  <div className='grid gap-3 sm:grid-cols-2'>
                    {a.args.map((arg) => {
                      const b = s.args[arg.name]
                      const fromParam = isParam(b) ? b.param : ''
                      const pOpts = paramOptions(arg)
                      return (
                        <div key={arg.name} className='space-y-1.5'>
                          <Field
                            id={`rbe-s${i}-${arg.name}`}
                            label={`${arg.label}${arg.required && arg.default == null ? '' : ' (optional)'}`}
                            hint={arg.help}
                          >
                            {pOpts.length > 0 && (
                              <SimpleSelect
                                value={fromParam}
                                onChange={(v) =>
                                  upd({
                                    args: { ...s.args, [arg.name]: v ? { param: v } : '' }
                                  })
                                }
                                ariaLabel={`${arg.label}: value or parameter`}
                                className='mb-1.5 h-8 text-[13px]'
                                options={[{ value: '', label: 'A fixed value' }, ...pOpts]}
                              />
                            )}
                            {!fromParam &&
                              (arg.type === 'choice' ? (
                                <SimpleSelect
                                  value={typeof b === 'string' ? b : ''}
                                  onChange={(v) => upd({ args: { ...s.args, [arg.name]: v } })}
                                  ariaLabel={arg.label}
                                  className='h-8 text-[13px]'
                                  triggerProps={{ id: `rbe-s${i}-${arg.name}` }}
                                  options={[
                                    { value: '', label: 'Pick one' },
                                    ...(arg.options ?? []).map((o) => ({ value: o, label: o }))
                                  ]}
                                />
                              ) : (
                                <Input
                                  id={`rbe-s${i}-${arg.name}`}
                                  value={b == null || isParam(b) ? '' : String(b)}
                                  inputMode={arg.type === 'int' ? 'numeric' : undefined}
                                  placeholder={
                                    arg.default != null ? String(arg.default) : undefined
                                  }
                                  onChange={(e) =>
                                    upd({
                                      args: {
                                        ...s.args,
                                        [arg.name]:
                                          arg.type === 'int' && e.target.value !== ''
                                            ? Number(e.target.value)
                                            : e.target.value
                                      }
                                    })
                                  }
                                  className='h-8 text-[13px]'
                                />
                              ))}
                          </Field>
                        </div>
                      )
                    })}
                  </div>
                )}
                <label
                  htmlFor={`rbe-s${i}-cont`}
                  className='flex items-center gap-2 text-[12.5px] text-slate-700 dark:text-foreground'
                >
                  <Switch
                    id={`rbe-s${i}-cont`}
                    checked={s.on_fail === 'continue'}
                    onCheckedChange={(on) => upd({ on_fail: on ? 'continue' : 'stop' })}
                  />
                  Go on to the next step if this one fails
                </label>
                <label
                  htmlFor={`rbe-s${i}-skip`}
                  className='flex items-center gap-2 text-[12.5px] text-slate-700 dark:text-foreground'
                >
                  <Switch
                    id={`rbe-s${i}-skip`}
                    checked={s.if_not_allowed === 'skip'}
                    onCheckedChange={(on) => upd({ if_not_allowed: on ? 'skip' : undefined })}
                  />
                  Skip this step for someone who may not run it (instead of refusing the runbook)
                </label>
              </li>
            )
          })}
        </ol>
      </div>

      <div className='grid gap-4 sm:grid-cols-3'>
        <Field id='rbe-cool' label='Minutes between starts' hint='On one environment.'>
          <Input
            id='rbe-cool'
            inputMode='numeric'
            value={String(d.cooldown_minutes)}
            onChange={(e) => set('cooldown_minutes', Number(e.target.value) || 0)}
            className='h-8 text-[13px]'
          />
        </Field>
        <Field id='rbe-hour' label='Starts per hour' hint='On one environment.'>
          <Input
            id='rbe-hour'
            inputMode='numeric'
            value={String(d.max_per_hour)}
            onChange={(e) => set('max_per_hour', Number(e.target.value) || 1)}
            className='h-8 text-[13px]'
          />
        </Field>
        <div className='space-y-2 self-end pb-1'>
          <label
            htmlFor='rbe-approval'
            className='flex items-center gap-2 text-[12.5px] text-slate-700 dark:text-foreground'
          >
            <Switch
              id='rbe-approval'
              checked={d.approval}
              onCheckedChange={(on) => set('approval', on)}
            />
            A second person approves each run
          </label>
          <label
            htmlFor='rbe-enabled'
            className='flex items-center gap-2 text-[12.5px] text-slate-700 dark:text-foreground'
          >
            <Switch
              id='rbe-enabled'
              checked={d.enabled}
              onCheckedChange={(on) => set('enabled', on)}
            />
            Switched on
          </label>
        </div>
      </div>

      <div className='flex flex-wrap items-center gap-2 border-t border-slate-100 pt-4 dark:border-border'>
        <Button
          type='submit'
          size='sm'
          className='h-8'
          disabled={save.isPending || !d.name.trim() || !d.key.trim() || !d.audience.length}
        >
          {existing ? 'Save runbook' : 'Create runbook'}
        </Button>
        <button type='button' className={ghostButton} onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  )
}
