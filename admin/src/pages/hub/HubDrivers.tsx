import { ConfirmButton, ErrorNotice, QueryErrorState } from '@nivaro/shared'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronLeft, ChevronRight, Cloud, Container, GitBranch, Plus, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SimpleSelect } from '@/components/ui/simple-select'
import { Skeleton } from '@/components/ui/skeleton'
import { api } from '@/lib/api'
import { useAuth } from '@/lib/auth'
import { cn } from '@/lib/utils'
import { AgentCheck, DockerDriverFields } from './docker/DockerDriverFields'
import { DriverRegistriesCard } from './docker/DriverRegistriesCard'
import {
  dockerConfigBody,
  dockerDraftErrors,
  dockerDraftOf,
  dockerKeys,
  EMPTY_DOCKER_DRAFT
} from './docker/docker-api'
import { useDriverOptions } from './HubAdoptForm'
import {
  HUB_MASK,
  type HubDriver,
  type HubDriverConfig,
  hubError,
  hubKeys,
  hubToast
} from './hub-api'
import {
  countLabel,
  dangerArmed,
  dangerGhost,
  Field,
  ghostButton,
  ListPaneHeader,
  listPaneClass,
  SecretInput,
  ToneChip
} from './hub-parts'
import {
  LOCATION_STATUS_TONE,
  type LocationSummary,
  locationForDriver,
  locationPath,
  locationStatusWords,
  providerWords,
  useLocations
} from './locations/locations-api'
import { DriverStorageCard } from './ops/HubStorage'

/**
 * Drivers (Hub tab, administrators): how the Hub reaches the GitLab project that deploys an
 * app — API URL, project, branch, the file that pins the version, the deploy job, and a
 * token the API keeps sealed and only ever shows as '••••••'.
 */
export default function HubDrivers() {
  const { user } = useAuth()
  const isAdmin = !!(user as { is_admin?: boolean } | null)?.is_admin
  if (!isAdmin) {
    return (
      <div className='flex flex-1 items-center justify-center bg-slate-50 p-8 text-center dark:bg-background'>
        <p className='m-0 max-w-[48ch] text-[13px] text-slate-600 dark:text-muted-foreground'>
          Only administrators manage drivers.
        </p>
      </div>
    )
  }
  return <DriversAdmin />
}

