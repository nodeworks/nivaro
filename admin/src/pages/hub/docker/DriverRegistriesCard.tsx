import { ConfirmButton, ErrorNotice, QueryErrorState } from '@nivaro/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SimpleSelect } from '@/components/ui/simple-select'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import { cn, formatRelative } from '@/lib/utils'
import { HUB_MASK, hubError, hubToast } from '../hub-api'
import { dangerArmed, Field, ghostButton, SecretInput, SectionCard, ToneChip } from '../hub-parts'
import { fetchConnections, providerKeys } from '../providers/providers-api'
import {
  CHECK_WORDS,
  checkRegistry,
  createRegistry,
  type DriverRegistry,
  deleteRegistry,
  fetchRegistries,
  KIND_WORDS,
  type RegistryDraft,
  type RegistryKind,
  registryKeys,
  repositoriesOf,
  updateRegistry
} from './registries-api'

/**
 * Private registries a Docker driver may pull app images from (Hub agent 0.2.8). Credentials are
 * sealed on the Hub and handed to the agent only with the write that pulls; the repositories
 * listed here are the only private images this driver runs.
 */
export function DriverRegistriesCard({ driverId }: { driverId: number }) {
  const q = useQuery({
    queryKey: registryKeys.list(driverId),
    queryFn: () => fetchRegistries(driverId),
    retry: false
  })
  const [editing, setEditing] = useState<DriverRegistry | 'new' | null>(null)
  return (
    <SectionCard
      title='Private registries'
      description='Where this driver may pull app images from besides the Hub image. The token stays sealed on the Hub and goes to the agent only for the pull.'
      actions={
        editing === null && (
          <button type='button' className={ghostButton} onClick={() => setEditing('new')}>
            <Plus className='h-3.5 w-3.5' aria-hidden /> Add registry
          </button>
        )
      }
    >
      {editing !== null && (
        <RegistryForm
          driverId={driverId}
          current={editing === 'new' ? null : editing}
          onDone={() => setEditing(null)}
        />
      )}
      <div className='px-4 py-3'>
        {q.isPending ? (
          <Skeleton className='h-10 w-full' />
        ) : q.isError ? (
          <QueryErrorState error={q.error} what='the registries' onRetry={() => void q.refetch()} />
        ) : q.data.length === 0 ? (
          <p className='m-0 text-[12px] text-slate-500 dark:text-muted-foreground'>
            None yet. Stacks on this driver run the Hub image only.
          </p>
        ) : (
          <ul className='m-0 list-none divide-y divide-slate-100 p-0 dark:divide-border/60'>
            {q.data.map((r) => (
              <RegistryRow key={r.id} driverId={driverId} r={r} onEdit={() => setEditing(r)} />
            ))}
          </ul>
        )}
      </div>
    </SectionCard>
  )
}

