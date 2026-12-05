import { ConfirmButton, ErrorNotice, toastError } from '@nivaro/shared'
import { AlertTriangle, Check, Copy, KeyRound, Plus, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { SimpleSelect } from '@/components/ui/simple-select'
import { Skeleton } from '@/components/ui/skeleton'
import {
  type PartnerHost,
  type PartnerWorkspace,
  partnerApi,
  usePartnerHosts,
  usePartnerMutation,
  when
} from './api'
import { Empty, FieldLabel, PRIMARY, Section, StatusPill, TableShell, TD, TH, WIDE } from './ui'

const STATUS_OPTIONS = [
  { value: 'pending', label: 'Pending' },
  { value: 'active', label: 'Active' },
  { value: 'disabled', label: 'Disabled' }
]

/** The proof, shown once: copy it now, it is never shown again. */
function ProofDialog({
  host,
  proof,
  onClose
}: {
  host: string
  proof: string | null
  onClose: () => void
}) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    if (!proof) return
    try {
      await navigator.clipboard.writeText(proof)
      setCopied(true)
    } catch (err) {
      toastError(err, 'Could not copy the proof; select it and copy it by hand')
    }
  }
  return (
    <Dialog
      open={!!proof}
      onOpenChange={(o) => {
        if (!o) {
          setCopied(false)
          onClose()
        }
      }}
    >
      <DialogContent className='max-w-lg dark:bg-card'>
        <DialogHeader>
          <DialogTitle className='dark:text-foreground'>Proof for {host}</DialogTitle>
          <DialogDescription className='dark:text-muted-foreground'>
            The edge proxy for this host sends this value in the{' '}
            <code className='font-mono text-[12px]'>x-nivaro-partner-proof</code> header. Any proof
            set before is no longer accepted.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className='space-y-3'>
          <div className='flex items-stretch gap-2'>
            <code className='min-w-0 flex-1 select-all break-all rounded-md border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-[12px] text-slate-900 dark:border-border dark:bg-background dark:text-foreground'>
              {proof}
            </code>
            <Button type='button' variant='outline' size='sm' className='h-auto' onClick={copy}>
              {copied ? <Check className='h-3.5 w-3.5' /> : <Copy className='h-3.5 w-3.5' />}
              {copied ? 'Copied' : 'Copy'}
            </Button>
          </div>
          <div className='flex gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200'>
            <AlertTriangle className='mt-px h-3.5 w-3.5 shrink-0' aria-hidden />
            <span>
              This proof will not be shown again. Only its hash is stored; if it is lost, create a
              new one.
            </span>
          </div>
        </DialogBody>
        <DialogFooter className='dark:border-border'>
          <Button type='button' className={PRIMARY} size='sm' onClick={onClose}>
            {copied ? 'Done' : 'I have stored it'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function HostRow({
  host,
  onProof
}: {
  host: PartnerHost
  onProof: (host: string, proof: string) => void
}) {
  const update = usePartnerMutation((status: PartnerHost['status']) =>
    partnerApi.updateHost(host.id, { status })
  )
  const remove = usePartnerMutation(() => partnerApi.deleteHost(host.id))
  const rotate = usePartnerMutation(() => partnerApi.rotateProof(host.id))
  return (
    <tr>
      <td className={TD}>
        <div className='break-all font-mono text-[12px] text-slate-900 dark:text-foreground'>
          {host.hostname}
        </div>
        <div className='hidden text-[11px] sm:block text-slate-500 dark:text-muted-foreground'>
          {host.origin ? `Links use ${host.origin}` : `Links use https://${host.hostname}`}
        </div>
      </td>
      <td className={TD}>
        <div className='w-[112px] sm:w-[130px]'>
          <SimpleSelect
            value={host.status}
            onChange={(v) =>
              update.mutate(v as PartnerHost['status'], {
                onSuccess: () => toast.success(`${host.hostname} is ${v}`),
                onError: (err) => toastError(err, 'Could not change the host status')
              })
            }
            options={STATUS_OPTIONS}
            ariaLabel={`Status of ${host.hostname}`}
            disabled={update.isPending}
            className='h-8 text-[12px]'
          />
        </div>
      </td>
      <td className={`${TD} ${WIDE}`}>
        {host.has_proof ? (
          <StatusPill status='active' label='Proof set' />
        ) : (
          <StatusPill status='pending' label='No proof yet' />
        )}
      </td>
      <td className={`${TD} ${WIDE} whitespace-nowrap text-slate-500 dark:text-muted-foreground`}>
        {when(host.created_at)}
      </td>
      <td className={`${TD} text-right`}>
        <div className='flex items-center justify-end gap-1.5'>
          <Button
            type='button'
            variant='outline'
            size='sm'
            className='h-8 text-[12px]'
            aria-label={host.has_proof ? 'Rotate proof' : 'Create proof'}
            disabled={rotate.isPending}
            onClick={() =>
              rotate.mutate(undefined, {
                onSuccess: (proof) => onProof(host.hostname, proof),
                onError: (err) => toastError(err, 'Could not create a proof')
              })
            }
          >
            <KeyRound className='h-3.5 w-3.5' />
            <span className='hidden sm:inline'>
              {host.has_proof ? 'Rotate proof' : 'Create proof'}
            </span>
          </Button>
          <ConfirmButton
            title={`Remove ${host.hostname}`}
            confirmLabel='Remove?'
            disabled={remove.isPending}
            onConfirm={() =>
              remove.mutate(undefined, {
                onSuccess: () => toast.success(`${host.hostname} removed`),
                onError: (err) => toastError(err, 'Could not remove the host')
              })
            }
            className='inline-flex h-8 items-center gap-1 rounded-md px-2 text-[12px] text-slate-500 hover:bg-red-50 hover:text-red-600 dark:text-muted-foreground dark:hover:bg-red-950/30 dark:hover:text-red-400'
            armedClassName='bg-red-600 text-white hover:bg-red-700 hover:text-white dark:bg-red-600 dark:text-white'
          >
            <Trash2 className='h-3.5 w-3.5' />
          </ConfirmButton>
        </div>
      </td>
    </tr>
  )
}

export function HostsTab({ workspace }: { workspace: PartnerWorkspace }) {
  const hosts = usePartnerHosts(workspace.id)
  const [hostname, setHostname] = useState('')
  const [origin, setOrigin] = useState('')
  const [proof, setProof] = useState<{ host: string; proof: string } | null>(null)
  const add = usePartnerMutation(() =>
    partnerApi.addHost(workspace.id, { hostname: hostname.trim(), origin: origin.trim() || null })
  )
  const submit = () =>
    add.mutate(undefined, {
      onSuccess: (h) => {
        toast.success(`${h.hostname} added as pending`)
        setHostname('')
        setOrigin('')
      },
      onError: (err) => toastError(err, 'Could not add the host')
    })

  return (
    <>
      <Section
        title='Partner hosts'
        description='The names partners sign in on. A host answers partner requests only while it is active and its edge proxy sends the proof.'
      >
        {hosts.isError ? (
          <div className='p-4'>
            <ErrorNotice error={hosts.error} what='the hosts' onRetry={() => hosts.refetch()} />
          </div>
        ) : hosts.isLoading ? (
          <div className='space-y-2 p-4'>
            <Skeleton className='h-10 w-full' />
            <Skeleton className='h-10 w-full' />
          </div>
        ) : !hosts.data?.length ? (
          <Empty title='No hosts yet'>
            Add the hostname partners will use, set up its edge proxy with a proof, then make it
            active.
          </Empty>
        ) : (
          <TableShell>
            <thead>
              <tr>
                <th className={TH}>Host</th>
                <th className={TH}>Status</th>
                <th className={`${TH} ${WIDE}`}>Proof</th>
                <th className={`${TH} ${WIDE}`}>Added</th>
                <th className={TH}>
                  <span className='sr-only'>Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {hosts.data.map((h) => (
                <HostRow key={h.id} host={h} onProof={(host, p) => setProof({ host, proof: p })} />
              ))}
            </tbody>
          </TableShell>
        )}
      </Section>

      <Section title='Add a host' description='New hosts start pending, with no proof.'>
        <form
          className='grid gap-3 p-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end'
          onSubmit={(e) => {
            e.preventDefault()
            if (hostname.trim()) submit()
          }}
        >
          <div>
            <FieldLabel>Hostname</FieldLabel>
            <Input
              value={hostname}
              onChange={(e) => setHostname(e.target.value)}
              placeholder='partners.example.com'
              className='h-9 font-mono text-[12px]'
              aria-label='Hostname'
            />
          </div>
          <div>
            <FieldLabel>Public origin (optional)</FieldLabel>
            <Input
              value={origin}
              onChange={(e) => setOrigin(e.target.value)}
              placeholder='https://partners.example.com'
              className='h-9 font-mono text-[12px]'
              aria-label='Public origin'
            />
          </div>
          <Button
            type='submit'
            size='sm'
            className={PRIMARY}
            disabled={!hostname.trim() || add.isPending}
          >
            <Plus className='h-3.5 w-3.5' />
            {add.isPending ? 'Adding…' : 'Add host'}
          </Button>
        </form>
      </Section>

      <ProofDialog
        host={proof?.host ?? ''}
        proof={proof?.proof ?? null}
        onClose={() => setProof(null)}
      />
    </>
  )
}
