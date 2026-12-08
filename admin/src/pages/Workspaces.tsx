import { toastError } from '@nivaro/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  ChevronsUpDown,
  Gauge,
  Handshake,
  LayoutTemplate,
  Mail,
  Plus,
  Trash2
} from 'lucide-react'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList
} from '@/components/ui/command'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { api, WORKSPACE_KEY, type Workspace } from '@/lib/api'
import { useAuth } from '@/lib/auth'
import { cn, formatDate, formatNumber } from '@/lib/utils'
import { partnerApi, partnerKeys, usePartnerWorkspace } from './partner-workspace/api'
import {
  bodyOf,
  draftOf,
  type PartnerWorkspaceDraft,
  PartnerWorkspaceFields
} from './partner-workspace/SettingsTab'

// ─── Types ────────────────────────────────────────────────────────────────────

interface WorkspaceQuotas {
  max_items?: number | null
  max_storage_mb?: number | null
  max_api_requests_per_day?: number | null
  max_users?: number | null
}

interface UsageRow {
  metric: string
  current: number
  limit: number | null
  period: string
}

interface WorkspaceTemplate {
  id: number
  name: string
  description: string | null
  source_workspace: string | null
  created_at: string
}

type WorkspaceWithQuotas = Workspace & { quotas?: string | null; kind?: string | null }

const isPartner = (w: { kind?: string | null }) => w.kind === 'partner'

const QUOTA_FIELDS: Array<{ key: keyof WorkspaceQuotas; label: string }> = [
  { key: 'max_items', label: 'Max items' },
  { key: 'max_storage_mb', label: 'Max storage (MB)' },
  { key: 'max_api_requests_per_day', label: 'Max API requests / day' },
  { key: 'max_users', label: 'Max users' }
]

const USAGE_LABELS: Record<string, string> = {
  items: 'Items',
  storage_mb: 'Storage (MB)',
  api_requests: 'API requests (today)',
  users: 'Users'
}

// ─── Template combobox (shadcn Popover + Command) ─────────────────────────────

