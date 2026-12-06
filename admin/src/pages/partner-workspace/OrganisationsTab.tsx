import { ConfirmButton, ErrorNotice } from '@nivaro/shared'
import { Plus, ShieldCheck, UserPlus } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/utils'
import {
  type PartnerMember,
  type PartnerOrg,
  type PartnerWorkspace,
  partnerApi,
  rowLabel,
  toastPartnerError,
  useCollectionMeta,
  useOrgItems,
  usePartnerHosts,
  usePartnerInvites,
  usePartnerMembers,
  usePartnerMutation,
  usePartnerOrgs,
  when
} from './api'
import {
  Empty,
  FieldLabel,
  Picker,
  PRIMARY,
  Section,
  StatusPill,
  TableShell,
  TD,
  TH,
  WarningNote,
  WIDE
} from './ui'

const splitDomains = (s: string) =>
  s
    .split(/[\s,;]+/)
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean)

const QUIET_BTN =
  'inline-flex h-8 items-center gap-1 rounded-md border border-slate-200 px-2.5 text-[12px] font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 dark:border-border dark:text-foreground dark:hover:bg-muted'
const ARMED =
  'border-red-600 bg-red-600 text-white hover:bg-red-700 dark:bg-red-600 dark:text-white'

function NewOrgForm({
  workspace,
  onCreated
}: {
  workspace: PartnerWorkspace
  onCreated: (id: string) => void
}) {
  const meta = useCollectionMeta(workspace.org_collection)
  const [search, setSearch] = useState('')
  const items = useOrgItems(workspace.org_collection, search)
  const orgs = usePartnerOrgs(workspace.id)
  const [linked, setLinked] = useState('')
  const [name, setName] = useState('')
  const [domains, setDomains] = useState('')
  const taken = new Set((orgs.data ?? []).map((o) => String(o.linked_item)))
  const options = (items.data ?? []).map((r) => ({
    value: String(r.id),
    label: rowLabel(r, meta.data?.display_template),
    hint: taken.has(String(r.id)) ? 'already linked' : `#${String(r.id)}`
  }))
  const create = usePartnerMutation(() =>
    partnerApi.createOrg(workspace.id, {
      linked_item: linked,
      name: name.trim(),
      email_domains: splitDomains(domains)
    })
  )
  return (
    <Section
      title='New company'
      description={
        <>
          Each company is one record of{' '}
          <span className='font-mono'>{workspace.org_collection}</span>.
        </>
      }
    >
      <form
        className='grid gap-3 p-4 md:grid-cols-[1fr_1fr_1fr_auto] md:items-end'
        onSubmit={(e) => {
          e.preventDefault()
          create.mutate(undefined, {
            onSuccess: (o) => {
              toast.success(`${o.name} created`)
              setLinked('')
              setName('')
              setDomains('')
              onCreated(o.id)
            },
            onError: (err) => toastPartnerError(err, 'Could not create the company')
          })
        }}
      >
        <div>
          <FieldLabel>Record it stands for</FieldLabel>
          <Picker
            ariaLabel='Record it stands for'
            value={linked}
            onChange={(v) => {
              setLinked(v)
              const o = options.find((x) => x.value === v)
              if (o && !name.trim()) setName(o.label)
            }}
            options={options}
            onSearch={setSearch}
            placeholder={items.isLoading ? 'Loading…' : `Pick a ${workspace.org_collection} record`}
          />
        </div>
        <div>
          <FieldLabel>Name partners see</FieldLabel>
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            className='h-9 text-[12px]'
            placeholder='Company name'
            aria-label='Company name'
          />
        </div>
        <div>
          <FieldLabel>Email domains</FieldLabel>
          <Input
            value={domains}
            onChange={(e) => setDomains(e.target.value)}
            className='h-9 font-mono text-[12px]'
            placeholder='example.com, example.org'
            aria-label='Email domains'
          />
        </div>
        <Button
          type='submit'
          size='sm'
          className={PRIMARY}
          disabled={!linked || !name.trim() || create.isPending}
        >
          <Plus className='h-3.5 w-3.5' />
          {create.isPending ? 'Creating…' : 'Create'}
        </Button>
      </form>
    </Section>
  )
}

