import { ConfirmButton, ErrorNotice } from '@nivaro/shared'
import { useQueryClient } from '@tanstack/react-query'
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
import { cn } from '@/lib/utils'
import {
  type PartnerHost,
  type PartnerWorkspace,
  partnerApi,
  partnerKeys,
  toastPartnerError,
  useInstanceCloud,
  usePartnerHosts,
  usePartnerMutation,
  when
} from './api'
import { Empty, FieldLabel, PRIMARY, Section, StatusPill, TableShell, TD, TH, WIDE } from './ui'

const STATUS_OPTIONS = [
  { value: 'pending', label: 'Not live yet' },
  { value: 'active', label: 'Live' },
  { value: 'disabled', label: 'Turned off' }
]

/**
 * The proof, shown once. Escape, an outside click and the corner close are held back until it is
 * copied; the footer button is the explicit "I have it" (it may have been copied by hand).
 */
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
  const close = () => {
    setCopied(false)
    onClose()
  }
  const hold = (e: Event) => {
    if (!copied) e.preventDefault()
  }
  const copy = async () => {
    if (!proof) return
    try {
      await navigator.clipboard.writeText(proof)
      setCopied(true)
    } catch (err) {
      toastPartnerError(err, 'Could not copy the key; select it and copy it by hand')
    }
  }
  return (
    <Dialog
      open={!!proof}
      onOpenChange={(o) => {
        if (!o && copied) close()
      }}
    >
      <DialogContent
        className={cn(
          'w-[calc(100%-32px)] max-w-lg dark:bg-card',
          !copied && '[&>button:last-child]:hidden'
        )}
        onEscapeKeyDown={hold}
        onPointerDownOutside={hold}
        onInteractOutside={hold}
      >
        <DialogHeader>
          <DialogTitle className='pr-6 dark:text-foreground'>Security key for {host}</DialogTitle>
          <DialogDescription className='dark:text-muted-foreground'>
            Give this key to whoever runs the web server in front of the portal. They add it to
            every request as the{' '}
            <code className='font-mono text-[12px]'>x-nivaro-partner-proof</code> header. Any key
            set before stops working now.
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
              This key is shown only now and is not stored anywhere you can read it again. If it is
              lost, create a new one.
            </span>
          </div>
        </DialogBody>
        <DialogFooter className='dark:border-border'>
          <Button type='button' className={PRIMARY} size='sm' onClick={close}>
            {copied ? 'Done' : 'I have stored it'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const QUIET =
  'inline-flex h-8 items-center gap-1.5 rounded-md border border-input bg-background px-2.5 text-[12px] font-medium transition-colors hover:bg-accent hover:text-accent-foreground disabled:opacity-50'

function HostRow({
  host,
  cloud,
  onProof
}: {
  host: PartnerHost
  cloud: boolean
  onProof: (host: string, proof: string) => void
}) {
  const qc = useQueryClient()
  const update = usePartnerMutation((status: PartnerHost['status']) =>
    partnerApi.updateHost(host.id, { status })
  )
  const remove = usePartnerMutation(() => partnerApi.deleteHost(host.id))
  // Not a react-query mutation: the plaintext proof must never sit in a cache (mutation state is
  // kept for minutes); it lives only in the dialog's state until the dialog closes.
  const [rotating, setRotating] = useState(false)
  const rotate = async () => {
    setRotating(true)
    try {
      const proof = await partnerApi.rotateProof(host.id)
      onProof(host.hostname, proof)
    } catch (err) {
      toastPartnerError(err, 'Could not create a key')
    } finally {
      setRotating(false)
      void qc.invalidateQueries({ queryKey: partnerKeys.hosts(host.workspace_id) })
    }
  }
  // Under Nivaro Cloud the control plane activates hosts: Active is offered only to show it.
  const options = cloud
    ? STATUS_OPTIONS.filter((o) => o.value !== 'active' || host.status === 'active')
    : STATUS_OPTIONS
  const proofLabel = host.has_proof ? 'Replace security key' : 'Create security key'
  const proofInner = (
    <>
      <KeyRound className='h-3.5 w-3.5' />
      <span className='hidden sm:inline'>{proofLabel}</span>
    </>
  )
  return (
    <tr>
      <td className={TD}>
        {/* Wraps after a dot, never mid-label; only a label longer than the cell breaks. */}
        <div
          className='break-words font-mono text-[12px] text-slate-900 dark:text-foreground'
          title={host.hostname}
        >
          {host.hostname.split('.').map((part, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static split of a string
            <span key={i}>
              {i > 0 && (
                <>
                  .<wbr />
                </>
              )}
              {part}
            </span>
          ))}
        </div>
        <div className='hidden text-[11px] text-slate-500 sm:block dark:text-muted-foreground'>
          {host.origin ? `Links use ${host.origin}` : `Links use https://${host.hostname}`}
        </div>
        {!cloud && (
          <div className='mt-1 sm:hidden'>
            <StatusPill
              status={host.has_proof ? 'active' : 'pending'}
              label={host.has_proof ? 'Key set' : 'No key yet'}
            />
          </div>
        )}
      </td>
      <td className={TD}>
        <div className='w-[84px] sm:w-[130px]'>
          <SimpleSelect
            value={host.status}
            onChange={(v) =>
              update.mutate(v as PartnerHost['status'], {
                onSuccess: () =>
                  toast.success(
                    `${host.hostname}: ${STATUS_OPTIONS.find((o) => o.value === v)?.label ?? v}`
                  ),
                onError: (err) => toastPartnerError(err, 'Could not change the address status')
              })
            }
            options={options}
            ariaLabel={`Status of ${host.hostname}`}
            disabled={update.isPending}
            className='h-8 text-[12px]'
          />
        </div>
      </td>
      {!cloud && (
        <td className={`${TD} ${WIDE}`}>
          {host.has_proof ? (
            <StatusPill status='active' label='Key set' />
          ) : (
            <StatusPill status='pending' label='No key yet' />
          )}
        </td>
      )}
      <td className={`${TD} ${WIDE} whitespace-nowrap text-slate-500 dark:text-muted-foreground`}>
        {when(host.created_at)}
      </td>
      <td className={`${TD} text-right`}>
        <div className='flex items-center justify-end gap-1.5'>
          {!cloud &&
            (host.status === 'active' && host.has_proof ? (
              // The old proof stops working the moment a new one is made: two presses on a live host.
              <ConfirmButton
                title={`${proofLabel} for ${host.hostname}`}
                confirmLabel={
                  <>
                    <KeyRound className='h-3.5 w-3.5' />
                    <span className='hidden sm:inline'>Old key stops. Replace?</span>
                    <span className='sm:hidden'>Replace?</span>
                  </>
                }
                confirmTitle={`Replace the security key for ${host.hostname}? The old key stops at once.`}
                disabled={rotating}
                onConfirm={() => void rotate()}
                className={QUIET}
                armedClassName='border-amber-500 bg-amber-500 text-white hover:bg-amber-600 hover:text-white'
              >
                {proofInner}
              </ConfirmButton>
            ) : (
              <button
                type='button'
                className={QUIET}
                aria-label={`${proofLabel} for ${host.hostname}`}
                disabled={rotating}
                onClick={() => void rotate()}
              >
                {proofInner}
              </button>
            ))}
          <ConfirmButton
            title={`Remove ${host.hostname}`}
            confirmLabel='Remove?'
            disabled={remove.isPending}
            onConfirm={() =>
              remove.mutate(undefined, {
                onSuccess: () => toast.success(`${host.hostname} removed`),
                onError: (err) => toastPartnerError(err, 'Could not remove the address')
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
  const cloud = useInstanceCloud().data === true
  const [hostname, setHostname] = useState('')
  const [origin, setOrigin] = useState('')
  const [proof, setProof] = useState<{ host: string; proof: string } | null>(null)
  const add = usePartnerMutation(() =>
    partnerApi.addHost(workspace.id, { hostname: hostname.trim(), origin: origin.trim() || null })
  )
  const submit = () =>
    add.mutate(undefined, {
      onSuccess: (h) => {
        toast.success(`${h.hostname} added; it goes live once you turn it on`)
        setHostname('')
        setOrigin('')
      },
      onError: (err) => toastPartnerError(err, 'Could not add the address')
    })

  return (
    <>
      <Section
        title='Portal web address'
        description={
          cloud
            ? 'Where partners sign in. Under Nivaro Cloud the control plane activates each host and manages its key.'
            : 'Where partners sign in. An address works only while it is Live and the web server in front of it sends its security key.'
        }
      >
        {hosts.isError ? (
          <div className='p-4'>
            <ErrorNotice
              error={hosts.error}
              what='the web addresses'
              onRetry={() => hosts.refetch()}
            />
          </div>
        ) : hosts.isLoading ? (
          <div className='space-y-2 p-4'>
            <Skeleton className='h-10 w-full' />
            <Skeleton className='h-10 w-full' />
          </div>
        ) : !hosts.data?.length ? (
          <Empty title='No web address yet'>
            {cloud
              ? 'Add the address partners will use; the control plane activates it.'
              : 'Add the address partners will use, create its security key for the web server, then make it active.'}
          </Empty>
        ) : (
          <TableShell>
            <thead>
              <tr>
                <th className={TH}>Address</th>
                <th className={`${TH} w-px`}>Status</th>
                {!cloud && <th className={`${TH} ${WIDE}`}>Security key</th>}
                <th className={`${TH} ${WIDE}`}>Added</th>
                <th className={TH}>
                  <span className='sr-only'>Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {hosts.data.map((h) => (
                <HostRow
                  key={h.id}
                  host={h}
                  cloud={cloud}
                  onProof={(host, p) => setProof({ host, proof: p })}
                />
              ))}
            </tbody>
          </TableShell>
        )}
      </Section>

      <Section
        title='Add a web address'
        description='A new address is not live until it has its security key and you set it Live.'
      >
        <form
          className='grid gap-3 p-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end'
          onSubmit={(e) => {
            e.preventDefault()
            if (hostname.trim()) submit()
          }}
        >
          <div>
            <FieldLabel hint='Where partners sign in, without https://.'>Address</FieldLabel>
            <Input
              value={hostname}
              onChange={(e) => setHostname(e.target.value)}
              placeholder='partners.example.com'
              className='h-9 font-mono text-[12px]'
              aria-label='Hostname'
            />
          </div>
          <div>
            <FieldLabel hint='Leave blank unless email links must point somewhere else.'>
              Link address (optional)
            </FieldLabel>
            <Input
              value={origin}
              onChange={(e) => setOrigin(e.target.value)}
              placeholder='https://partners.example.com'
              className='h-9 font-mono text-[12px]'
              aria-label='Link address'
            />
          </div>
          <Button
            type='submit'
            size='sm'
            className={PRIMARY}
            disabled={!hostname.trim() || add.isPending}
          >
            <Plus className='h-3.5 w-3.5' />
            {add.isPending ? 'Adding…' : 'Add address'}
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
