import { ErrorNotice, useUnsavedWork } from '@nivaro/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Play, Plus, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SimpleSelect } from '@/components/ui/simple-select'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { StackEstimate } from '../costs/StackEstimate'
import {
  BLOCKER_COPY,
  fetchComponents,
  HUB_MASK,
  type HubEnvironment,
  hubError,
  hubKeys
} from '../hub-api'
import { Field, ghostButton } from '../hub-parts'
import { dockerKeys, fetchAgentHealth } from './docker-api'
import { StackImageField } from './StackImageField'
import {
  fetchStackSettings,
  GENERATED_SECRETS,
  putStackSettings,
  refusalOf,
  type StackSettings,
  stackKeys
} from './stack-api'

/**
 * Nivaro Hub (phase 4) — the stack settings editor (Hub admins): size, Redis, publish port,
 * plain settings, secrets (masks only; Replace never pre-fills) and extension pins. The server
 * refuses a key it does not accept (SETTING_INVALID naming the key); that lands on its row.
 */

interface KvRow {
  id: number
  key: string
  value: string
}
interface SecretRow {
  id: number
  key: string
  /** Stored on the server (shown as the mask). */
  stored: boolean
  /** A typed replacement or a new value; '' = not replacing. */
  value: string
  replacing: boolean
  cleared: boolean
}

interface Draft {
  size: string
  redis: string
  port: string
  settings: KvRow[]
  secrets: SecretRow[]
  pins: KvRow[]
  /** Where the files sit (agent 0.2.2): '' = not set. */
  uploadsFolder: string
  filesSubfolder: string
  runAs: string
}

/** Field-level refusals for the files settings (one input each, so no row id). */
const FILE_KINDS = ['uploads_folder', 'files_subfolder', 'run_as']

let nextId = 1
const rid = () => nextId++

function draftOf(s: StackSettings): Draft {
  return {
    size: s.size,
    redis: s.redis,
    port: s.publish_port == null ? '' : String(s.publish_port),
    settings: Object.entries(s.settings).map(([key, value]) => ({ id: rid(), key, value })),
    secrets: Object.keys(s.secrets).map((key) => ({
      id: rid(),
      key,
      stored: true,
      value: '',
      replacing: false,
      cleared: false
    })),
    pins: Object.entries(s.extension_pins ?? {}).map(([key, value]) => ({ id: rid(), key, value })),
    uploadsFolder: s.files?.uploads_folder ?? '',
    filesSubfolder: s.files?.files_subfolder ?? '',
    runAs: s.files?.run_as ?? 'image'
  }
}

/** The body a save sends; unchanged secrets go back as the mask so the server keeps them. */
export function settingsBody(d: Draft, withPort: boolean, pinsKnown: boolean) {
  const secrets: Record<string, string | null> = {}
  const rotate: string[] = []
  for (const r of d.secrets) {
    const key = r.key.trim()
    if (!key) continue
    if (r.cleared) secrets[key] = null
    else if (r.value !== '' && (r.replacing || !r.stored)) {
      secrets[key] = r.value
      if (r.stored && GENERATED_SECRETS.includes(key)) rotate.push(key)
    } else if (r.stored) secrets[key] = HUB_MASK
  }
  const pairs = (rows: KvRow[]) =>
    Object.fromEntries(rows.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.value.trim()]))
  // SQLite is one process: the form shows (and sends) size small whatever was picked before.
  const sqlite = d.settings.some((r) => r.key.trim() === 'DB_CLIENT' && r.value === 'sqlite')
  return {
    size: sqlite ? 'small' : d.size,
    redis: d.redis,
    ...(withPort ? { publish_port: d.port.trim() === '' ? null : Number(d.port) } : {}),
    settings: Object.fromEntries(
      d.settings.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.value])
    ),
    secrets,
    ...(rotate.length ? { rotate } : {}),
    ...(pinsKnown ? { extension_pins: pairs(d.pins) } : {}),
    uploads_folder: d.uploadsFolder.trim() || null,
    files_subfolder: d.filesSubfolder.trim() || null,
    run_as: d.runAs === 'app' ? 'app' : 'image'
  }
}