function RegistryRow({
  driverId,
  r,
  onEdit
}: {
  driverId: number
  r: DriverRegistry
  onEdit: () => void
}) {
  const qc = useQueryClient()
  const refresh = () => void qc.invalidateQueries({ queryKey: registryKeys.list(driverId) })
  const check = useMutation({
    mutationFn: () => checkRegistry(driverId, r.id),
    onSuccess: (result) => {
      if (result === 'ok') toast.success(`${r.registry}: signed in`)
      else toast.error(`${r.registry}: ${(CHECK_WORDS[result] ?? result).toLowerCase()}`)
      refresh()
    },
    onError: (e) => hubToast(e, 'Could not check the registry')
  })
  const remove = useMutation({
    mutationFn: () => deleteRegistry(driverId, r.id),
    onSuccess: refresh,
    onError: (e) => hubToast(e, 'Could not remove the registry')
  })
  const ok = r.last_check === 'ok'
  return (
    <li className='flex flex-wrap items-start gap-x-3 gap-y-2 py-2.5 first:pt-0 last:pb-0'>
      <div className='min-w-0 flex-[1_1_280px] space-y-1'>
        <p className='m-0 flex flex-wrap items-center gap-2'>
          <span className='break-all font-mono text-[12.5px] font-medium text-slate-900 dark:text-foreground'>
            {r.registry}
          </span>
          <ToneChip compact tone='neutral'>
            {KIND_WORDS[r.kind]}
          </ToneChip>
          {r.last_check && (
            <ToneChip compact tone={ok ? 'ok' : 'warn'}>
              {CHECK_WORDS[r.last_check] ?? r.last_check}
              {r.last_check_at ? ` · ${formatRelative(r.last_check_at)}` : ''}
            </ToneChip>
          )}
        </p>
        <p className='m-0 break-all font-mono text-[11.5px] text-slate-600 dark:text-slate-300'>
          {r.repositories.join(', ')}
        </p>
        {r.kind === 'basic' && r.username && (
          <p className='m-0 text-[11.5px] text-slate-500 dark:text-muted-foreground'>
            Signs in as <span className='font-mono'>{r.username}</span>
            {r.secret_set ? '' : ' — no token stored'}
          </p>
        )}
      </div>
      <div className='flex flex-wrap items-center gap-1'>
        <button
          type='button'
          className={ghostButton}
          disabled={check.isPending}
          onClick={() => check.mutate()}
        >
          <RefreshCw className={cn('h-3.5 w-3.5', check.isPending && 'animate-spin')} aria-hidden />
          {check.isPending ? 'Checking…' : 'Check'}
        </button>
        <button type='button' className={ghostButton} onClick={onEdit}>
          <Pencil className='h-3.5 w-3.5' aria-hidden /> Edit
        </button>
        <ConfirmButton
          title={`Remove ${r.registry}`}
          confirmLabel='Remove it?'
          className={ghostButton}
          armedClassName={dangerArmed}
          disabled={remove.isPending}
          onConfirm={() => remove.mutate()}
        >
          <Trash2 className='h-3.5 w-3.5' aria-hidden />
          <span className='sr-only'>Remove {r.registry}</span>
        </ConfirmButton>
      </div>
    </li>
  )
}