function MemberRow({ m }: { m: PartnerMember }) {
  const update = usePartnerMutation(
    (body: { status?: 'active' | 'disabled'; is_org_admin?: boolean }) =>
      partnerApi.updateMember(m.userId, body)
  )
  const reset = usePartnerMutation(() => partnerApi.resetFactor(m.userId))
  const disabled = m.status === 'disabled'
  return (
    <tr>
      <td className={TD}>
        <div className='font-medium text-slate-900 dark:text-foreground'>{m.name || m.email}</div>
        {m.name && (
          <div className='text-[11px] text-slate-500 dark:text-muted-foreground'>{m.email}</div>
        )}
      </td>
      <td className={`${TD} ${WIDE}`}>
        <StatusPill status={m.status} />
      </td>
      <td className={TD}>
        <Switch
          checked={m.isOrgAdmin}
          disabled={update.isPending || disabled}
          aria-label={`${m.name || m.email} can invite coworkers`}
          onCheckedChange={(v) =>
            update.mutate(
              { is_org_admin: v },
              {
                onError: (err) =>
                  toastPartnerError(err, 'Could not change who can invite coworkers')
              }
            )
          }
        />
      </td>
      <td className={`${TD} text-right`}>
        <div className='flex items-center justify-end gap-1.5'>
          <ConfirmButton
            title='Reset sign-in code'
            confirmLabel='Reset code?'
            disabled={reset.isPending}
            onConfirm={() =>
              reset.mutate(undefined, {
                onSuccess: () =>
                  toast.success(`${m.email} sets up their sign-in code again at next sign-in`),
                onError: (err) => toastPartnerError(err, 'Could not reset the sign-in code')
              })
            }
            className={QUIET_BTN}
            armedClassName={ARMED}
          >
            <ShieldCheck className='h-3.5 w-3.5' />
            <span className='hidden sm:inline'>Reset sign-in code</span>
          </ConfirmButton>
          {disabled ? (
            <button
              type='button'
              className={QUIET_BTN}
              disabled={update.isPending}
              onClick={() =>
                update.mutate(
                  { status: 'active' },
                  { onError: (err) => toastPartnerError(err, 'Could not turn this person back on') }
                )
              }
            >
              Turn on
            </button>
          ) : (
            <ConfirmButton
              title={`Turn off ${m.email}`}
              confirmLabel='Turn off?'
              disabled={update.isPending}
              onConfirm={() =>
                update.mutate(
                  { status: 'disabled' },
                  {
                    onSuccess: () => toast.success(`${m.email} is signed out and turned off`),
                    onError: (err) => toastPartnerError(err, 'Could not turn this person off')
                  }
                )
              }
              className={QUIET_BTN}
              armedClassName={ARMED}
            >
              Turn off
            </ConfirmButton>
          )}
        </div>
      </td>
    </tr>
  )
}

const INVITE_STATE: Record<string, string> = {
  waiting: 'Needs approval',
  open: 'Sent',
  used: 'Accepted',
  revoked: 'Cancelled',
  expired: 'Expired'
}