function DriversAdmin() {
  const drivers = useDriverOptions(true)
  // AWS deploy locations: which drivers a build made, and builds that made no driver yet.
  const locations = useLocations()
  const unfinished = (locations.data ?? []).filter(
    (l) => l.kind === 'build' && l.driver_id == null && l.status !== 'removed'
  )
  const [params, setParams] = useSearchParams()
  const selected = Number(params.get('driver')) || null
  const creating = params.get('new') === '1'
  /** The generated agent token: kept here so it survives the create → edit remount. */
  const [fresh, setFresh] = useState<{ id: number | null; token: string } | null>(null)
  // Leaving the create form drops a token that was never saved.
  useEffect(() => {
    if (!creating) setFresh((f) => (f && f.id === null ? null : f))
  }, [creating])
  const show = (next: { driver?: number | null; create?: boolean }) =>
    setParams((p) => {
      const out = new URLSearchParams(p)
      out.delete('driver')
      out.delete('new')
      if (next.driver) out.set('driver', String(next.driver))
      if (next.create) out.set('new', '1')
      return out
    })
  const current = drivers.data?.find((d) => d.id === selected) ?? null
  const detailOpen = creating || current != null

  return (
    <div className='flex flex-1 min-h-0 overflow-hidden'>
      <aside className={cn(listPaneClass, detailOpen ? 'hidden' : 'flex')}>
        <ListPaneHeader
          label={countLabel(drivers.data?.length, 'driver', 'drivers')}
          actions={
            <>
              {/* Short labels: three actions share the 288px list pane. */}
              <Link
                to='/hub/drivers/aws/new'
                className={ghostButton}
                aria-label='Add an AWS deploy location'
              >
                <Cloud className='h-3.5 w-3.5' aria-hidden /> Add AWS
              </Link>
              <Link
                to='/hub/drivers/azure/new'
                className={ghostButton}
                aria-label='Add an Azure deploy location'
              >
                <Cloud className='h-3.5 w-3.5' aria-hidden /> Add Azure
              </Link>
              <button
                type='button'
                aria-pressed={creating}
                className={cn(ghostButton, creating && 'bg-accent')}
                onClick={() => show({ create: true })}
              >
                <Plus className='h-3.5 w-3.5' aria-hidden /> New driver
              </button>
            </>
          }
        />
        {locations.isError && (
          <p className='m-0 border-b border-slate-200 px-3 py-2 text-[11px] text-slate-500 dark:border-border dark:text-muted-foreground'>
            Could not read the cloud locations, so their badges are missing.{' '}
            <button
              type='button'
              className='font-medium text-sky-700 hover:underline dark:text-nvr-cyan'
              onClick={() => void locations.refetch()}
            >
              Try again
            </button>
          </p>
        )}
        {unfinished.length > 0 && <UnfinishedBuilds builds={unfinished} />}
        {drivers.isPending ? (
          <div className='space-y-2 p-3'>
            {[0, 1].map((i) => (
              <Skeleton key={i} className='h-12 w-full' />
            ))}
          </div>
        ) : drivers.isError ? (
          <QueryErrorState
            error={drivers.error}
            what='the drivers'
            onRetry={() => void drivers.refetch()}
            className='m-3'
          />
        ) : drivers.data.length === 0 ? (
          <p className='m-0 px-4 py-8 text-center text-[12px] text-slate-500 dark:text-muted-foreground'>
            No drivers yet. Add one to see an app's deploys.
          </p>
        ) : (
          <ul className='m-0 list-none space-y-0.5 p-2'>
            {drivers.data.map((d) => {
              const aws = locationForDriver(locations.data, d.id)
              return (
                <li key={d.id}>
                  <button
                    type='button'
                    onClick={() => show({ driver: d.id })}
                    aria-current={d.id === selected && !creating ? 'true' : undefined}
                    className={cn(
                      'w-full rounded-md px-2.5 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/50',
                      d.id === selected && !creating ? 'bg-accent' : 'hover:bg-muted'
                    )}
                  >
                    <span className='flex min-w-0 items-center gap-1.5'>
                      <span className='truncate text-[13px] font-medium text-slate-900 dark:text-foreground'>
                        {d.name}
                      </span>
                      {aws && (
                        <ToneChip
                          compact
                          tone={
                            aws.suspended
                              ? 'down'
                              : aws.status === 'ready'
                                ? 'neutral'
                                : LOCATION_STATUS_TONE[aws.status]
                          }
                          tip={`Made by an ${providerWords(aws.provider)} location build`}
                        >
                          {aws.suspended
                            ? `${providerWords(aws.provider)} · suspended`
                            : aws.status === 'ready'
                              ? providerWords(aws.provider)
                              : `${providerWords(aws.provider)} · ${locationStatusWords(aws.status)}`}
                        </ToneChip>
                      )}
                    </span>
                    <span className='mt-0.5 flex items-center gap-1 truncate font-mono text-[11px] text-slate-500 dark:text-muted-foreground'>
                      {d.kind === 'docker' ? (
                        <>
                          <Container className='h-3 w-3 shrink-0' aria-hidden />
                          Docker · {d.config.agent_url}
                        </>
                      ) : (
                        <>
                          <GitBranch className='h-3 w-3 shrink-0' aria-hidden />
                          {d.config.project} · {d.config.branch}
                        </>
                      )}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </aside>

      <div
        className={cn(
          'relative min-w-0 flex-1 overflow-y-auto bg-slate-50 dark:bg-background',
          detailOpen ? 'block' : 'hidden md:block'
        )}
      >
        {detailOpen && (
          <div className='border-b border-slate-200 bg-white px-2 py-1.5 md:hidden dark:border-border dark:bg-card'>
            <button type='button' className={ghostButton} onClick={() => show({})}>
              <ChevronLeft className='h-3.5 w-3.5' aria-hidden /> All drivers
            </button>
          </div>
        )}
        {creating ? (
          <DriverForm
            key='new'
            driver={null}
            fresh={fresh && fresh.id === null ? fresh.token : null}
            onFresh={(token) => setFresh(token ? { id: null, token } : null)}
            onSaved={(id) => {
              setFresh((f) => (f ? { ...f, id } : f))
              show({ driver: id })
            }}
            onCancel={() => show({})}
          />
        ) : current ? (
          <DriverForm
            key={current.id}
            driver={current}
            location={locationForDriver(locations.data, current.id)}
            fresh={fresh && fresh.id === current.id ? fresh.token : null}
            onFresh={(token) => setFresh(token ? { id: current.id, token } : null)}
            onSaved={() => {}}
            onCancel={() => show({})}
            onDeleted={() => show({})}
          />
        ) : (
          <div className='flex h-full flex-col items-center justify-center p-8 text-center'>
            <div className='flex h-12 w-12 items-center justify-center rounded-xl bg-slate-100 dark:bg-muted'>
              <GitBranch
                className='h-5 w-5 text-slate-400 dark:text-muted-foreground'
                aria-hidden
              />
            </div>
            <p className='mt-3 mb-0 text-[13px] font-medium text-slate-700 dark:text-foreground'>
              Pick a driver
            </p>
            <p className='m-0 mt-1 max-w-[44ch] text-[12px] text-slate-500 dark:text-muted-foreground'>
              A GitLab driver tells the Hub which project deploys an app. A Docker driver tells it
              which Hub agent runs the app's stacks on a swarm.
            </p>
          </div>
        )}
      </div>
    </div>
  )
}

const EMPTY_CONFIG: HubDriverConfig = {
  api: '',
  project: '',
  branch: 'production',
  pin_file: '.docker/nivaro-version',
  deploy_job: 'deploy_production'
}

function DriverForm({
  driver,
  fresh,
  onFresh,
  onSaved,
  onCancel,
  onDeleted,
  location
}: {
  driver: HubDriver | null
  /** The AWS location build that made this driver (its own page has the parts and actions). */
  location?: LocationSummary | null
  fresh: string | null
  onFresh: (token: string | null) => void
  onSaved: (id: number) => void
  onCancel: () => void
  onDeleted?: () => void
}) {
  const qc = useQueryClient()
  const stored = !!driver?.secret
  const [name, setName] = useState(driver?.name ?? '')
  const [kind, setKind] = useState<'gitlab' | 'docker'>(driver?.kind ?? 'gitlab')
  const [config, setConfig] = useState<HubDriverConfig>({
    ...EMPTY_CONFIG,
    ...(driver?.kind === 'docker' ? {} : driver?.config)
  })
  const [docker, setDocker] = useState(
    dockerDraftOf(driver?.kind === 'docker' ? driver.config : undefined)
  )
  const isDocker = kind === 'docker'
  const [token, setToken] = useState(stored ? HUB_MASK : '')
  const [tried, setTried] = useState(false)
  const [failure, setFailure] = useState<unknown>(null)
  /** Switching kind starts the other kind's fields clean (a GitLab token is no agent token). */
  const switchKind = (next: 'gitlab' | 'docker') => {
    if (next === kind) return
    setKind(next)
    setConfig({ api: '', project: '', branch: '', pin_file: '', deploy_job: '' })
    setDocker({ ...EMPTY_DOCKER_DRAFT })
    setToken('')
    onFresh(null)
    setTried(false)
    setFailure(null)
  }
  const set = (patch: Partial<HubDriverConfig>) => setConfig((c) => ({ ...c, ...patch }))

  const errors = {
    name: name.trim() ? '' : 'Give the driver a name',
    api: isDocker
      ? ''
      : /^https?:\/\/\S+$/i.test(config.api.trim())
        ? ''
        : 'The GitLab API address, e.g. https://gitlab.example.com/api/v4',
    project: isDocker || config.project.trim() ? '' : 'The project path, e.g. group/repo',
    branch: isDocker || config.branch.trim() ? '' : 'The branch deploys run on'
  }
  const invalid =
    Object.values(errors).some(Boolean) ||
    (isDocker && Object.values(dockerDraftErrors(docker)).some(Boolean))

  const save = useMutation({
    mutationFn: () => {
      const body = {
        name: name.trim(),
        config: isDocker
          ? dockerConfigBody(docker)
          : {
              api: config.api.trim().replace(/\/+$/, ''),
              project: config.project.trim(),
              branch: config.branch.trim(),
              pin_file: config.pin_file.trim(),
              deploy_job: config.deploy_job.trim()
            },
        // Unchanged = not sent (the stored token stays); cleared = removed.
        ...(token !== (stored ? HUB_MASK : '') ? { secret: token.trim() } : {})
      }
      return driver
        ? api.patch<{ data: HubDriver }>(`/hub/drivers/${driver.id}`, body).then((r) => r.data.data)
        : api.post<{ data: HubDriver }>('/hub/drivers', { kind, ...body }).then((r) => r.data.data)
    },
    onSuccess: (saved) => {
      // The agent check described the old address or token: it says nothing about the new ones.
      if (
        driver &&
        isDocker &&
        (token !== (stored ? HUB_MASK : '') ||
          docker.agent_url.trim().replace(/\/+$/, '') !==
            dockerDraftOf(driver.config).agent_url.replace(/\/+$/, ''))
      )
        void qc.resetQueries({ queryKey: dockerKeys.agent(driver.id) })
      setFailure(null)
      setToken(token.trim() ? HUB_MASK : '')
      void qc.invalidateQueries({ queryKey: hubKeys.drivers() })
      onSaved(saved?.id ?? driver?.id ?? 0)
    },
    onError: (err) => setFailure(err)
  })
  const remove = useMutation({
    mutationFn: () => api.delete(`/hub/drivers/${driver?.id}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: hubKeys.drivers() })
      onDeleted?.()
    },
    onError: (err) => hubToast(err, 'Could not delete the driver')
  })

  const id = (f: string) => `hub-driver-${driver?.id ?? 'new'}-${f}`
  return (
    <div className='p-4 sm:p-6'>
      <div className='max-w-[720px] space-y-5'>
        <div className='flex flex-wrap items-start gap-3'>
          <h2 className='m-0 min-w-0 flex-1 truncate text-[18px] font-semibold tracking-[-0.015em] text-slate-900 dark:text-foreground'>
            {driver ? driver.name : isDocker ? 'New Docker driver' : 'New driver'}
          </h2>
          {driver && (
            <ConfirmButton
              title='Delete driver'
              confirmLabel='Delete this driver?'
              className={dangerGhost}
              armedClassName={dangerArmed}
              disabled={remove.isPending}
              onConfirm={() => remove.mutate()}
            >
              <Trash2 className='h-3.5 w-3.5' aria-hidden /> Delete
            </ConfirmButton>
          )}
        </div>

        {location && (
          <Link
            to={locationPath(location.id, location.provider)}
            className='flex items-center gap-3 rounded-lg border border-slate-200 bg-white px-4 py-3 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/50 dark:border-border dark:bg-card'
          >
            <Cloud
              className='h-4 w-4 shrink-0 text-slate-500 dark:text-muted-foreground'
              aria-hidden
            />
            <span className='min-w-0 flex-1'>
              <span className='block text-[13px] font-medium text-slate-900 dark:text-foreground'>
                {providerWords(location.provider)} deploy location ·{' '}
                {locationStatusWords(location.status)}
              </span>
              <span className='block text-[12px] text-slate-500 dark:text-muted-foreground'>
                What it made, its monthly cost, Update agent and Remove are on its build page.
              </span>
            </span>
            <ChevronRight className='h-4 w-4 shrink-0 text-slate-400' aria-hidden />
          </Link>
        )}
        <div className='grid grid-cols-1 gap-4 rounded-lg border border-slate-200 bg-white p-4 sm:grid-cols-2 dark:border-border dark:bg-card'>
          <Field id={id('name')} label='Name' error={tried ? errors.name : null}>
            <Input
              id={id('name')}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder='EFP deploy repo'
              className='h-8 text-[13px]'
            />
          </Field>
          <Field
            id={id('kind')}
            label='Kind'
            hint={driver ? 'A driver keeps its kind.' : undefined}
          >
            <SimpleSelect
              value={kind}
              onChange={(v) => switchKind(v as 'gitlab' | 'docker')}
              options={[
                { value: 'gitlab', label: 'GitLab (merges and runs a deploy job)' },
                { value: 'docker', label: 'Docker (a Hub agent runs stacks on a swarm)' }
              ]}
              ariaLabel='Kind'
              disabled={!!driver}
              className='h-8 text-left text-[13px]'
              triggerProps={{ id: id('kind') }}
            />
          </Field>
          {isDocker ? (
            <DockerDriverFields
              idPrefix={id('docker')}
              draft={docker}
              onChange={(patch) => setDocker((d) => ({ ...d, ...patch }))}
              token={token}
              onTokenChange={setToken}
              tokenStored={stored}
              fresh={fresh}
              onFresh={onFresh}
              tried={tried}
            />
          ) : (
            <>
              <Field id={id('api')} label='GitLab API URL' error={tried ? errors.api : null}>
                <Input
                  id={id('api')}
                  value={config.api}
                  onChange={(e) => set({ api: e.target.value })}
                  placeholder='https://gitlab.example.com/api/v4'
                  inputMode='url'
                  className='h-8 text-[13px]'
                />
              </Field>
              <Field id={id('project')} label='Project' error={tried ? errors.project : null}>
                <Input
                  id={id('project')}
                  value={config.project}
                  onChange={(e) => set({ project: e.target.value })}
                  placeholder='group/repo'
                  className='h-8 font-mono text-[13px]'
                />
              </Field>
              <Field id={id('branch')} label='Branch' error={tried ? errors.branch : null}>
                <Input
                  id={id('branch')}
                  value={config.branch}
                  onChange={(e) => set({ branch: e.target.value })}
                  placeholder='production'
                  className='h-8 font-mono text-[13px]'
                />
              </Field>
              <Field
                id={id('pin')}
                label='Version pin file'
                hint='The file that names the version.'
              >
                <Input
                  id={id('pin')}
                  value={config.pin_file}
                  onChange={(e) => set({ pin_file: e.target.value })}
                  placeholder='.docker/nivaro-version'
                  className='h-8 font-mono text-[13px]'
                />
              </Field>
              <Field id={id('job')} label='Deploy job' hint='The pipeline job that deploys.'>
                <Input
                  id={id('job')}
                  value={config.deploy_job}
                  onChange={(e) => set({ deploy_job: e.target.value })}
                  placeholder='deploy_production'
                  className='h-8 font-mono text-[13px]'
                />
              </Field>
              <div className='sm:col-span-2'>
                <Field
                  id={id('token')}
                  label='Access token'
                  hint={
                    stored
                      ? 'Stored sealed. Leave as is to keep it; clear it to remove it.'
                      : 'A GitLab token that can read pipelines (read_api). Stored sealed.'
                  }
                >
                  <SecretInput id={id('token')} value={token} onChange={setToken} stored={stored} />
                </Field>
              </div>
            </>
          )}
        </div>

        {isDocker && driver && (
          <AgentCheck
            driverId={driver.id}
            dirty={
              token !== (stored ? HUB_MASK : '') ||
              JSON.stringify(docker) !== JSON.stringify(dockerDraftOf(driver.config))
            }
          />
        )}
        {isDocker && driver && <DriverStorageCard driverId={driver.id} />}
        {isDocker && driver && <DriverRegistriesCard driverId={driver.id} />}

        {failure != null && (
          <ErrorNotice description={hubError(failure, 'Could not save the driver')} />
        )}

        <div className='flex items-center gap-2'>
          <Button
            size='sm'
            className='h-8 bg-nvr-cyan text-white hover:bg-nvr-cyan/90'
            disabled={save.isPending}
            onClick={() => {
              setTried(true)
              if (!invalid) save.mutate()
            }}
          >
            {save.isPending ? 'Saving…' : driver ? 'Save' : 'Add driver'}
          </Button>
          <Button size='sm' variant='ghost' className='h-8' onClick={onCancel}>
            {driver ? 'Close' : 'Cancel'}
          </Button>
        </div>
      </div>
    </div>
  )
}

/** AWS and Azure location builds that have no driver yet (building, stopped or interrupted). */
function UnfinishedBuilds({ builds }: { builds: LocationSummary[] }) {
  return (
    <div className='border-b border-slate-200 p-2 dark:border-border'>
      <p className='m-0 px-1.5 pt-1 pb-1.5 text-[11px] font-medium text-slate-500 dark:text-muted-foreground'>
        Cloud locations not ready yet
      </p>
      <ul className='m-0 list-none space-y-0.5 p-0'>
        {builds.map((b) => (
          <li key={b.id}>
            <Link
              to={locationPath(b.id, b.provider)}
              className='flex w-full items-center gap-2 rounded-md px-2.5 py-2 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/50'
            >
              <Cloud
                className='h-3.5 w-3.5 shrink-0 text-slate-500 dark:text-muted-foreground'
                aria-hidden
              />
              <span className='min-w-0 flex-1 truncate text-[13px] font-medium text-slate-900 dark:text-foreground'>
                {b.name}
              </span>
              <ToneChip compact tone={LOCATION_STATUS_TONE[b.status] ?? 'neutral'}>
                {locationStatusWords(b.status)}
              </ToneChip>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  )
}
