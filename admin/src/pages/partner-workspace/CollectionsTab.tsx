import { ConfirmButton, ErrorNotice, useUnsavedWork } from '@nivaro/shared'
import { AlertTriangle, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { SimpleSelect } from '@/components/ui/simple-select'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import {
  computedRisk,
  MAY_OPTIONS,
  m2mFieldsTo,
  m2oFields,
  m2oTarget,
  type PartnerMay,
  type PartnerView,
  type PartnerViewInput,
  type PartnerWorkspace,
  partnerApi,
  toastPartnerError,
  useCollectionMeta,
  useCollectionTransitions,
  useLayouts,
  usePartnerMutation,
  usePartnerViews,
  useUserCollections,
  viewableFields
} from './api'
import {
  Empty,
  FieldLabel,
  MultiPicker,
  Picker,
  type PickOption,
  PRIMARY,
  Section,
  WarningNote
} from './ui'

type Reach = 'field' | 'child' | 'manual'

const BLANK: PartnerViewInput = {
  readable: [],
  writable: [],
  filterable: [],
  may_create: false,
  share_field: null,
  share_field_may: 'read',
  owner_field: null,
  parent_field: null,
  transitions: [],
  form_layout: null
}

const reachOf = (v: PartnerViewInput): Reach =>
  v.share_field ? 'field' : v.owner_field || v.parent_field ? 'child' : 'manual'

/**
 * "The partner role's policy cannot read "a"." once per field reads as a wall of lines: one line
 * per verb, naming the fields. Any other warning passes through as written.
 */
export function groupWarnings(list: string[]): string[] {
  const byVerb = new Map<string, string[]>()
  const out: string[] = []
  for (const w of list) {
    const m = w.match(/^The partner role's policy cannot (\w+) "(.+)"\.$/)
    if (!m) {
      out.push(w)
      continue
    }
    if (!byVerb.has(m[1])) {
      byVerb.set(m[1], [])
      out.push(`\u0000${m[1]}`)
    }
    byVerb.get(m[1])?.push(m[2])
  }
  return out.map((w) =>
    w.startsWith('\u0000')
      ? `The partner role's policy cannot ${w.slice(1)}: ${(byVerb.get(w.slice(1)) ?? []).join(', ')}.`
      : w
  )
}

const squash = (s: string) => s.toLowerCase().replace(/[\s_-]+/g, '')

const same = (a: PartnerViewInput, b: PartnerViewInput) => JSON.stringify(a) === JSON.stringify(b)

const inputOf = (v: PartnerView): PartnerViewInput => ({
  readable: v.readable,
  writable: v.writable,
  filterable: v.filterable,
  may_create: v.may_create,
  share_field: v.share_field,
  share_field_may: v.share_field_may,
  owner_field: v.owner_field,
  parent_field: v.parent_field,
  transitions: v.transitions,
  form_layout: v.form_layout
})

const REACH_OPTIONS: Array<{ value: Reach; label: string; hint: string }> = [
  {
    value: 'field',
    label: 'A field names the organisation',
    hint: 'Records reach every organisation their sharing field names, read live.'
  },
  {
    value: 'child',
    label: 'Rows owned by an organisation',
    hint: 'Child rows a partner adds under a record shared with them (quotes, replies).'
  },
  {
    value: 'manual',
    label: 'Only shared by hand or by a flow',
    hint: 'No field gives access; records reach an organisation only through a share.'
  }
]

function ViewEditor({
  workspace,
  collection,
  view,
  views,
  onSaved,
  onRemoved
}: {
  workspace: PartnerWorkspace
  collection: string
  view: PartnerView | null
  views: PartnerView[]
  onSaved: () => void
  onRemoved: () => void
}) {
  const meta = useCollectionMeta(collection)
  const layouts = useLayouts(collection)
  const transitions = useCollectionTransitions(collection)
  // Keyed on the saved values, not the object: a refetch (focus, another save) must not wipe edits.
  const initialKey = JSON.stringify(view ? inputOf(view) : BLANK)
  const initial = useMemo(() => JSON.parse(initialKey) as PartnerViewInput, [initialKey])
  const [draft, setDraft] = useState<PartnerViewInput>(initial)
  const [reach, setReach] = useState<Reach>(reachOf(initial))
  const [saveWarnings, setSaveWarnings] = useState<string[] | null>(null)
  useEffect(() => {
    setDraft(initial)
    setReach(reachOf(initial))
    setSaveWarnings(null)
  }, [initial])
  const dirty = !view || !same(draft, initial)
  useUnsavedWork(!!view && dirty, `Partner view for ${collection}`)

  const fields = useMemo(() => viewableFields(meta.data), [meta.data])
  const fieldBy = useMemo(() => new Map(fields.map((f) => [f.field.toLowerCase(), f])), [fields])
  const org = workspace.org_collection
  const orgLinks = useMemo(
    () => [...m2oFields(meta.data, org), ...m2mFieldsTo(meta.data, org)],
    [meta.data, org]
  )
  const sharedCollections = useMemo(
    () =>
      new Set(
        views
          .filter((v) => !v.owner_field && !v.parent_field)
          .map((v) => v.collection.toLowerCase())
      ),
    [views]
  )
  const parentLinks = useMemo(
    () =>
      m2oFields(meta.data).filter((f) =>
        sharedCollections.has(String(m2oTarget(meta.data, f) ?? '').toLowerCase())
      ),
    [meta.data, sharedCollections]
  )
  const locked = [draft.share_field, draft.owner_field, draft.parent_field]
    .filter((f): f is string => !!f)
    .map((f) => f.toLowerCase())

  const fieldOption = (name: string): PickOption => {
    const f = fieldBy.get(name.toLowerCase())
    return {
      value: f?.field ?? name,
      label: f?.field ?? name,
      // The label only when it says more than the name ("Title" for title says nothing).
      hint: f?.label && squash(f.label) !== squash(f.field) ? f.label : undefined,
      warning: computedRisk(f)
    }
  }
  const readableOptions = fields.map((f) => fieldOption(f.field))
  const fromReadable = draft.readable.map(fieldOption)
  const writableOptions = fromReadable
    .filter((o) => !locked.includes(o.value.toLowerCase()))
    .map((o) => ({ ...o, warning: null }))
  const risky = draft.readable.filter((f) => computedRisk(fieldBy.get(f.toLowerCase())))

  const set = (patch: Partial<PartnerViewInput>) => setDraft((d) => ({ ...d, ...patch }))
  const setReadable = (readable: string[]) => {
    const keep = (list: string[]) =>
      list.filter((f) => readable.some((r) => r.toLowerCase() === f.toLowerCase()))
    set({ readable, writable: keep(draft.writable), filterable: keep(draft.filterable) })
  }
  const changeReach = (r: Reach) => {
    setReach(r)
    if (r !== 'field') set({ share_field: null })
    if (r !== 'child') set({ owner_field: null, parent_field: null })
  }

  const save = usePartnerMutation(() => partnerApi.saveView(workspace.id, collection, draft))
  const remove = usePartnerMutation(() => partnerApi.deleteView(workspace.id, collection))
  const onSave = () =>
    save.mutate(undefined, {
      onSuccess: (res) => {
        setSaveWarnings(res.warnings ?? [])
        toast.success(`Partner view for ${collection} saved`)
        onSaved()
      },
      onError: (err) => toastPartnerError(err, 'Could not save the partner view')
    })

  const warnings = groupWarnings(saveWarnings ?? view?.warnings ?? [])
  if (meta.isError)
    return (
      <ErrorNotice error={meta.error} what='the collection fields' onRetry={() => meta.refetch()} />
    )
  if (meta.isLoading) return <Skeleton className='h-80 w-full' />

  return (
    <div className='space-y-5'>
      {warnings.length > 0 && (
        <WarningNote>
          {warnings.map((w) => (
            <p key={w}>{w}</p>
          ))}
        </WarningNote>
      )}

      <Section
        title='What partners see'
        description='Only these fields ever leave the server for a partner. Nothing else is readable, filterable or sortable.'
      >
        <div className='space-y-4 p-4'>
          <div>
            <FieldLabel hint='Real columns of the collection. Lists of related rows cannot be shared.'>
              Readable fields
            </FieldLabel>
            <MultiPicker
              ariaLabel='Readable fields'
              value={draft.readable}
              onChange={setReadable}
              options={readableOptions}
              placeholder='Pick the fields partners may read'
            />
            {risky.length > 0 && (
              <WarningNote className='mt-2'>
                {risky.map((f) => (
                  <p key={f}>
                    <span className='font-mono'>{f}</span> —{' '}
                    {computedRisk(fieldBy.get(f.toLowerCase()))}
                  </p>
                ))}
              </WarningNote>
            )}
          </div>
          <div>
            <FieldLabel hint='Filter and sort are refused on any other field.'>
              Filterable and sortable
            </FieldLabel>
            <MultiPicker
              ariaLabel='Filterable and sortable fields'
              value={draft.filterable}
              onChange={(filterable) => set({ filterable })}
              options={fromReadable}
              placeholder={
                draft.readable.length
                  ? 'Pick from the readable fields'
                  : 'Pick readable fields first'
              }
              emptyText='Only readable fields can be filterable'
              disabled={!draft.readable.length}
            />
          </div>
        </div>
      </Section>

      <Section
        title='How records reach an organisation'
        description='The wall checks this live on every request; removing an organisation from the field takes the record away at once.'
      >
        <div className='space-y-4 p-4'>
          <fieldset
            aria-label='How records reach an organisation'
            className='m-0 grid min-w-0 gap-2 border-0 p-0 lg:grid-cols-3'
          >
            {REACH_OPTIONS.map((o) => (
              <button
                key={o.value}
                type='button'
                aria-pressed={reach === o.value}
                onClick={() => changeReach(o.value)}
                className={cn(
                  'rounded-md border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan',
                  reach === o.value
                    ? 'border-nvr-cyan bg-nvr-cyan/5 dark:bg-nvr-cyan/10'
                    : 'border-slate-200 hover:border-slate-300 hover:bg-slate-50 dark:border-border dark:hover:bg-muted/50'
                )}
              >
                <span className='block text-[12px] font-medium text-slate-900 dark:text-foreground'>
                  {o.label}
                </span>
                <span className='mt-0.5 block text-[11px] text-slate-500 dark:text-muted-foreground'>
                  {o.hint}
                </span>
              </button>
            ))}
          </fieldset>

          {reach === 'field' && (
            <div className='grid gap-4 sm:grid-cols-2'>
              <div>
                <FieldLabel
                  hint={
                    <>
                      A link (one or many) to <span className='font-mono'>{org}</span>.
                    </>
                  }
                >
                  Sharing field
                </FieldLabel>
                <Picker
                  ariaLabel='Sharing field'
                  value={draft.share_field ?? ''}
                  onChange={(v) => set({ share_field: v || null })}
                  options={orgLinks.map((f) => ({ value: f, label: f }))}
                  placeholder={orgLinks.length ? 'Pick the field' : `No field links to ${org}`}
                  disabled={!orgLinks.length}
                />
              </div>
              <div>
                <FieldLabel hint='What an organisation named in the field may do.'>
                  Share level
                </FieldLabel>
                <SimpleSelect
                  ariaLabel='Share level'
                  value={draft.share_field_may}
                  onChange={(v) => set({ share_field_may: v as PartnerMay })}
                  options={MAY_OPTIONS}
                  className='h-9 text-[12px]'
                />
              </div>
            </div>
          )}

          {reach === 'child' && (
            <div className='grid gap-4 sm:grid-cols-2'>
              <div>
                <FieldLabel hint={<>Set by the server to the partner's organisation on create.</>}>
                  Owner field
                </FieldLabel>
                <Picker
                  ariaLabel='Owner field'
                  value={draft.owner_field ?? ''}
                  onChange={(v) => set({ owner_field: v || null })}
                  options={m2oFields(meta.data, org).map((f) => ({ value: f, label: f }))}
                  placeholder={`A link to ${org}`}
                />
              </div>
              <div>
                <FieldLabel hint='The shared record a child row hangs under.'>
                  Parent field
                </FieldLabel>
                <Picker
                  ariaLabel='Parent field'
                  value={draft.parent_field ?? ''}
                  onChange={(v) => set({ parent_field: v || null })}
                  options={parentLinks.map((f) => ({
                    value: f,
                    label: f,
                    hint: m2oTarget(meta.data, f) ?? undefined
                  }))}
                  placeholder={
                    parentLinks.length
                      ? 'A link to a shared collection'
                      : 'No link to a shared collection'
                  }
                  disabled={!parentLinks.length}
                />
              </div>
            </div>
          )}

          {reach === 'manual' && (
            <p className='text-[12px] text-slate-500 dark:text-muted-foreground'>
              Records of this collection reach an organisation only from the Shares tab or a flow's
              Partner share step.
            </p>
          )}
        </div>
      </Section>

      <Section
        title='What partners may do'
        description='Edits need a share at "Read, reply and edit" (or the organisation owning the row). The sharing, owner and parent fields are never writable.'
      >
        <div className='space-y-4 p-4'>
          <div>
            <FieldLabel>Writable fields</FieldLabel>
            <MultiPicker
              ariaLabel='Writable fields'
              value={draft.writable}
              onChange={(writable) => set({ writable })}
              options={writableOptions}
              placeholder={
                draft.readable.length
                  ? 'Pick from the readable fields'
                  : 'Pick readable fields first'
              }
              emptyText='Only readable fields can be writable'
              disabled={!draft.readable.length}
            />
          </div>
          <div className='flex items-start justify-between gap-4'>
            <span>
              <span
                id='partner-may-create'
                className='block text-[12px] font-medium text-slate-700 dark:text-foreground'
              >
                Partners may create records
              </span>
              <span className='block text-[11px] text-slate-500 dark:text-muted-foreground'>
                Uses the writable fields. For child rows the parent must be shared at reply or
                higher.
              </span>
            </span>
            <Switch
              aria-labelledby='partner-may-create'
              checked={draft.may_create}
              onCheckedChange={(v) => set({ may_create: v })}
            />
          </div>
          <div className='grid gap-4 sm:grid-cols-2'>
            <div>
              <FieldLabel hint='Moves on this collection’s pipeline a partner may run.'>
                Partner moves
              </FieldLabel>
              <MultiPicker
                ariaLabel='Partner moves'
                value={draft.transitions}
                onChange={(t) => set({ transitions: t })}
                options={transitions.data ?? []}
                placeholder={transitions.isLoading ? 'Loading moves…' : 'None'}
                emptyText='No pipeline is bound to this collection'
              />
            </div>
            <div>
              <FieldLabel hint='Fields outside the view are removed from it for partners.'>
                Partner form
              </FieldLabel>
              <Picker
                ariaLabel='Partner form'
                value={draft.form_layout ?? ''}
                onChange={(v) => set({ form_layout: v || null })}
                options={(layouts.data ?? []).map((l) => ({ value: String(l.id), label: l.name }))}
                placeholder='The default form'
                noneLabel='The default form'
              />
            </div>
          </div>
        </div>
      </Section>

      <div className='flex flex-wrap items-center justify-between gap-3'>
        {view ? (
          <ConfirmButton
            title={`Stop sharing ${collection} with partners`}
            confirmLabel='Remove the view?'
            disabled={remove.isPending}
            onConfirm={() =>
              remove.mutate(undefined, {
                onSuccess: () => {
                  toast.success(`${collection} is no longer shown to partners`)
                  onRemoved()
                },
                onError: (err) => toastPartnerError(err, 'Could not remove the partner view')
              })
            }
            className='inline-flex h-9 items-center gap-1.5 rounded-md border border-red-200 px-3 text-[12px] font-medium text-red-600 hover:bg-red-50 dark:border-red-900/60 dark:text-red-400 dark:hover:bg-red-950/30'
            armedClassName='border-red-600 bg-red-600 text-white hover:bg-red-700 dark:bg-red-600 dark:text-white'
          >
            <Trash2 className='h-3.5 w-3.5' /> Remove view
          </ConfirmButton>
        ) : (
          <span />
        )}
        <div className='flex items-center gap-2'>
          {view && dirty && (
            <Button
              type='button'
              variant='ghost'
              size='sm'
              onClick={() => {
                setDraft(initial)
                setReach(reachOf(initial))
              }}
            >
              Discard changes
            </Button>
          )}
          <Button
            type='button'
            size='sm'
            className={PRIMARY}
            disabled={!dirty || save.isPending || !draft.readable.length}
            onClick={onSave}
          >
            {save.isPending ? 'Saving…' : view ? 'Save view' : 'Create view'}
          </Button>
        </div>
      </div>
    </div>
  )
}

export function CollectionsTab({ workspace }: { workspace: PartnerWorkspace }) {
  const views = usePartnerViews(workspace.id)
  const collections = useUserCollections()
  const [selected, setSelected] = useState<string | null>(null)
  const [adding, setAdding] = useState<string | null>(null)
  const list = views.data ?? []
  const current = adding ?? selected ?? (list.length ? list[0].collection : null)
  const view = list.find((v) => v.collection.toLowerCase() === current?.toLowerCase()) ?? null
  const unused = (collections.data ?? []).filter(
    (c) => !list.some((v) => v.collection.toLowerCase() === c.collection.toLowerCase())
  )

  if (views.isError)
    return (
      <ErrorNotice
        error={views.error}
        what='the collection views'
        onRetry={() => views.refetch()}
      />
    )

  return (
    <div className='grid gap-5 lg:grid-cols-[260px_minmax(0,1fr)]'>
      <div className='space-y-3'>
        <Section title='Collections partners use'>
          {views.isLoading ? (
            <div className='space-y-2 p-3'>
              <Skeleton className='h-9 w-full' />
              <Skeleton className='h-9 w-full' />
            </div>
          ) : list.length === 0 && !adding ? (
            <Empty title='None yet' />
          ) : (
            <ul className='p-1.5'>
              {list.map((v) => {
                const on = v.collection.toLowerCase() === current?.toLowerCase() && !adding
                return (
                  <li key={v.collection}>
                    <button
                      type='button'
                      onClick={() => {
                        setAdding(null)
                        setSelected(v.collection)
                      }}
                      aria-current={on ? 'true' : undefined}
                      className={cn(
                        'flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan',
                        on ? 'bg-accent' : 'hover:bg-muted'
                      )}
                    >
                      <span className='min-w-0 flex-1'>
                        <span className='block truncate font-mono text-[12px] text-slate-900 dark:text-foreground'>
                          {v.collection}
                        </span>
                        <span className='block truncate text-[11px] text-slate-600 dark:text-muted-foreground'>
                          {v.share_field
                            ? `Shared by ${v.share_field}`
                            : v.owner_field
                              ? `Owned rows under ${v.parent_field}`
                              : 'Shared by hand'}
                          {` · ${v.readable.length} field${v.readable.length === 1 ? '' : 's'}`}
                        </span>
                      </span>
                      {!!v.warnings?.length && (
                        <AlertTriangle
                          className='h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400'
                          aria-label='Has warnings'
                        />
                      )}
                    </button>
                  </li>
                )
              })}
              {adding && (
                <li className='rounded-md bg-accent px-2.5 py-2 font-mono text-[12px] text-slate-900 dark:text-foreground'>
                  {adding}{' '}
                  <span className='font-sans text-[11px] text-muted-foreground'>(new)</span>
                </li>
              )}
            </ul>
          )}
        </Section>
        <div>
          <FieldLabel>Add a collection</FieldLabel>
          <Picker
            ariaLabel='Add a collection'
            value=''
            onChange={(c) => c && setAdding(c)}
            options={unused.map((c) => ({ value: c.collection, label: c.collection }))}
            placeholder={collections.isLoading ? 'Loading…' : 'Pick a collection'}
          />
        </div>
      </div>

      <div className='min-w-0'>
        {current ? (
          <>
            <h2 className='mb-3 flex items-center gap-2 text-[15px] font-semibold text-slate-900 dark:text-foreground'>
              <span className='font-mono'>{current}</span>
              {!view && (
                <span className='rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-muted dark:text-muted-foreground'>
                  Not saved yet
                </span>
              )}
            </h2>
            <ViewEditor
              key={current}
              workspace={workspace}
              collection={current}
              view={view}
              views={list}
              onSaved={() => {
                if (adding) {
                  setSelected(adding)
                  setAdding(null)
                }
              }}
              onRemoved={() => {
                setSelected(null)
                setAdding(null)
              }}
            />
          </>
        ) : (
          !views.isLoading && (
            <Section title='Start with a collection'>
              <Empty title='Partners see nothing yet'>
                Add a collection on the left, then choose which of its fields partners read and how
                its records reach an organisation.
              </Empty>
            </Section>
          )
        )}
      </div>
    </div>
  )
}