function OrgDetail({ org }: { org: PartnerOrg }) {
  const members = usePartnerMembers(org.id)
  const invites = usePartnerInvites(org.id)
  const hosts = usePartnerHosts(org.workspace_id)
  const noHost = !!hosts.data && !hosts.data.some((h) => h.status === 'active')
  const [name, setName] = useState(org.name)
  const domainText = org.email_domains.join(', ')
  const [domains, setDomains] = useState(domainText)
  const [email, setEmail] = useState('')
  useEffect(() => {
    setName(org.name)
    setDomains(domainText)
  }, [org.name, domainText])
  const update = usePartnerMutation(
    (body: Partial<Pick<PartnerOrg, 'name' | 'email_domains' | 'status'>>) =>
      partnerApi.updateOrg(org.id, body)
  )
  const invite = usePartnerMutation(() => partnerApi.invite(org.id, email.trim()))
  const approve = usePartnerMutation((id: number) => partnerApi.approveInvite(id))
  const revoke = usePartnerMutation((id: number) => partnerApi.revokeInvite(id))
  const detailsDirty =
    name.trim() !== org.name || splitDomains(domains).join(',') !== org.email_domains.join(',')
  const isDisabled = org.status === 'disabled'

  return (
    <div className='space-y-5'>
      <Section
        title={
          <span className='flex items-center gap-2'>
            {org.name} <StatusPill status={org.status} />
          </span>
        }
        description={`Record #${org.linked_item}`}
        actions={
          isDisabled ? (
            <button
              type='button'
              className={QUIET_BTN}
              disabled={update.isPending}
              onClick={() =>
                update.mutate(
                  { status: 'active' },
                  {
                    onSuccess: () => toast.success(`${org.name} turned back on`),
                    onError: (err) => toastPartnerError(err, 'Could not turn the company back on')
                  }
                )
              }
            >
              Turn on
            </button>
          ) : (
            <ConfirmButton
              title={`Turn off ${org.name}`}
              confirmLabel='Turn off everyone?'
              disabled={update.isPending}
              onConfirm={() =>
                update.mutate(
                  { status: 'disabled' },
                  {
                    onSuccess: () =>
                      toast.success(
                        `${org.name} turned off: everyone signed out, invites cancelled`
                      ),
                    onError: (err) => toastPartnerError(err, 'Could not turn the company off')
                  }
                )
              }
              className={cn(QUIET_BTN, 'text-red-600 dark:text-red-400')}
              armedClassName={ARMED}
            >
              Turn off company
            </ConfirmButton>
          )
        }
      >
        <form
          className='grid gap-3 p-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end'
          onSubmit={(e) => {
            e.preventDefault()
            update.mutate(
              { name: name.trim(), email_domains: splitDomains(domains) },
              {
                onSuccess: () => toast.success('Company saved'),
                onError: (err) => toastPartnerError(err, 'Could not save the company')
              }
            )
          }}
        >
          <div>
            <FieldLabel>Name</FieldLabel>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              className='h-9 text-[12px]'
              aria-label='Name'
            />
          </div>
          <div>
            <FieldLabel hint='Coworkers on these domains join without staff approval.'>
              Email domains
            </FieldLabel>
            <Input
              value={domains}
              onChange={(e) => setDomains(e.target.value)}
              className='h-9 font-mono text-[12px]'
              aria-label='Email domains'
            />
          </div>
          <Button
            type='submit'
            size='sm'
            className={PRIMARY}
            disabled={!detailsDirty || !name.trim() || update.isPending}
          >
            Save
          </Button>
        </form>
      </Section>

      <Section title='People' description='Turning someone off signs them out everywhere at once.'>
        {members.isError ? (
          <div className='p-4'>
            <ErrorNotice
              error={members.error}
              what='the members'
              onRetry={() => members.refetch()}
            />
          </div>
        ) : members.isLoading ? (
          <div className='p-4'>
            <Skeleton className='h-10 w-full' />
          </div>
        ) : !members.data?.length ? (
          <Empty title='No one yet'>Invite the company's first person below.</Empty>
        ) : (
          <TableShell>
            <thead>
              <tr>
                <th className={TH}>Person</th>
                <th className={`${TH} ${WIDE}`}>Status</th>
                <th className={TH}>Can invite coworkers</th>
                <th className={TH}>
                  <span className='sr-only'>Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {members.data.map((m) => (
                <MemberRow key={m.userId} m={m} />
              ))}
            </tbody>
          </TableShell>
        )}
      </Section>

      <Section
        title='Invites'
        description='Invites last 7 days and work once. When a company’s own person invites someone outside the company’s email domains, it waits here for your approval.'
      >
        {noHost && (
          <WarningNote className='mx-4 mt-4'>
            <p>
              Invites link to the portal’s web address, and it is not live yet.{' '}
              <Link
                to={`/workspaces/${org.workspace_id}/partner/hosts`}
                className='font-medium underline underline-offset-2'
              >
                Set up the web address
              </Link>{' '}
              first.
            </p>
          </WarningNote>
        )}
        <form
          className='flex flex-col gap-2 border-b border-slate-100 p-4 sm:flex-row dark:border-border'
          onSubmit={(e) => {
            e.preventDefault()
            invite.mutate(undefined, {
              onSuccess: (r) => {
                toast.success(
                  r.needs_staff_approval
                    ? `Invite for ${email.trim()} waits for approval`
                    : `Invite sent to ${email.trim()}`
                )
                setEmail('')
              },
              onError: (err) => toastPartnerError(err, 'Could not send the invite')
            })
          }}
        >
          <Input
            type='email'
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder='name@example.com'
            className='h-9 text-[12px] sm:max-w-sm'
            aria-label='Email to invite'
            disabled={isDisabled || noHost}
          />
          <Button
            type='submit'
            size='sm'
            className={PRIMARY}
            disabled={!email.trim() || invite.isPending || isDisabled || noHost}
          >
            <UserPlus className='h-3.5 w-3.5' />
            {invite.isPending ? 'Sending…' : 'Invite'}
          </Button>
        </form>
        {invites.isError ? (
          <div className='p-4'>
            <ErrorNotice
              error={invites.error}
              what='the invites'
              onRetry={() => invites.refetch()}
            />
          </div>
        ) : invites.isLoading ? (
          <div className='p-4'>
            <Skeleton className='h-10 w-full' />
          </div>
        ) : !invites.data?.length ? (
          <Empty title='No invites' />
        ) : (
          <TableShell>
            <thead>
              <tr>
                <th className={TH}>Email</th>
                <th className={TH}>State</th>
                <th className={`${TH} ${WIDE}`}>Expires</th>
                <th className={TH}>
                  <span className='sr-only'>Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {invites.data.map((i) => (
                <tr key={i.id}>
                  <td className={TD}>{i.email}</td>
                  <td className={TD}>
                    <StatusPill status={i.state} label={INVITE_STATE[i.state] ?? i.state} />
                  </td>
                  <td
                    className={`${TD} ${WIDE} whitespace-nowrap text-slate-500 dark:text-muted-foreground`}
                  >
                    {when(i.expires_at)}
                  </td>
                  <td className={`${TD} text-right`}>
                    <div className='flex justify-end gap-1.5'>
                      {i.state === 'waiting' && (
                        <button
                          type='button'
                          className={cn(
                            QUIET_BTN,
                            'border-nvr-cyan text-slate-900 dark:text-foreground'
                          )}
                          disabled={approve.isPending}
                          onClick={() =>
                            approve.mutate(i.id, {
                              onSuccess: () =>
                                toast.success(`Invite for ${i.email} approved and sent`),
                              onError: (err) =>
                                toastPartnerError(err, 'Could not approve the invite')
                            })
                          }
                        >
                          Approve
                        </button>
                      )}
                      {(i.state === 'waiting' || i.state === 'open') && (
                        <ConfirmButton
                          title={`Cancel the invite for ${i.email}`}
                          confirmLabel='Cancel invite?'
                          disabled={revoke.isPending}
                          onConfirm={() =>
                            revoke.mutate(i.id, {
                              onSuccess: () => toast.success('Invite cancelled'),
                              onError: (err) =>
                                toastPartnerError(err, 'Could not cancel the invite')
                            })
                          }
                          className={QUIET_BTN}
                          armedClassName={ARMED}
                        >
                          Cancel invite
                        </ConfirmButton>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </TableShell>
        )}
      </Section>
    </div>
  )
}

export function OrganisationsTab({ workspace }: { workspace: PartnerWorkspace }) {
  const orgs = usePartnerOrgs(workspace.id)
  const [selected, setSelected] = useState<string | null>(null)
  const list = useMemo(() => orgs.data ?? [], [orgs.data])
  const current = list.find((o) => o.id === selected) ?? list[0] ?? null

  if (orgs.isError)
    return <ErrorNotice error={orgs.error} what='the companies' onRetry={() => orgs.refetch()} />

  return (
    <>
      <NewOrgForm workspace={workspace} onCreated={setSelected} />
      <div className='grid gap-5 lg:grid-cols-[260px_minmax(0,1fr)]'>
        <Section title={`Companies${list.length ? ` (${list.length})` : ''}`}>
          {orgs.isLoading ? (
            <div className='space-y-2 p-3'>
              <Skeleton className='h-9 w-full' />
              <Skeleton className='h-9 w-full' />
            </div>
          ) : !list.length ? (
            <Empty title='No companies yet'>
              Create one above from a record of {workspace.org_collection}.
            </Empty>
          ) : (
            <ul className='max-h-[60vh] overflow-y-auto p-1.5 lg:max-h-none'>
              {list.map((o) => {
                const on = o.id === current?.id
                return (
                  <li key={o.id}>
                    <button
                      type='button'
                      onClick={() => setSelected(o.id)}
                      aria-current={on ? 'true' : undefined}
                      className={cn(
                        'flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan',
                        on ? 'bg-accent' : 'hover:bg-muted'
                      )}
                    >
                      <span className='min-w-0 flex-1'>
                        <span className='block truncate text-[12px] font-medium text-slate-900 dark:text-foreground'>
                          {o.name}
                        </span>
                        <span className='block truncate font-mono text-[11px] text-slate-600 dark:text-muted-foreground'>
                          {o.email_domains.join(', ') || 'no domains'}
                        </span>
                      </span>
                      {o.status === 'disabled' && <StatusPill status='disabled' />}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </Section>
        <div className='min-w-0'>{current && <OrgDetail key={current.id} org={current} />}</div>
      </div>
    </>
  )
}