function RegistryForm({
  driverId,
  current,
  onDone
}: {
  driverId: number
  current: DriverRegistry | null
  onDone: () => void
}) {
  const qc = useQueryClient()
  const id = (k: string) => `registry-${driverId}-${current?.id ?? 'new'}-${k}`
  const [registry, setRegistry] = useState(current?.registry ?? '')
  const [kind, setKind] = useState<RegistryKind>(current?.kind ?? 'basic')
  const [username, setUsername] = useState(current?.username ?? '')
  const [secret, setSecret] = useState(current?.secret_set ? HUB_MASK : '')
  const [repos, setRepos] = useState((current?.repositories ?? []).join('\n'))
  const [connection, setConnection] = useState<number | null>(current?.connection_id ?? null)
  const connections = useQuery({
    queryKey: providerKeys.connections(),
    queryFn: fetchConnections,
    enabled: kind === 'ecr',
    retry: false
  })
  const aws = (connections.data ?? []).filter((c) => c.provider === 'aws')
  const save = useMutation({
    mutationFn: () => {
      const draft: RegistryDraft = {
        registry,
        kind,
        username,
        secret: secret === HUB_MASK ? '' : secret,
        repositories: repositoriesOf(repos),
        connection_id: connection
      }
      return current ? updateRegistry(driverId, current.id, draft) : createRegistry(driverId, draft)
    },
    onSuccess: (saved) => {
      toast.success(current ? 'Registry saved' : 'Registry added', {
        description:
          saved?.agent_synced === true
            ? 'The machine was told the new list.'
            : 'The agent gets the list with the next deploy.'
      })
      void qc.invalidateQueries({ queryKey: registryKeys.list(driverId) })
      onDone()
    }
  })
  const ready =
    registry.trim() &&
    repositoriesOf(repos).length > 0 &&
    (kind !== 'basic' || (username.trim() && (secret || current?.secret_set))) &&
    (kind !== 'ecr' || connection != null)
  const host = registry.trim().toLowerCase() || 'registry.example.com'
  return (
    <div className='space-y-3 border-b border-slate-200 bg-slate-50 px-4 py-3 dark:border-border dark:bg-muted/40'>
      <div className='grid gap-3 sm:grid-cols-2'>
        <Field
          id={id('host')}
          label='Registry'
          hint={current ? 'The host cannot change: remove it and add the new one.' : undefined}
        >
          <Input
            id={id('host')}
            value={registry}
            disabled={!!current}
            onChange={(e) => setRegistry(e.target.value)}
            placeholder='registry.example.com'
            spellCheck={false}
            className='h-8 font-mono text-[13px]'
          />
        </Field>
        <Field id={id('kind')} label='Sign-in'>
          <SimpleSelect
            value={kind}
            onChange={(v) => setKind(v as RegistryKind)}
            options={[
              { value: 'basic', label: 'User name and token (GitLab deploy token too)' },
              { value: 'ecr', label: 'Amazon ECR (the Hub refreshes the token)' },
              { value: 'none', label: 'Public (no sign-in)' }
            ]}
            ariaLabel='Sign-in'
            className='h-8 bg-white text-left text-[13px] dark:bg-background'
            triggerProps={{ id: id('kind') }}
          />
        </Field>
        {kind === 'basic' && (
          <>
            <Field
              id={id('user')}
              label='User name'
              hint='For a GitLab deploy token: gitlab+deploy-token-…'
            >
              <Input
                id={id('user')}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete='off'
                spellCheck={false}
                className='h-8 font-mono text-[13px]'
              />
            </Field>
            <Field
              id={id('secret')}
              label='Token or password'
              hint={
                current?.secret_set
                  ? 'Stored sealed. Leave as is to keep it.'
                  : 'Read-only access is enough (GitLab: read_registry). Stored sealed.'
              }
            >
              <SecretInput
                id={id('secret')}
                value={secret}
                onChange={setSecret}
                stored={!!current?.secret_set}
              />
            </Field>
          </>
        )}
        {kind === 'ecr' && (
          <Field
            id={id('connection')}
            label='AWS connection'
            hint='The Hub asks ECR for a 12-hour token with it (it needs ecr:GetAuthorizationToken). The host is <account>.dkr.ecr.<region>.amazonaws.com.'
          >
            <SimpleSelect
              value={connection == null ? '' : String(connection)}
              onChange={(v) => setConnection(v ? Number(v) : null)}
              options={[
                {
                  value: '',
                  label: connections.isPending
                    ? 'Loading…'
                    : aws.length
                      ? 'Pick a connection'
                      : 'No AWS connection yet'
                },
                ...aws.map((c) => ({ value: String(c.id), label: c.name }))
              ]}
              ariaLabel='AWS connection'
              className='h-8 bg-white text-left text-[13px] dark:bg-background'
              triggerProps={{ id: id('connection') }}
            />
          </Field>
        )}
      </div>
      <Field
        id={id('repos')}
        label='Repositories this driver may run'
        hint={`One per line. A whole repository (${host}/group/app) or everything under a path, ending in / (${host}/group/).`}
      >
        <Textarea
          id={id('repos')}
          value={repos}
          onChange={(e) => setRepos(e.target.value)}
          rows={3}
          spellCheck={false}
          className='font-mono text-[12.5px]'
        />
      </Field>
      {save.error != null && (
        <ErrorNotice description={hubError(save.error, 'Could not save the registry')} />
      )}
      <div className='flex gap-2'>
        <Button
          size='sm'
          className='h-8 bg-nvr-cyan text-white hover:bg-nvr-cyan/90'
          disabled={!ready || save.isPending}
          onClick={() => save.mutate()}
        >
          {save.isPending ? 'Saving…' : current ? 'Save' : 'Add registry'}
        </Button>
        <Button size='sm' variant='ghost' className='h-8' onClick={onDone}>
          Cancel
        </Button>
      </div>
    </div>
  )
}