function TemplateCombobox({
  templates,
  value,
  onChange
}: {
  templates: WorkspaceTemplate[]
  value: number | null
  onChange: (v: number | null) => void
}) {
  const [open, setOpen] = useState(false)
  const selected = templates.find((t) => t.id === value)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant='outline'
          role='combobox'
          aria-expanded={open}
          className='h-8 w-full justify-between px-2 text-[13px] font-normal'
        >
          <span className={cn('truncate', !selected && 'text-muted-foreground')}>
            {selected ? selected.name : 'None (empty workspace)'}
          </span>
          <ChevronsUpDown className='ml-1 h-3 w-3 shrink-0 opacity-50' />
        </Button>
      </PopoverTrigger>
      <PopoverContent className='w-[280px] p-0' align='start'>
        <Command>
          <CommandInput placeholder='Search templates…' className='h-8 text-[12px]' />
          <CommandList>
            <CommandEmpty className='py-3 text-center text-[12px] text-muted-foreground'>
              No templates
            </CommandEmpty>
            <CommandGroup>
              <CommandItem
                value='__none__'
                onSelect={() => {
                  onChange(null)
                  setOpen(false)
                }}
                className='text-[12px]'
              >
                <Check
                  className={cn('mr-2 h-3 w-3', value === null ? 'opacity-100' : 'opacity-0')}
                />
                None (empty workspace)
              </CommandItem>
              {templates.map((t) => (
                <CommandItem
                  key={t.id}
                  value={t.name}
                  onSelect={() => {
                    onChange(t.id)
                    setOpen(false)
                  }}
                  className='text-[12px]'
                >
                  <Check
                    className={cn('mr-2 h-3 w-3', value === t.id ? 'opacity-100' : 'opacity-0')}
                  />
                  <span className='flex-1 truncate'>{t.name}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

// ─── Form (create or edit) ────────────────────────────────────────────────────

function WorkspaceForm({
  initial,
  onSave,
  onCancel,
  saving,
  isNew,
  templates
}: {
  initial?: Partial<Workspace>
  onSave: (data: { name: string; slug: string; color: string; template_id?: number | null }) => void
  onCancel: () => void
  saving: boolean
  isNew?: boolean
  templates?: WorkspaceTemplate[]
}) {
  const [name, setName] = useState(initial?.name ?? '')
  const [slug, setSlug] = useState(initial?.slug ?? '')
  const [color, setColor] = useState(initial?.color ?? '#00ceff')
  const [templateId, setTemplateId] = useState<number | null>(null)

  function handleNameChange(v: string) {
    setName(v)
    if (!initial?.slug) {
      setSlug(
        v
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '')
      )
    }
  }

  return (
    <div className='space-y-5'>
      <div className='space-y-1.5'>
        <Label htmlFor='ws-name' className='text-[12px] font-medium'>
          Name
        </Label>
        <Input
          id='ws-name'
          value={name}
          onChange={(e) => handleNameChange(e.target.value)}
          placeholder='My Workspace'
          className='h-8 text-[13px]'
        />
      </div>
      <div className='space-y-1.5'>
        <Label htmlFor='ws-slug' className='text-[12px] font-medium'>
          Slug
        </Label>
        <Input
          id='ws-slug'
          value={slug}
          onChange={(e) => setSlug(e.target.value)}
          placeholder='my-workspace'
          className='h-8 font-mono text-[13px]'
        />
      </div>
      <div className='space-y-1.5'>
        <Label htmlFor='ws-color' className='text-[12px] font-medium'>
          Color
        </Label>
        <div className='flex items-center gap-2.5'>
          <input
            id='ws-color'
            type='color'
            value={color}
            onChange={(e) => setColor(e.target.value)}
            className='h-8 w-10 cursor-pointer rounded border border-input bg-background p-0.5'
          />
          <code className='text-[12px] text-slate-500 dark:text-muted-foreground'>{color}</code>
        </div>
      </div>
      {isNew && templates && (
        <div className='space-y-1.5'>
          <Label className='text-[12px] font-medium'>From template</Label>
          <TemplateCombobox templates={templates} value={templateId} onChange={setTemplateId} />
          <p className='text-[11px] text-slate-400 dark:text-muted-foreground'>
            Replays collections, roles and workflows from a saved template.
          </p>
        </div>
      )}
      <div className='flex items-center gap-2 pt-1'>
        <Button
          size='sm'
          onClick={() => onSave({ name, slug, color, template_id: isNew ? templateId : undefined })}
          disabled={saving || !name.trim() || !slug.trim()}
        >
          {saving ? 'Saving…' : isNew ? 'Create workspace' : 'Save changes'}
        </Button>
        <Button variant='ghost' size='sm' onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
      </div>
    </div>
  )
}

// ─── List item ────────────────────────────────────────────────────────────────

function WorkspaceListItem({
  ws,
  isCurrent,
  selected,
  onClick
}: {
  ws: WorkspaceWithQuotas
  isCurrent: boolean
  selected: boolean
  onClick: () => void
}) {
  const partner = isPartner(ws)
  return (
    <li>
      <button
        type='button'
        onClick={onClick}
        className={cn(
          'w-full px-4 py-3 text-left transition-colors',
          selected
            ? 'bg-[#00ceff]/10 dark:bg-[#00ceff]/[0.07]'
            : 'hover:bg-slate-50 dark:hover:bg-muted/50'
        )}
      >
        <div className='mb-1 flex items-center gap-2.5'>
          {partner ? (
            <Handshake
              className='h-3 w-3 shrink-0 text-violet-600 dark:text-violet-300'
              aria-hidden
            />
          ) : (
            <span
              className='h-2.5 w-2.5 shrink-0 rounded-full'
              style={{ backgroundColor: ws.color ?? '#00ceff' }}
            />
          )}
          <span
            className={cn(
              'flex-1 truncate text-[13px] font-medium',
              selected
                ? 'text-slate-900 dark:text-foreground'
                : 'text-slate-700 dark:text-slate-300'
            )}
          >
            {ws.name}
          </span>
          {isCurrent && (
            <span className='flex shrink-0 items-center gap-0.5 rounded-full bg-[#00ceff]/10 px-1.5 py-0.5 text-[10px] font-medium text-[#00ceff]'>
              <Check className='h-2.5 w-2.5' /> Active
            </span>
          )}
          {partner && (
            <span className='shrink-0 rounded-full bg-violet-100 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:bg-violet-950/60 dark:text-violet-300'>
              Partner
            </span>
          )}
        </div>
        <p className='pl-5 text-[11px] text-slate-500 dark:text-muted-foreground'>
          {partner ? 'Reached only on its partner hosts' : `/${ws.slug}`}
        </p>
      </button>
    </li>
  )
}

// ─── Usage card ───────────────────────────────────────────────────────────────

function UsageCard({ workspaceId }: { workspaceId: string }) {
  const { data, isLoading } = useQuery({
    queryKey: ['workspace-usage', workspaceId],
    queryFn: () =>
      api
        .get<{ data: { quotas: WorkspaceQuotas; usage: UsageRow[] } }>(
          `/workspaces/${workspaceId}/usage`
        )
        .then((r) => r.data.data)
  })

  return (
    <div className='mb-7 rounded-lg border border-slate-200 p-5 dark:border-border'>
      <div className='mb-4 flex items-center gap-2'>
        <Gauge className='h-3.5 w-3.5 text-slate-400' />
        <p className='text-[13px] font-medium text-slate-700 dark:text-foreground'>Usage</p>
      </div>
      {isLoading ? (
        <div className='space-y-3'>
          {[1, 2, 3, 4].map((k) => (
            <Skeleton key={k} className='h-6 w-full' />
          ))}
        </div>
      ) : (
        <div className='space-y-4'>
          {(data?.usage ?? []).map((u) => {
            const pct =
              u.limit && u.limit > 0 ? Math.min(100, Math.round((u.current / u.limit) * 100)) : null
            return (
              <div key={u.metric}>
                <div className='mb-1 flex items-center justify-between'>
                  <span className='text-[12px] text-slate-600 dark:text-slate-300'>
                    {USAGE_LABELS[u.metric] ?? u.metric}
                  </span>
                  <span className='text-[11px] tabular-nums text-slate-400 dark:text-muted-foreground'>
                    {formatNumber(u.current)}
                    {u.limit != null ? ` / ${formatNumber(u.limit)}` : ' · unlimited'}
                  </span>
                </div>
                <div className='h-1.5 overflow-hidden rounded-full bg-slate-100 dark:bg-muted'>
                  {pct !== null ? (
                    <div
                      className={cn(
                        'h-full rounded-full transition-all',
                        pct >= 100 ? 'bg-red-500' : pct >= 80 ? 'bg-amber-400' : 'bg-[#00ceff]'
                      )}
                      style={{ width: `${pct}%` }}
                    />
                  ) : (
                    <div className='h-full w-full bg-slate-200 dark:bg-muted-foreground/20' />
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

// ─── Quotas card ──────────────────────────────────────────────────────────────

function QuotasCard({
  ws,
  onSave,
  saving
}: {
  ws: WorkspaceWithQuotas
  onSave: (quotas: WorkspaceQuotas) => void
  saving: boolean
}) {
  const initial: WorkspaceQuotas = (() => {
    try {
      return ws.quotas ? (JSON.parse(ws.quotas) as WorkspaceQuotas) : {}
    } catch {
      return {}
    }
  })()
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      QUOTA_FIELDS.map((f) => [f.key, initial[f.key] != null ? String(initial[f.key]) : ''])
    )
  )
  const [unlimited, setUnlimited] = useState<Record<string, boolean>>(() =>
    Object.fromEntries(QUOTA_FIELDS.map((f) => [f.key, initial[f.key] == null]))
  )

  function handleSave() {
    const quotas: WorkspaceQuotas = {}
    for (const f of QUOTA_FIELDS) {
      if (unlimited[f.key]) {
        quotas[f.key] = null
      } else {
        const n = Number(values[f.key])
        quotas[f.key] = Number.isFinite(n) && n > 0 ? n : null
      }
    }
    onSave(quotas)
  }

  return (
    <div className='mb-7 rounded-lg border border-slate-200 p-5 dark:border-border'>
      <p className='mb-1 text-[13px] font-medium text-slate-700 dark:text-foreground'>Quotas</p>
      <p className='mb-4 text-[12px] text-slate-500 dark:text-muted-foreground'>
        Limits applied to this workspace. Toggle unlimited to remove a limit.
      </p>
      <div className='space-y-3'>
        {QUOTA_FIELDS.map((f) => (
          <div key={f.key} className='flex items-center gap-3'>
            <span className='w-44 shrink-0 text-[12px] text-slate-600 dark:text-slate-300'>
              {f.label}
            </span>
            <Input
              type='number'
              min={0}
              value={values[f.key]}
              onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
              disabled={unlimited[f.key]}
              placeholder='—'
              className='h-8 w-32 text-[13px] tabular-nums'
            />
            <div className='flex items-center gap-1.5'>
              <Switch
                id={`quota-unlimited-${f.key}`}
                checked={unlimited[f.key]}
                onCheckedChange={(checked) =>
                  setUnlimited((u) => ({ ...u, [f.key]: checked === true }))
                }
              />
              <Label
                htmlFor={`quota-unlimited-${f.key}`}
                className='text-[11px] font-normal text-slate-500 dark:text-muted-foreground'
              >
                Unlimited
              </Label>
            </div>
          </div>
        ))}
      </div>
      <div className='mt-4'>
        <Button size='sm' variant='outline' onClick={handleSave} disabled={saving}>
          {saving ? 'Saving…' : 'Save quotas'}
        </Button>
      </div>
    </div>
  )
}

// ─── Mail branding (#1463) ────────────────────────────────────────────────────

export interface MailBrandingBody {
  mail_logo: string | null
  mail_color: string | null
  mail_sender_name: string | null
  mail_footer: string | null
}

function MailBrandingCard({
  ws,
  onSave,
  saving
}: {
  ws: Workspace
  onSave: (body: MailBrandingBody) => void
  saving: boolean
}) {
  const [logo, setLogo] = useState(ws.mail_logo ?? '')
  const [color, setColor] = useState(ws.mail_color ?? '')
  const [senderName, setSenderName] = useState(ws.mail_sender_name ?? '')
  const [footer, setFooter] = useState(ws.mail_footer ?? '')
  const [previewOpen, setPreviewOpen] = useState(false)

  const dirty =
    logo !== (ws.mail_logo ?? '') ||
    color !== (ws.mail_color ?? '') ||
    senderName !== (ws.mail_sender_name ?? '') ||
    footer !== (ws.mail_footer ?? '')
  const branded = !!(ws.mail_logo || ws.mail_color || ws.mail_sender_name || ws.mail_footer)

  // The preview renders what is SAVED — the server resolves the chrome from
  // the row — so it re-fetches on every save (the key carries the values).
  const previewKey = [ws.id, ws.mail_logo, ws.mail_color, ws.mail_sender_name, ws.mail_footer]
    .map((v) => v ?? '')
    .join('|')
  const { data: preview, isFetching: previewLoading } = useQuery({
    queryKey: ['mail-branding-preview', previewKey],
    queryFn: () =>
      api
        .post<{ data: { html: string } }>('/mail-types/branding-preview', { workspace_id: ws.id })
        .then((r) => r.data.data),
    enabled: previewOpen
  })

  return (
    <div className='mb-7 rounded-lg border border-slate-200 p-5 dark:border-border' data-ws-mail>
      <p className='mb-1 flex items-center gap-1.5 text-[13px] font-medium text-slate-700 dark:text-foreground'>
        <Mail className='h-3.5 w-3.5 text-slate-400' /> Mail branding
        {branded && (
          <span className='ml-1 rounded-full bg-nvr-cyan/10 px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide text-nvr-navy dark:bg-nvr-cyan/15 dark:text-nvr-cyan'>
            custom
          </span>
        )}
      </p>
      <p className='mb-4 text-[12px] text-slate-500 dark:text-muted-foreground'>
        The chrome around every email about this workspace&rsquo;s records — or to people working in
        it. Anything left blank keeps the instance branding from Settings.
      </p>
      <div className='space-y-3'>
        <div className='space-y-1'>
          <Label htmlFor='ws-mail-logo' className='text-[12px] font-medium'>
            Logo URL
          </Label>
          <Input
            id='ws-mail-logo'
            value={logo}
            onChange={(e) => setLogo(e.target.value)}
            placeholder='https://…/logo.png'
            className='h-8 font-mono text-[12px]'
            data-ws-mail-logo
          />
          <p className='text-[11px] text-slate-400 dark:text-muted-foreground'>
            A public https URL (or a small image data URI) — mail clients cannot sign in to fetch an
            uploaded file. Shown 32px tall in the header instead of the name.
          </p>
        </div>
        <div className='space-y-1'>
          <Label htmlFor='ws-mail-color' className='text-[12px] font-medium'>
            Accent colour
          </Label>
          <div className='flex items-center gap-2.5'>
            <input
              id='ws-mail-color'
              type='color'
              value={color || ws.color || '#00ceff'}
              onChange={(e) => setColor(e.target.value)}
              className='h-8 w-10 cursor-pointer rounded border border-input bg-background p-0.5'
              data-ws-mail-color
            />
            <Input
              value={color}
              onChange={(e) => setColor(e.target.value)}
              placeholder='#rrggbb — blank = instance colour'
              className='h-8 w-56 font-mono text-[12px]'
            />
            {color && (
              <Button variant='ghost' size='sm' onClick={() => setColor('')}>
                Clear
              </Button>
            )}
          </div>
        </div>
        <div className='space-y-1'>
          <Label htmlFor='ws-mail-sender' className='text-[12px] font-medium'>
            Sender name
          </Label>
          <Input
            id='ws-mail-sender'
            value={senderName}
            onChange={(e) => setSenderName(e.target.value)}
            placeholder='Acme Operations'
            maxLength={200}
            className='h-8 text-[13px]'
            data-ws-mail-sender
          />
          <p className='text-[11px] text-slate-400 dark:text-muted-foreground'>
            The From display name and the &ldquo;Sent by&rdquo; line. The From address itself never
            changes.
          </p>
        </div>
        <div className='space-y-1'>
          <Label htmlFor='ws-mail-footer' className='text-[12px] font-medium'>
            Footer text
          </Label>
          <textarea
            id='ws-mail-footer'
            value={footer}
            onChange={(e) => setFooter(e.target.value)}
            placeholder='Acme Inc · 1 Main Street · Reply to this address for help…'
            maxLength={2000}
            rows={2}
            className='w-full rounded-md border border-input bg-background px-3 py-1.5 text-[12.5px] text-slate-700 outline-none focus:border-slate-400 dark:text-foreground'
            data-ws-mail-footer
          />
        </div>
      </div>
      <div className='mt-4 flex items-center gap-2'>
        <Button
          size='sm'
          variant='outline'
          disabled={saving || !dirty}
          onClick={() =>
            onSave({
              mail_logo: logo.trim() || null,
              mail_color: color.trim() || null,
              mail_sender_name: senderName.trim() || null,
              mail_footer: footer.trim() || null
            })
          }
          data-ws-mail-save
        >
          {saving ? 'Saving…' : 'Save mail branding'}
        </Button>
        <Button
          size='sm'
          variant='ghost'
          onClick={() => setPreviewOpen((v) => !v)}
          data-ws-mail-preview
        >
          {previewOpen ? 'Hide preview' : 'Preview'}
        </Button>
        {previewOpen && dirty && (
          <span className='text-[11px] text-amber-700 dark:text-amber-300'>
            Preview shows the saved values — save to see these edits.
          </span>
        )}
      </div>
      {previewOpen && (
        <div className='mt-4 overflow-hidden rounded-lg border border-slate-200 bg-slate-100 dark:border-border dark:bg-background'>
          {preview?.html ? (
            <iframe
              title='Mail branding preview'
              srcDoc={preview.html}
              sandbox=''
              className='h-[420px] w-full bg-white'
              data-ws-mail-preview-frame
            />
          ) : (
            <p className='px-4 py-8 text-center text-[12px] text-slate-400'>
              {previewLoading ? 'Rendering…' : 'No preview yet.'}
            </p>
          )}
        </div>
      )}
    </div>
  )
}

// ─── Templates section ────────────────────────────────────────────────────────

function TemplatesSection({ ws }: { ws: Workspace }) {
  const qc = useQueryClient()
  const [showForm, setShowForm] = useState(false)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [confirmId, setConfirmId] = useState<number | null>(null)

  const { data: templates = [], isLoading } = useQuery({
    queryKey: ['workspace-templates'],
    queryFn: () =>
      api.get<{ data: WorkspaceTemplate[] }>('/workspaces/templates').then((r) => r.data.data)
  })

  const createMut = useMutation({
    mutationFn: () =>
      api.post('/workspaces/templates', {
        name,
        description: description || undefined,
        source_workspace: ws.id
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['workspace-templates'] })
      setShowForm(false)
      setName('')
      setDescription('')
      toast.success('Template saved')
    },
    onError: () => toast.error('Failed to save template')
  })

  const deleteMut = useMutation({
    mutationFn: (id: number) => api.delete(`/workspaces/templates/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['workspace-templates'] })
      setConfirmId(null)
      toast.success('Template deleted')
    },
    onError: () => toast.error('Failed to delete template')
  })

  return (
    <div className='mb-7 rounded-lg border border-slate-200 p-5 dark:border-border'>
      <div className='mb-1 flex items-center justify-between'>
        <div className='flex items-center gap-2'>
          <LayoutTemplate className='h-3.5 w-3.5 text-slate-400' />
          <p className='text-[13px] font-medium text-slate-700 dark:text-foreground'>Templates</p>
        </div>
        {!showForm && (
          <Button size='sm' variant='outline' onClick={() => setShowForm(true)}>
            <Plus className='mr-1 h-3 w-3' /> Save as template
          </Button>
        )}
      </div>
      <p className='mb-4 text-[12px] text-slate-500 dark:text-muted-foreground'>
        Snapshot this workspace's collections, roles and workflows for reuse when creating new
        workspaces.
      </p>

      {showForm && (
        <div className='mb-4 space-y-3 rounded-md border border-slate-200 p-4 dark:border-border'>
          <div className='space-y-1.5'>
            <Label htmlFor='tpl-name' className='text-[12px] font-medium'>
              Template name
            </Label>
            <Input
              id='tpl-name'
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={`${ws.name} template`}
              className='h-8 text-[13px]'
            />
          </div>
          <div className='space-y-1.5'>
            <Label htmlFor='tpl-desc' className='text-[12px] font-medium'>
              Description
            </Label>
            <Input
              id='tpl-desc'
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder='Optional'
              className='h-8 text-[13px]'
            />
          </div>
          <div className='flex items-center gap-2'>
            <Button
              size='sm'
              onClick={() => createMut.mutate()}
              disabled={createMut.isPending || !name.trim()}
            >
              {createMut.isPending ? 'Saving…' : 'Save template'}
            </Button>
            <Button size='sm' variant='ghost' onClick={() => setShowForm(false)}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {isLoading ? (
        <Skeleton className='h-8 w-full' />
      ) : templates.length === 0 ? (
        <p className='text-[12px] text-slate-400 dark:text-muted-foreground'>
          No templates saved yet.
        </p>
      ) : (
        <ul className='divide-y divide-slate-100 dark:divide-border'>
          {templates.map((t) => (
            <li key={t.id} className='flex items-center gap-3 py-2'>
              <div className='min-w-0 flex-1'>
                <p className='truncate text-[13px] text-slate-700 dark:text-foreground'>{t.name}</p>
                <p className='truncate text-[11px] text-slate-400 dark:text-muted-foreground'>
                  {t.description || formatDate(t.created_at)}
                </p>
              </div>
              {confirmId === t.id ? (
                <div className='flex shrink-0 items-center gap-1.5'>
                  <Button
                    size='sm'
                    variant='destructive'
                    className='h-7 px-2 text-[11px]'
                    onClick={() => deleteMut.mutate(t.id)}
                    disabled={deleteMut.isPending}
                  >
                    {deleteMut.isPending ? 'Deleting…' : 'Confirm'}
                  </Button>
                  <Button
                    size='sm'
                    variant='ghost'
                    className='h-7 px-2 text-[11px]'
                    onClick={() => setConfirmId(null)}
                  >
                    Cancel
                  </Button>
                </div>
              ) : (
                <Button
                  size='sm'
                  variant='ghost'
                  className='h-7 w-7 shrink-0 p-0 text-slate-400 hover:text-red-600'
                  onClick={() => setConfirmId(t.id)}
                >
                  <Trash2 className='h-3.5 w-3.5' />
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// ─── Detail / edit panel ──────────────────────────────────────────────────────

function WorkspaceDetail({
  ws,
  isCurrent,
  isAdmin,
  onSwitch,
  onDelete,
  onSave,
  onSaveQuotas,
  onSaveMail,
  switching,
  deleting,
  saving
}: {
  ws: WorkspaceWithQuotas
  isCurrent: boolean
  isAdmin: boolean
  onSwitch: () => void
  onDelete: () => void
  onSave: (data: { name: string; slug: string; color: string }) => void
  onSaveQuotas: (quotas: WorkspaceQuotas) => void
  onSaveMail: (body: MailBrandingBody) => void
  switching: boolean
  deleting: boolean
  saving: boolean
}) {
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [editing, setEditing] = useState(false)

  return (
    <div className='p-8'>
      <div className='max-w-md'>
        <div className='mb-7 flex items-start gap-3'>
          <div
            className='flex h-10 w-10 shrink-0 items-center justify-center rounded-full'
            style={{ backgroundColor: ws.color ?? '#00ceff' }}
          >
            <Building2 className='h-4 w-4 text-white' />
          </div>
          <div>
            <h2 className='text-[18px] font-semibold tracking-[-0.015em] text-slate-900 dark:text-foreground'>
              {ws.name}
            </h2>
            <p className='text-[12px] text-slate-400 dark:text-muted-foreground'>/{ws.slug}</p>
          </div>
          {isCurrent && (
            <span className='ml-auto flex items-center gap-1 rounded-full bg-[#00ceff]/10 px-2 py-0.5 text-[11px] font-medium text-[#00ceff]'>
              <Check className='h-3 w-3' /> Active workspace
            </span>
          )}
        </div>

        <div className='mb-7 grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-slate-200 bg-slate-200 dark:border-border dark:bg-border'>
          <div className='bg-white px-4 py-3 dark:bg-card'>
            <p className='mb-1 text-[11px] font-medium text-slate-400 dark:text-muted-foreground'>
              Created
            </p>
            <span className='text-[13px] text-slate-700 dark:text-foreground'>
              {formatDate(ws.created_at)}
            </span>
          </div>
          <div className='bg-white px-4 py-3 dark:bg-card'>
            <p className='mb-1 text-[11px] font-medium text-slate-400 dark:text-muted-foreground'>
              Workspace ID
            </p>
            <code className='font-mono text-[11px] text-slate-500 dark:text-muted-foreground'>
              {ws.id.slice(0, 20)}…
            </code>
          </div>
        </div>

        {isAdmin && !editing && (
          <div className='mb-6 flex items-center gap-2'>
            <Button size='sm' variant='outline' onClick={() => setEditing(true)}>
              Edit workspace
            </Button>
            {!isCurrent && (
              <Button size='sm' onClick={onSwitch} disabled={switching}>
                {switching ? 'Switching…' : 'Switch to this workspace'}
              </Button>
            )}
          </div>
        )}

        {editing && (
          <div className='mb-7 rounded-lg border border-slate-200 p-5 dark:border-border'>
            <p className='mb-4 text-[13px] font-medium text-slate-700 dark:text-foreground'>
              Edit workspace
            </p>
            <WorkspaceForm
              initial={ws}
              onSave={(data) => {
                onSave(data)
                setEditing(false)
              }}
              onCancel={() => setEditing(false)}
              saving={saving}
            />
          </div>
        )}

        <UsageCard workspaceId={ws.id} />

        {isAdmin && (
          <MailBrandingCard
            key={`${ws.id}:${ws.mail_logo ?? ''}:${ws.mail_color ?? ''}:${ws.mail_sender_name ?? ''}:${ws.mail_footer ?? ''}`}
            ws={ws}
            onSave={onSaveMail}
            saving={saving}
          />
        )}

        {isAdmin && (
          <QuotasCard
            key={`${ws.id}:${ws.quotas ?? ''}`}
            ws={ws}
            onSave={onSaveQuotas}
            saving={saving}
          />
        )}

        {isAdmin && <TemplatesSection ws={ws} />}

        {isAdmin && (
          <div className='rounded-lg border border-red-200 p-4 dark:border-red-900/50'>
            <p className='mb-1 text-[12px] font-medium text-red-700 dark:text-red-400'>
              Delete workspace
            </p>
            <p className='mb-3 text-[12px] text-slate-500 dark:text-muted-foreground'>
              Removing a workspace is permanent and cannot be undone.
            </p>
            {confirmDelete ? (
              <div className='flex items-center gap-2'>
                <Button size='sm' variant='destructive' onClick={onDelete} disabled={deleting}>
                  {deleting ? 'Deleting…' : 'Confirm delete'}
                </Button>
                <Button size='sm' variant='ghost' onClick={() => setConfirmDelete(false)}>
                  Cancel
                </Button>
              </div>
            ) : (
              <Button
                size='sm'
                variant='outline'
                className='border-red-200 text-red-600 hover:bg-red-50 dark:border-red-900/50 dark:text-red-400 dark:hover:bg-red-950/30'
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 className='mr-1.5 h-3.5 w-3.5' /> Delete workspace
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

// ─── New workspace panel ──────────────────────────────────────────────────────

function NewWorkspacePanel({
  onSave,
  onCancel,
  saving
}: {
  onSave: (data: { name: string; slug: string; color: string; template_id?: number | null }) => void
  onCancel: () => void
  saving: boolean
}) {
  const { data: templates = [] } = useQuery({
    queryKey: ['workspace-templates'],
    queryFn: () =>
      api.get<{ data: WorkspaceTemplate[] }>('/workspaces/templates').then((r) => r.data.data)
  })

  return (
    <div className='p-8'>
      <div className='max-w-md'>
        <h2 className='mb-6 text-[18px] font-semibold tracking-[-0.015em] text-slate-900 dark:text-foreground'>
          New workspace
        </h2>
        <WorkspaceForm
          onSave={onSave}
          onCancel={onCancel}
          saving={saving}
          isNew
          templates={templates}
        />
      </div>
    </div>
  )
}

// ─── Partner workspace ────────────────────────────────────────────────────────

const PARTNER_SECTIONS = [
  ['hosts', 'Hosts', 'Hostnames partners sign in on, their proof and status'],
  ['collections', 'Collections', 'The fields partners read and how records reach them'],
  ['organisations', 'Organisations', 'Partner organisations, members and invites'],
  ['shares', 'Shares', 'Records shared by hand or by a flow'],
  ['activity', 'Activity', 'What partners did, per organisation'],
  ['insights', 'Insights', 'Who is online, what each organisation did, sessions and crashes'],
  ['preview', 'Preview', 'See what an organisation would get'],
  ['settings', 'Settings', 'Name, front-end origin, second factor and partner role']
] as const

/** A partner workspace is configured on its own page; it is never switched to or worked in. */
function PartnerWorkspaceDetail({ ws }: { ws: WorkspaceWithQuotas }) {
  const navigate = useNavigate()
  const settings = usePartnerWorkspace(ws.id)
  return (
    <div className='p-6 sm:p-8'>
      <div className='mb-6 flex flex-wrap items-start gap-3'>
        <div className='flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-violet-100 text-violet-700 dark:bg-violet-950/60 dark:text-violet-300'>
          <Handshake className='h-4 w-4' aria-hidden />
        </div>
        <div className='min-w-0 flex-1'>
          <h2 className='text-[18px] font-semibold tracking-[-0.015em] text-slate-900 dark:text-foreground'>
            {ws.name}
          </h2>
          <p className='text-[12px] text-slate-500 dark:text-muted-foreground'>
            Partner workspace
            {settings.data && (
              <>
                {' · '}organisations from{' '}
                <span className='font-mono'>{settings.data.org_collection}</span>
              </>
            )}
          </p>
        </div>
        <Button
          size='sm'
          className='bg-nvr-cyan text-white hover:bg-nvr-cyan/90'
          onClick={() => navigate(`/workspaces/${ws.id}/partner/setup`)}
        >
          Configure <ArrowRight className='h-3.5 w-3.5' />
        </Button>
      </div>
      <p className='mb-5 max-w-[70ch] text-[13px] text-slate-600 dark:text-muted-foreground'>
        Outside organisations sign in on this workspace's partner hosts and see only the records
        shared with them, through the fields set for each collection. Staff never work in it.
      </p>
      {/* Dividers are each cell's own right/bottom border (not a grey grid background), so an
          unfilled last cell stays empty. */}
      <div className='overflow-hidden rounded-lg border border-slate-200 dark:border-border'>
        <ul className='-mb-px -mr-px grid sm:grid-cols-2 xl:grid-cols-3'>
          {PARTNER_SECTIONS.map(([key, label, hint]) => (
            <li key={key} className='border-b border-r border-slate-200 dark:border-border'>
              <button
                type='button'
                onClick={() => navigate(`/workspaces/${ws.id}/partner/${key}`)}
                className='group flex h-full w-full items-start justify-between gap-3 bg-white px-4 py-3 text-left transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-nvr-cyan dark:bg-card dark:hover:bg-muted/50'
              >
                <span>
                  <span className='block text-[13px] font-medium text-slate-900 dark:text-foreground'>
                    {label}
                  </span>
                  <span className='block text-[12px] text-slate-500 dark:text-muted-foreground'>
                    {hint}
                  </span>
                </span>
                <ArrowRight className='mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform group-hover:translate-x-0.5' />
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}

function NewPartnerWorkspacePanel({ onCancel }: { onCancel: () => void }) {
  const navigate = useNavigate()
  const qc = useQueryClient()
  const [draft, setDraft] = useState<PartnerWorkspaceDraft>(draftOf())
  const create = useMutation({
    mutationFn: () => partnerApi.createWorkspace(bodyOf(draft)),
    onSuccess: (ws) => {
      qc.invalidateQueries({ queryKey: ['workspaces'] })
      qc.invalidateQueries({ queryKey: partnerKeys.all })
      toast.success(`${ws.name} created. Add a host next.`)
      navigate(`/workspaces/${ws.id}/partner/setup`)
    },
    onError: (err) => toastError(err, 'Could not create the partner workspace')
  })
  return (
    <div className='p-6 sm:p-8'>
      <h2 className='mb-1 text-[18px] font-semibold tracking-[-0.015em] text-slate-900 dark:text-foreground'>
        New partner workspace
      </h2>
      <p className='mb-6 max-w-[70ch] text-[13px] text-slate-500 dark:text-muted-foreground'>
        One workspace per kind of partner (suppliers, contractors…). Each organisation in it is a
        record of the organisation collection.
      </p>
      <form
        className='space-y-5'
        onSubmit={(e) => {
          e.preventDefault()
          create.mutate()
        }}
      >
        <PartnerWorkspaceFields draft={draft} onChange={setDraft} />
        <div className='flex items-center gap-2'>
          <Button
            type='submit'
            size='sm'
            className='bg-nvr-cyan text-white hover:bg-nvr-cyan/90'
            disabled={!draft.name.trim() || !draft.org_collection || create.isPending}
          >
            {create.isPending ? 'Creating…' : 'Create partner workspace'}
          </Button>
          <Button
            type='button'
            variant='ghost'
            size='sm'
            onClick={onCancel}
            disabled={create.isPending}
          >
            Cancel
          </Button>
        </div>
      </form>
    </div>
  )
}

// ─── Empty state ──────────────────────────────────────────────────────────────

function NoWorkspaceSelected({ isAdmin, onCreate }: { isAdmin: boolean; onCreate: () => void }) {
  return (
    <div className='flex h-full flex-col items-center justify-center p-8 text-center'>
      <div className='flex h-12 w-12 items-center justify-center rounded-xl bg-slate-100 dark:bg-muted'>
        <Building2 className='h-5 w-5 text-slate-400' />
      </div>
      <p className='mt-3 text-[13px] font-medium text-slate-600 dark:text-foreground'>
        Select a workspace
      </p>
      {isAdmin && (
        <button
          type='button'
          onClick={onCreate}
          className='mt-2 text-[11px] text-[#00ceff] hover:underline'
        >
          Or create a new one
        </button>
      )}
    </div>
  )
}

// ─── Main page ────────────────────────────────────────────────────────────────

export function WorkspacesPage() {
  const { user } = useAuth()
  const isAdmin = (user as { is_admin?: boolean } | null)?.is_admin ?? false
  const qc = useQueryClient()

  const { data: workspacesData, isLoading } = useQuery({
    queryKey: ['workspaces'],
    queryFn: () => api.get<{ data: WorkspaceWithQuotas[] }>('/workspaces').then((r) => r.data.data)
  })
  const workspaces = workspacesData ?? []

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [isCreating, setIsCreating] = useState(false)
  const [isCreatingPartner, setIsCreatingPartner] = useState(false)

  const createMut = useMutation({
    mutationFn: (body: {
      name: string
      slug: string
      color: string
      template_id?: number | null
    }) =>
      api
        .post<{ data: Workspace & { template_errors?: string[] } }>('/workspaces', {
          ...body,
          template_id: body.template_id ?? undefined
        })
        .then((r) => r.data.data),
    onSuccess: (ws) => {
      qc.invalidateQueries({ queryKey: ['workspaces'] })
      setIsCreating(false)
      setSelectedId(ws.id)
      if (ws.template_errors && ws.template_errors.length > 0) {
        toast.warning(
          `Workspace created — ${ws.template_errors.length} template item(s) failed to replay`
        )
      } else {
        toast.success('Workspace created')
      }
    },
    onError: () => toast.error('Failed to create workspace')
  })

  const updateMut = useMutation({
    mutationFn: ({
      id,
      body
    }: {
      id: string
      body: {
        name?: string
        slug?: string
        color?: string
        quotas?: WorkspaceQuotas
      } & Partial<MailBrandingBody>
    }) => api.patch(`/workspaces/${id}`, body),
    onSuccess: (_, vars) => {
      qc.invalidateQueries({ queryKey: ['workspaces'] })
      qc.invalidateQueries({ queryKey: ['workspace-usage', vars.id] })
      toast.success('Workspace updated')
    },
    onError: () => toast.error('Failed to update workspace')
  })

  const deleteMut = useMutation({
    mutationFn: (id: string) => api.delete(`/workspaces/${id}`),
    onSuccess: (_, id) => {
      qc.invalidateQueries({ queryKey: ['workspaces'] })
      if (selectedId === id) setSelectedId(null)
      toast.success('Workspace deleted')
    },
    onError: (err: unknown) => {
      const msg =
        (err as { response?: { data?: { error?: string } } })?.response?.data?.error ??
        'Failed to delete workspace'
      toast.error(msg)
    }
  })

  const switchMut = useMutation({
    mutationFn: (id: string) => api.post(`/workspaces/${id}/switch`),
    onSuccess: (_, id) => {
      localStorage.setItem(WORKSPACE_KEY, id)
      window.location.reload()
    },
    onError: () => toast.error('Failed to switch workspace')
  })

  const currentWorkspaceId = user?.current_workspace
  const selectedWs = workspaces.find((w) => w.id === selectedId) ?? null
  // On a phone the list and the detail take turns: one or the other, never squeezed side by side.
  const showingDetail = isCreating || isCreatingPartner || !!selectedWs
  const backToList = () => {
    setSelectedId(null)
    setIsCreating(false)
    setIsCreatingPartner(false)
  }

  return (
    <div className='flex flex-1 min-h-0 flex-col'>
      <div className='sticky top-0 z-10 shrink-0 border-b border-slate-200 bg-white px-4 py-4 sm:px-6 dark:border-border dark:bg-card'>
        <div className='flex items-center justify-between'>
          <div className='flex items-center gap-2.5'>
            <h1 className='text-[17px] font-semibold tracking-[-0.01em] text-slate-900 dark:text-foreground'>
              Workspaces
            </h1>
            {workspacesData && (
              <span className='inline-flex items-center rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-500 dark:bg-muted dark:text-muted-foreground'>
                {workspaces.length}
              </span>
            )}
          </div>
          {isAdmin && (
            <div className='flex items-center gap-2'>
              <Button
                size='sm'
                variant='outline'
                onClick={() => {
                  setIsCreatingPartner(true)
                  setIsCreating(false)
                  setSelectedId(null)
                }}
              >
                <Handshake className='h-3.5 w-3.5 sm:mr-1.5' />
                <span className='sr-only sm:not-sr-only'>New partner workspace</span>
              </Button>
              <Button
                size='sm'
                onClick={() => {
                  setIsCreating(true)
                  setIsCreatingPartner(false)
                  setSelectedId(null)
                }}
              >
                <Plus className='h-3.5 w-3.5 sm:mr-1.5' />
                <span className='sr-only sm:not-sr-only'>New Workspace</span>
              </Button>
            </div>
          )}
        </div>
      </div>

      <div className='relative flex flex-1 min-h-0 overflow-hidden'>
        <aside
          className={cn(
            'w-full shrink-0 flex-col border-slate-200 bg-white sm:flex sm:w-[272px] sm:border-r dark:border-border dark:bg-card',
            showingDetail ? 'hidden' : 'flex'
          )}
        >
          <div className='flex-1 overflow-y-auto'>
            {isLoading ? (
              <div className='space-y-px p-3'>
                {[1, 2, 3].map((k) => (
                  <div key={k} className='rounded-lg p-3'>
                    <Skeleton className='mb-2 h-4 w-3/4' />
                    <Skeleton className='h-3 w-1/3' />
                  </div>
                ))}
              </div>
            ) : workspaces.length === 0 ? (
              <div className='flex flex-col items-center justify-center p-8 text-center'>
                <Building2 className='mb-2 h-7 w-7 text-slate-300 dark:text-slate-600' />
                <p className='text-[12px] text-slate-500 dark:text-muted-foreground'>
                  No workspaces
                </p>
              </div>
            ) : (
              <ul className='divide-y divide-slate-100 dark:divide-border'>
                {workspaces.map((ws) => (
                  <WorkspaceListItem
                    key={ws.id}
                    ws={ws}
                    isCurrent={ws.id === currentWorkspaceId}
                    selected={!isCreating && !isCreatingPartner && selectedId === ws.id}
                    onClick={() => {
                      setSelectedId(ws.id)
                      setIsCreating(false)
                      setIsCreatingPartner(false)
                    }}
                  />
                ))}
              </ul>
            )}
          </div>
        </aside>

        <div
          className={cn(
            'relative flex-1 overflow-y-auto bg-slate-50 sm:block dark:bg-background',
            !showingDetail && 'hidden'
          )}
        >
          {showingDetail && (
            <button
              type='button'
              onClick={backToList}
              className='flex items-center gap-1.5 px-4 pt-4 text-[12px] font-medium text-slate-600 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan sm:hidden dark:text-muted-foreground dark:hover:text-foreground'
            >
              <ArrowLeft className='h-3.5 w-3.5' /> All workspaces
            </button>
          )}
          {isCreatingPartner ? (
            <NewPartnerWorkspacePanel onCancel={() => setIsCreatingPartner(false)} />
          ) : isCreating ? (
            <NewWorkspacePanel
              onSave={(body) => createMut.mutate(body)}
              onCancel={() => setIsCreating(false)}
              saving={createMut.isPending}
            />
          ) : selectedWs && isPartner(selectedWs) ? (
            <PartnerWorkspaceDetail ws={selectedWs} />
          ) : selectedWs ? (
            <WorkspaceDetail
              ws={selectedWs}
              isCurrent={selectedWs.id === currentWorkspaceId}
              isAdmin={isAdmin}
              onSwitch={() => switchMut.mutate(selectedWs.id)}
              onDelete={() => deleteMut.mutate(selectedWs.id)}
              onSave={(body) => updateMut.mutate({ id: selectedWs.id, body })}
              onSaveQuotas={(quotas) => updateMut.mutate({ id: selectedWs.id, body: { quotas } })}
              onSaveMail={(body) => updateMut.mutate({ id: selectedWs.id, body })}
              switching={switchMut.isPending}
              deleting={deleteMut.isPending}
              saving={updateMut.isPending}
            />
          ) : (
            <NoWorkspaceSelected isAdmin={isAdmin} onCreate={() => setIsCreating(true)} />
          )}
        </div>
      </div>
    </div>
  )
}