/** A row's refusal in plain words, by code — never the server's own message text. */
function rowText(code: string | null): string {
  const c = code ? BLOCKER_COPY[code] : undefined
  if (!c) return 'This value is not accepted.'
  return c.hint ? `${c.title}. ${c.hint}` : c.title
}

/** A refusal about a whole list (or an entry with no row): neutral, never the server's text. */
const LIST_COPY: Record<string, string> = {
  setting: 'Check the Settings list: an entry is not accepted, or there are too many.',
  secret: 'Check the Secrets list: an entry is not accepted, or there are too many.',
  extension_pin: 'Check the Extension pins list: an entry is not accepted, or there are too many.'
}

const keyIn = (message: string, key: string) =>
  key !== '' &&
  new RegExp(`(^|[^A-Za-z0-9_])${key.replace(/\W/g, '\\$&')}($|[^A-Za-z0-9_])`).test(message)

export function StackSettingsEditor({
  env,
  appId,
  idPrefix = '',
  stackName = null,
  onApplyNow
}: {
  env: HubEnvironment
  appId: number
  /** Unique per mount (the table and the phone list can both hold an editor). */
  idPrefix?: string
  /** The placement's swarm stack name: names the stack's own folder on an NFS export. */
  stackName?: string | null
  /** A stack runs: after a save, offer Apply now (P4-30). */
  onApplyNow?: () => void
}) {
  const qc = useQueryClient()
  const q = useQuery({
    queryKey: stackKeys.settings(env.id),
    queryFn: () => fetchStackSettings(env.id),
    retry: false,
    refetchOnWindowFocus: false
  })
  // The agent's edge decides whether a publish port applies: read it through the stack component.
  const comps = useQuery({
    queryKey: hubKeys.components(env.placement_id ?? 0),
    queryFn: () => fetchComponents(env.placement_id as number),
    enabled: env.placement_id != null,
    retry: false
  })
  const driverId = comps.data?.find((c) => c.kind === 'stack')?.driver_id ?? null
  const agent = useQuery({
    queryKey: dockerKeys.agent(driverId ?? 0),
    queryFn: () => fetchAgentHealth(driverId as number),
    enabled: driverId != null,
    retry: false
  })
  const [draft, setDraft] = useState<Draft | null>(null)
  const [base, setBase] = useState('')
  const [fieldError, setFieldError] = useState<{ kind: string; id: number; text: string } | null>(
    null
  )
  const [notice, setNotice] = useState<unknown>(null)
  /** Saved and not edited since: the settings reach the stack on the next deploy or Apply now. */
  const [saved, setSaved] = useState(false)
  // A list-wide refusal (too many entries, a named entry with no row): own copy, no raw text.
  const [listNotice, setListNotice] = useState<string | null>(null)
  const seeded = useRef<unknown>(null)

  const seed = (data: StackSettings) => {
    seeded.current = data
    const d = draftOf(data)
    setDraft(d)
    setBase(JSON.stringify(settingsBody(d, true, true)))
  }

  const showPort = agent.data?.edge === 'publish' || (q.data?.publish_port ?? null) !== null
  const pinsKnown = q.data?.extension_pins != null
  const dirty = useMemo(
    () => !!draft && JSON.stringify(settingsBody(draft, true, true)) !== base,
    [draft, base]
  )
  useUnsavedWork(dirty, `Stack settings (${env.key})`)

  // A fresh read never lands over unsaved edits; once the draft is clean again (saved, discarded
  // or edited back) the newest data seeds it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: seed is stable enough; runs on data and cleanliness
  useEffect(() => {
    // A blank row the user just added is not "dirty" (it is never sent) but is unsaved work.
    const blank =
      !!draft && [...draft.settings, ...draft.secrets, ...draft.pins].some((r) => !r.key.trim())
    if (q.data && seeded.current !== q.data && !dirty && !blank) seed(q.data)
  }, [q.data, dirty, draft])

  const save = useMutation({
    mutationFn: () => putStackSettings(env.id, settingsBody(draft as Draft, showPort, pinsKnown)),
    onSuccess: (s) => {
      seed(s)
      qc.setQueryData(stackKeys.settings(env.id), s)
      setFieldError(null)
      setNotice(null)
      setListNotice(null)
      setSaved(true)
      void qc.invalidateQueries({ queryKey: hubKeys.app(appId) })
    },
    onError: (err) => {
      const { code, message, field } = refusalOf(err)
      const d = draft as Draft
      const onRow = (kind: string, id: number) => {
        setNotice(null)
        setListNotice(null)
        setFieldError({ kind, id, text: rowText(code) })
      }
      if (field && FILE_KINDS.includes(field.kind)) return onRow(field.kind, 0)
      if (field) {
        // The server names the entry: pick its row by key, never by searching the message.
        const key = field.key?.trim()
        const rows =
          field.kind === 'setting'
            ? d.settings
            : field.kind === 'secret'
              ? d.secrets
              : field.kind === 'extension_pin'
                ? d.pins
                : null
        const hit = key && rows ? rows.find((r) => r.key.trim() === key) : undefined
        if (hit) return onRow(field.kind === 'extension_pin' ? 'pin' : field.kind, hit.id)
        const list = LIST_COPY[field.kind]
        if (list) {
          setFieldError(null)
          setNotice(null)
          setListNotice(list)
          return
        }
      } else if (message) {
        // Older answers carry no `field`: the key name in the message is the fallback.
        const s = d.settings.find((r) => keyIn(message, r.key.trim()))
        if (s) return onRow('setting', s.id)
        const sec = d.secrets.find((r) => keyIn(message, r.key.trim()))
        if (sec) return onRow('secret', sec.id)
        const p = d.pins.find((r) => keyIn(message, r.key.trim()))
        if (p) return onRow('pin', p.id)
      }
      setFieldError(null)
      setListNotice(null)
      setNotice(err)
    }
  })

  if (q.isPending) return <Skeleton className='h-24 w-full' />
  if (q.isError)
    return (
      <ErrorNotice
        description={hubError(q.error, 'Could not load the stack settings')}
        onRetry={() => void q.refetch()}
      />
    )
  if (!draft) return null
  const set = (patch: Partial<Draft>) => setDraft({ ...draft, ...patch })
  const sqlite = draft.settings.some((r) => r.key.trim() === 'DB_CLIENT' && r.value === 'sqlite')
  const size = sqlite ? 'small' : draft.size
  const rowErr = (kind: string, id: number) =>
    fieldError && fieldError.kind === kind && fieldError.id === id ? fieldError.text : null
  const idp = `hub-stack-${env.id}${idPrefix}`
  // Where the files land, relative to the agent's NFS export (agent 0.2.3).
  const noExport = !!agent.data && !agent.data.volume_nfs
  const ownFolder = `${stackName ?? '<stack>'}/uploads`
  const filesPath = `${draft.uploadsFolder.trim() || ownFolder}/${
    draft.filesSubfolder.trim() ? `${draft.filesSubfolder.trim()}/` : ''
  }`

  const kvRows = (
    kind: 'setting' | 'pin',
    rows: KvRow[],
    put: (rows: KvRow[]) => void,
    ph: { key: string; value: string }
  ) =>
    rows.map((r) => (
      <li key={r.id} className='space-y-1'>
        {/* Phone: name on its own line, value under it; sm and up: one line. */}
        <div className='grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 sm:flex'>
          <Input
            aria-label={`${kind === 'pin' ? 'Extension id' : 'Setting name'}`}
            value={r.key}
            onChange={(e) =>
              put(
                rows.map((x) =>
                  x.id === r.id
                    ? {
                        ...x,
                        key: kind === 'setting' ? e.target.value.toUpperCase() : e.target.value
                      }
                    : x
                )
              )
            }
            placeholder={ph.key}
            spellCheck={false}
            aria-invalid={rowErr(kind, r.id) ? true : undefined}
            className={cn(
              'col-start-1 row-start-1 h-8 w-full shrink-0 font-mono text-[12px] sm:w-56',
              rowErr(kind, r.id) && 'border-red-400 dark:border-red-500/60'
            )}
          />
          <Input
            aria-label={kind === 'pin' ? 'Pinned image' : 'Setting value'}
            value={r.value}
            onChange={(e) =>
              put(rows.map((x) => (x.id === r.id ? { ...x, value: e.target.value } : x)))
            }
            placeholder={ph.value}
            spellCheck={false}
            className='col-start-1 row-start-2 h-8 min-w-0 flex-1 font-mono text-[12px]'
          />
          <button
            type='button'
            aria-label='Remove row'
            data-tip='Remove'
            className={cn(ghostButton, 'col-start-2 row-span-2 row-start-1')}
            onClick={() => put(rows.filter((x) => x.id !== r.id))}
          >
            <X className='h-3.5 w-3.5' aria-hidden />
          </button>
        </div>
        {rowErr(kind, r.id) && (
          <p role='alert' className='m-0 text-[11px] text-red-600 dark:text-red-400'>
            {rowErr(kind, r.id)}
          </p>
        )}
      </li>
    ))

  const updSecret = (id: number, patch: Partial<SecretRow>) =>
    set({ secrets: draft.secrets.map((x) => (x.id === id ? { ...x, ...patch } : x)) })

  return (
    <div className='space-y-4'>
      {q.data?.saved && (
        <StackImageField envId={env.id} idPrefix={idp} current={q.data.image_repository ?? null} />
      )}
      {q.data?.secrets_error && (
        <p className='m-0 text-[11px] text-amber-700 dark:text-amber-400'>
          The stored secrets cannot be read with this Hub's encryption key, so their names are
          unknown. Saving leaves them as they are.
        </p>
      )}
      <div className='grid grid-cols-1 gap-3 sm:grid-cols-3'>
        <Field
          id={`${idp}-size`}
          label='Size'
          hint={
            sqlite
              ? 'SQLite is one file one process can write, so the size stays small.'
              : undefined
          }
        >
          <SimpleSelect
            value={size}
            onChange={(v) => set({ size: v })}
            disabled={sqlite}
            ariaLabel='Size'
            className='h-8 text-[13px]'
            triggerProps={{ id: `${idp}-size` }}
            options={[
              { value: 'small', label: 'Small' },
              { value: 'medium', label: 'Medium' },
              { value: 'large', label: 'Large' }
            ]}
          />
        </Field>
        <Field
          id={`${idp}-redis`}
          label='Redis'
          hint={
            draft.redis !== 'bundled' ? undefined : agent.data?.redis_pin_label ? (
              `Runs only on swarm nodes labelled ${agent.data.redis_pin_label}.`
            ) : agent.data?.volume_nfs ? (
              <span className='text-amber-700 dark:text-amber-400'>
                Runs on any node, so after a move it starts empty (sign-ins and locks reset). To
                keep it on one node, set HUB_AGENT_REDIS_PIN_LABEL on the agent.
              </span>
            ) : undefined
          }
        >
          <SimpleSelect
            value={draft.redis}
            onChange={(v) => set({ redis: v })}
            ariaLabel='Redis'
            className='h-8 text-[13px]'
            triggerProps={{ id: `${idp}-redis` }}
            options={[
              { value: 'bundled', label: 'Bundled with the stack' },
              { value: 'external', label: 'External (REDIS_URL secret)' }
            ]}
          />
        </Field>
        {showPort && (
          <Field id={`${idp}-port`} label='Publish port' hint='The host port the agent publishes.'>
            <Input
              id={`${idp}-port`}
              inputMode='numeric'
              value={draft.port}
              onChange={(e) => set({ port: e.target.value.replace(/\D/g, '') })}
              className='h-8 font-mono text-[13px]'
            />
          </Field>
        )}
      </div>

      <section aria-label='Files' className='space-y-1.5'>
        <h5 className='m-0 text-[12px] font-semibold text-slate-800 dark:text-foreground'>Files</h5>
        <div className='grid grid-cols-1 gap-3 sm:grid-cols-3'>
          <Field
            id={`${idp}-uploads-folder`}
            label='Uploads folder'
            error={rowErr('uploads_folder', 0)}
            hint={
              noExport
                ? 'Needs an agent that keeps uploads on an NFS export.'
                : "An existing folder on the agent's NFS export, used as it is. Empty: the stack's own folder, which the agent creates."
            }
          >
            <Input
              id={`${idp}-uploads-folder`}
              value={draft.uploadsFolder}
              placeholder={ownFolder}
              // Like Size under SQLite: an agent without an export cannot use one. A stored
              // value stays editable so it can be cleared.
              disabled={noExport && draft.uploadsFolder === ''}
              onChange={(e) => set({ uploadsFolder: e.target.value })}
              className='h-8 font-mono text-[13px]'
            />
          </Field>
          <Field
            id={`${idp}-files-subfolder`}
            label='Files sub-folder'
            error={rowErr('files_subfolder', 0)}
            hint='Only when the files sit one folder down inside the uploads folder (sets STORAGE_LOCAL_ROOT). Empty: the uploads folder itself.'
          >
            <Input
              id={`${idp}-files-subfolder`}
              value={draft.filesSubfolder}
              onChange={(e) => set({ filesSubfolder: e.target.value })}
              className='h-8 font-mono text-[13px]'
            />
          </Field>
          <Field
            id={`${idp}-run-as`}
            label='Run as'
            error={rowErr('run_as', 0)}
            hint={
              draft.runAs === 'app'
                ? 'The app never runs as root: right for an NFS export with root squash.'
                : 'Pick uid 1000 for an NFS export with root squash: root in the container cannot write there.'
            }
          >
            <SimpleSelect
              value={draft.runAs}
              onChange={(v) => set({ runAs: v })}
              ariaLabel='Run as'
              className='h-8 text-[13px]'
              triggerProps={{ id: `${idp}-run-as` }}
              options={[
                { value: 'image', label: 'Image default (steps down to uid 1000)' },
                { value: 'app', label: 'uid 1000 from the start' }
              ]}
            />
          </Field>
        </div>
        {agent.data?.volume_nfs && (
          <p className='m-0 text-[11px] text-slate-500 dark:text-muted-foreground'>
            Files at{' '}
            <span className='font-mono text-slate-700 dark:text-foreground'>{filesPath}</span> on
            the NFS export.
          </p>
        )}
      </section>

      <section aria-label='Settings' className='space-y-1.5'>
        <h5 className='m-0 text-[12px] font-semibold text-slate-800 dark:text-foreground'>
          Settings
        </h5>
        <ul className='m-0 list-none space-y-1.5 p-0'>
          {kvRows('setting', draft.settings, (settings) => set({ settings }), {
            key: 'NAME',
            value: 'value'
          })}
        </ul>
        <button
          type='button'
          className={ghostButton}
          onClick={() => set({ settings: [...draft.settings, { id: rid(), key: '', value: '' }] })}
        >
          <Plus className='h-3.5 w-3.5' aria-hidden /> Add setting
        </button>
      </section>

      <section aria-label='Secrets' className='space-y-1.5'>
        <h5 className='m-0 text-[12px] font-semibold text-slate-800 dark:text-foreground'>
          Secrets
        </h5>
        <ul className='m-0 list-none space-y-1.5 p-0'>
          {draft.secrets.map((r) => {
            const generated = GENERATED_SECRETS.includes(r.key)
            return (
              <li key={r.id} className='space-y-1'>
                <div className='flex flex-wrap items-center gap-2'>
                  {r.stored ? (
                    <span className='flex w-full shrink-0 items-center gap-1.5 sm:w-56'>
                      <span className='min-w-0 truncate font-mono text-[12px]'>{r.key}</span>
                      {generated && (
                        <span className='shrink-0 rounded-full border border-slate-200 px-1.5 text-[10px] text-slate-500 dark:border-border dark:text-muted-foreground'>
                          generated
                        </span>
                      )}
                    </span>
                  ) : (
                    <Input
                      aria-label='Secret name'
                      value={r.key}
                      onChange={(e) => updSecret(r.id, { key: e.target.value.toUpperCase() })}
                      placeholder='NAME'
                      spellCheck={false}
                      className='h-8 w-full shrink-0 font-mono text-[12px] sm:w-56'
                    />
                  )}
                  {r.cleared ? (
                    <>
                      <span className='text-[12px] text-slate-500 dark:text-muted-foreground'>
                        Will be removed
                      </span>
                      <button
                        type='button'
                        className={ghostButton}
                        onClick={() => updSecret(r.id, { cleared: false })}
                      >
                        Undo
                      </button>
                    </>
                  ) : r.stored && !r.replacing ? (
                    <>
                      <span className='font-mono text-[12px] text-slate-500 dark:text-muted-foreground'>
                        {HUB_MASK}
                      </span>
                      <button
                        type='button'
                        className={ghostButton}
                        onClick={() => updSecret(r.id, { replacing: true })}
                      >
                        Replace
                      </button>
                      {!generated && (
                        <button
                          type='button'
                          className={ghostButton}
                          onClick={() => updSecret(r.id, { cleared: true })}
                        >
                          Clear
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      <Input
                        type='password'
                        autoComplete='new-password'
                        spellCheck={false}
                        aria-label={r.stored ? `New value for ${r.key}` : 'Secret value'}
                        placeholder={r.stored ? 'New value' : 'value'}
                        value={r.value}
                        onChange={(e) => updSecret(r.id, { value: e.target.value })}
                        className='h-8 min-w-0 flex-1 font-mono text-[12px]'
                      />
                      <button
                        type='button'
                        className={ghostButton}
                        onClick={() =>
                          r.stored
                            ? updSecret(r.id, { replacing: false, value: '' })
                            : set({ secrets: draft.secrets.filter((x) => x.id !== r.id) })
                        }
                      >
                        Cancel
                      </button>
                    </>
                  )}
                </div>
                {r.replacing && r.key === 'ENCRYPTION_KEY' && (
                  <p className='m-0 text-[11px] text-amber-700 dark:text-amber-400'>
                    Data encrypted with the old key becomes unreadable.
                  </p>
                )}
                {rowErr('secret', r.id) && (
                  <p role='alert' className='m-0 text-[11px] text-red-600 dark:text-red-400'>
                    {rowErr('secret', r.id)}
                  </p>
                )}
              </li>
            )
          })}
        </ul>
        <button
          type='button'
          className={ghostButton}
          onClick={() =>
            set({
              secrets: [
                ...draft.secrets,
                { id: rid(), key: '', stored: false, value: '', replacing: true, cleared: false }
              ]
            })
          }
        >
          <Plus className='h-3.5 w-3.5' aria-hidden /> Add secret
        </button>
      </section>

      {pinsKnown ? (
        <section aria-label='Extension pins' className='space-y-1.5'>
          <h5 className='m-0 text-[12px] font-semibold text-slate-800 dark:text-foreground'>
            Extension pins
          </h5>
          <ul className='m-0 list-none space-y-1.5 p-0'>
            {kvRows('pin', draft.pins, (pins) => set({ pins }), {
              key: 'extension-id',
              value: 'repo@sha256:…'
            })}
          </ul>
          <button
            type='button'
            className={ghostButton}
            onClick={() => set({ pins: [...draft.pins, { id: rid(), key: '', value: '' }] })}
          >
            <Plus className='h-3.5 w-3.5' aria-hidden /> Add pin
          </button>
        </section>
      ) : (
        <p className='m-0 text-[11px] text-amber-700 dark:text-amber-400'>
          The stored extension pins cannot be read, so they are left alone.
        </p>
      )}

      <StackEstimate envId={env.id} size={size} />

      {listNotice && (
        <p role='alert' className='m-0 text-[12px] text-red-600 dark:text-red-400'>
          {listNotice}
        </p>
      )}
      {notice != null && (
        <ErrorNotice description={hubError(notice, 'Could not save the settings')} />
      )}
      {saved && !dirty && (
        <div role='status' className='flex flex-wrap items-center gap-2'>
          <p className='m-0 text-[12px] text-slate-600 dark:text-slate-300'>
            Saved. The settings reach the stack on its next deploy
            {onApplyNow ? ', or now with Apply now.' : '.'}
          </p>
          {onApplyNow && (
            <button type='button' className={ghostButton} onClick={onApplyNow}>
              <Play className='h-3.5 w-3.5' aria-hidden /> Apply now
            </button>
          )}
        </div>
      )}
      <div className='flex items-center gap-2'>
        <Button
          size='sm'
          className='h-8 bg-nvr-cyan text-white hover:bg-nvr-cyan/90'
          disabled={!dirty || save.isPending}
          onClick={() => save.mutate()}
        >
          {save.isPending ? 'Saving…' : 'Save settings'}
        </Button>
        {dirty && (
          <Button
            size='sm'
            variant='ghost'
            className='h-8'
            onClick={() => {
              setFieldError(null)
              setNotice(null)
              setListNotice(null)
              if (q.data) seed(q.data)
            }}
          >
            Discard changes
          </Button>
        )}
      </div>
    </div>
  )
}
