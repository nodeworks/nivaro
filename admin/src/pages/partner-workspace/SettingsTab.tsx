import { ConfirmButton, useUnsavedWork } from '@nivaro/shared'
import { useQueryClient } from '@tanstack/react-query'
import { Trash2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { SimpleSelect } from '@/components/ui/simple-select'
import {
  type PartnerWorkspace,
  partnerApi,
  type SecondFactorRule,
  toastPartnerError,
  usePartnerMutation,
  usePartnerOrgs,
  usePartnerViews,
  useRoles,
  useUserCollections
} from './api'
import { Advanced, FieldLabel, Picker, PRIMARY, Section } from './ui'

export type PartnerWorkspaceDraft = {
  name: string
  org_collection: string
  frontend_origin: string
  second_factor: SecondFactorRule
  partner_role: string
}

const on = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true'

export const draftOf = (w?: PartnerWorkspace): PartnerWorkspaceDraft => ({
  name: w?.name ?? '',
  org_collection: w?.org_collection ?? '',
  frontend_origin: w?.frontend_origin ?? '',
  second_factor: w?.second_factor ?? 'app_or_email',
  partner_role: w?.partner_role ?? ''
})

/** The fields a partner workspace is created and edited with. */
export function PartnerWorkspaceFields({
  draft,
  onChange,
  lockCollection
}: {
  draft: PartnerWorkspaceDraft
  onChange: (next: PartnerWorkspaceDraft) => void
  lockCollection?: boolean
}) {
  const collections = useUserCollections()
  const roles = useRoles()
  // A partner role has no app access and no admin access; others are refused by the server.
  const roleOptions = (roles.data ?? [])
    .filter((r) => !on(r.admin_access) && !on(r.app_access))
    .map((r) => ({ value: String(r.id).toLowerCase(), label: r.name }))
  const set = (patch: Partial<PartnerWorkspaceDraft>) => onChange({ ...draft, ...patch })
  return (
    <div className='grid gap-4 md:grid-cols-2'>
      <div>
        <FieldLabel>Name</FieldLabel>
        <Input
          value={draft.name}
          onChange={(e) => set({ name: e.target.value })}
          placeholder='Vendor portal'
          className='h-9 text-[12px]'
          aria-label='Name'
        />
      </div>
      <div>
        <FieldLabel
          hint={
            lockCollection
              ? 'Fixed once companies or visible collections exist.'
              : 'Each company is one record of this collection.'
          }
        >
          Companies come from
        </FieldLabel>
        <Picker
          ariaLabel='Companies come from'
          value={draft.org_collection}
          onChange={(v) => set({ org_collection: v })}
          options={(collections.data ?? []).map((c) => ({
            value: c.collection,
            label: c.collection
          }))}
          placeholder={collections.isLoading ? 'Loading…' : 'Pick a collection'}
          disabled={lockCollection}
        />
      </div>
      <div>
        <FieldLabel hint='After the password, every partner proves it is them a second way.'>
          Second sign-in check
        </FieldLabel>
        <SimpleSelect
          ariaLabel='Second sign-in check'
          value={draft.second_factor}
          onChange={(v) => set({ second_factor: v as SecondFactorRule })}
          options={[
            { value: 'app_or_email', label: 'Authenticator app or emailed code' },
            { value: 'app_only', label: 'Authenticator app only' }
          ]}
          className='h-9 text-[12px]'
        />
      </div>
      <div>
        <FieldLabel hint='What partners may read and do, within the visible fields. Only roles without app or admin access.'>
          Partner role
        </FieldLabel>
        <Picker
          ariaLabel='Partner role'
          value={draft.partner_role}
          onChange={(v) => set({ partner_role: v })}
          options={roleOptions}
          placeholder='No role: partners read nothing'
          noneLabel='No role'
        />
      </div>
      <div className='md:col-span-2'>
        <Advanced bare summary={`Portal app address: ${draft.frontend_origin.trim() || 'not set'}`}>
          <div className='md:max-w-[calc(50%-8px)]'>
            <FieldLabel hint='The address of the portal website, like https://portal.example.com. Leave blank unless whoever set up the portal gave you one. Emails use it for links.'>
              Portal app address
            </FieldLabel>
            <Input
              value={draft.frontend_origin}
              onChange={(e) => set({ frontend_origin: e.target.value })}
              placeholder='https://portal.example.com'
              className='h-9 font-mono text-[12px]'
              aria-label='Portal app address'
            />
          </div>
        </Advanced>
      </div>
    </div>
  )
}

export const bodyOf = (d: PartnerWorkspaceDraft) => ({
  name: d.name.trim(),
  org_collection: d.org_collection,
  frontend_origin: d.frontend_origin.trim() || null,
  second_factor: d.second_factor,
  partner_role: d.partner_role || null
})

export function SettingsTab({ workspace }: { workspace: PartnerWorkspace }) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  // Keyed on the saved values: a refetch with the same values never wipes an edit in progress,
  // and a save (here or elsewhere) starts the form from what is stored.
  const savedKey = JSON.stringify(draftOf(workspace))
  const initial = useMemo(() => JSON.parse(savedKey) as PartnerWorkspaceDraft, [savedKey])
  const [draft, setDraft] = useState(initial)
  useEffect(() => setDraft(initial), [initial])
  const dirty = JSON.stringify(draft) !== savedKey
  useUnsavedWork(dirty, 'Partner workspace settings')
  // The server refuses a new company collection while companies or views use it.
  const orgs = usePartnerOrgs(workspace.id)
  const views = usePartnerViews(workspace.id)
  const lockCollection = !!orgs.data?.length || !!views.data?.length
  const refreshList = () => qc.invalidateQueries({ queryKey: ['workspaces'] })
  const save = usePartnerMutation(() => partnerApi.updateWorkspace(workspace.id, bodyOf(draft)))
  const remove = usePartnerMutation(() => partnerApi.deleteWorkspace(workspace.id))

  return (
    <>
      <Section title='Workspace settings'>
        <form
          className='space-y-4 p-4'
          onSubmit={(e) => {
            e.preventDefault()
            save.mutate(undefined, {
              onSuccess: (w) => {
                setDraft(draftOf(w))
                void refreshList()
                toast.success('Settings saved')
              },
              onError: (err) => toastPartnerError(err, 'Could not save the settings')
            })
          }}
        >
          <PartnerWorkspaceFields
            draft={draft}
            onChange={setDraft}
            lockCollection={lockCollection}
          />
          <div className='flex justify-end gap-2'>
            {dirty && (
              <Button type='button' variant='ghost' size='sm' onClick={() => setDraft(initial)}>
                Discard changes
              </Button>
            )}
            <Button
              type='submit'
              size='sm'
              className={PRIMARY}
              disabled={!dirty || !draft.name.trim() || save.isPending}
            >
              {save.isPending ? 'Saving…' : 'Save settings'}
            </Button>
          </div>
        </form>
      </Section>

      <Section
        title='Delete this partner workspace'
        description='Removes its hosts and collection views. Companies must be removed first; their history stays.'
        className='border-red-200 dark:border-red-900/50'
      >
        <div className='p-4'>
          <ConfirmButton
            title='Delete partner workspace'
            confirmLabel='Delete for good?'
            disabled={remove.isPending}
            onConfirm={() =>
              remove.mutate(undefined, {
                onSuccess: () => {
                  void refreshList()
                  toast.success(`${workspace.name} deleted`)
                  navigate('/workspaces', { replace: true })
                },
                onError: (err) => toastPartnerError(err, 'Could not delete the workspace')
              })
            }
            className='inline-flex h-9 items-center gap-1.5 rounded-md border border-red-200 px-3 text-[12px] font-medium text-red-600 hover:bg-red-50 dark:border-red-900/60 dark:text-red-400 dark:hover:bg-red-950/30'
            armedClassName='border-red-600 bg-red-600 text-white hover:bg-red-700 dark:bg-red-600 dark:text-white'
          >
            <Trash2 className='h-3.5 w-3.5' /> Delete workspace
          </ConfirmButton>
        </div>
      </Section>
    </>
  )
}
