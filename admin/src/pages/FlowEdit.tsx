import {
  AudienceConfirmPanel,
  type AudiencePreview,
  audienceConfirmFromError,
  ConfigChangeStrip,
  ConfigReadBack,
  CronBuilder,
  configBaseRevHeaders,
  describeFlow,
  isConfigStale,
  useConfigWatch
} from '@nivaro/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ArrowDown,
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  Clock,
  Code,
  Database,
  Download,
  GitBranch,
  Globe,
  History,
  Mail,
  MessageSquare,
  PencilLine,
  PlugZap,
  Plus,
  Radio,
  ScrollText,
  Settings2,
  Share2,
  Trash2,
  X,
  Zap
} from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { ConfigHistoryButton } from '@/components/config-history'
import { FlowRunsPanel } from '@/components/flow-runs-panel'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { SimpleSelect } from '@/components/ui/simple-select'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'

const NOTIFY_CATEGORY_OPTIONS = [
  { value: 'mentions', label: 'Mentions' },
  { value: 'workflow', label: 'Workflow & approvals' },
  { value: 'sla', label: 'SLA & escalations' },
  { value: 'watch', label: 'Field watches' },
  { value: 'alerts', label: 'Alerts' },
  { value: 'anomaly', label: 'Anomaly detections' },
  { value: 'reports', label: 'Reports' },
  { value: 'system', label: 'System & digests' },
  { value: 'other', label: 'Everything else' }
]

import { FlowDiagram } from '@/components/diagram/DiagramPanels'
import { DiagramTabs, type EditorView } from '@/components/diagram/DiagramTabs'
import { Textarea } from '@/components/ui/textarea'
import { UserCombobox } from '@/components/user-combobox'
import { api, exportFlow } from '@/lib/api'
import { useAuth } from '@/lib/auth'
import { useGoBack } from '@/lib/nav'
import { cn, formatNumber, formatRelative } from '@/lib/utils'
import { PartnerWorkspaceSelect } from '@/pages/partner-workspace/PartnerWorkspaceSelect'

// ─── Types ────────────────────────────────────────────────────────────────────

type FlowOperation = {
  id: string
  name: string
  key: string
  type: string
  position_x: number
  position_y: number
  options?: Record<string, unknown> | null
  resolve?: string | null
  reject?: string | null
}

type Flow = {
  id: string
  name: string
  description: string | null
  status: 'active' | 'inactive'
  trigger: string
  accountability: string | null
  trigger_options: Record<string, unknown> | null
  operations: FlowOperation[]
  updated_at: string
  next_run?: string | null
}

type TransformMapping = {
  from: string
  to: string
  operation: 'copy' | 'set' | 'template' | 'delete'
  value: string
}

// ─── Canvas constants ─────────────────────────────────────────────────────────

const TRIGGER_X = 60
const TRIGGER_Y = 100
const TRIGGER_W = 240
// Handle positions relative to trigger origin
const _TRIG_OUT_DX = TRIGGER_W
const TRIG_OUT_DY = 72

const OP_W = 220
// Handle positions relative to op node origin
const OP_IN_DX = 0
const OP_IN_DY = 40
const OP_RES_DX = OP_W + 10
const OP_RES_DY = 56
const OP_REJ_DX = OP_W + 10
const OP_REJ_DY = 74

const TRIGGER_H = 156 // approx rendered height
const OP_H = 80 // approx rendered height

const CANVAS_W = 3200
const CANVAS_H = 2000

// ─── Op type config ───────────────────────────────────────────────────────────

const OP_ICONS: Record<string, React.ElementType> = {
  condition: GitBranch,
  'exec-script': Code,
  log: ScrollText,
  mail: Mail,
  notification: Bell,
  webhook: Globe,
  transform: ArrowLeftRight,
  'run-flow': Zap,
  'external-api': PlugZap,
  'item-read': Database,
  'workflow-auto-sweep': GitBranch,
  'chat-post': MessageSquare,
  task: ClipboardCheck,
  'refresh-pages': Radio,
  'item-write': PencilLine,
  'partner-share': Share2
}

const OP_TYPE_CONFIG: Record<string, { cls: string; label: string; color: string }> = {
  condition: {
    cls: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-900/20 dark:text-amber-400 dark:border-amber-800',
    label: 'Condition',
    color: '#d97706'
  },
  'exec-script': {
    cls: 'bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-900/20 dark:text-violet-400 dark:border-violet-800',
    label: 'Script',
    color: '#7c3aed'
  },
  log: {
    cls: 'bg-slate-50 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700',
    label: 'Log',
    color: '#64748b'
  },
  mail: {
    cls: 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-900/20 dark:text-sky-400 dark:border-sky-800',
    label: 'Mail',
    color: '#0284c7'
  },
  notification: {
    cls: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-900/20 dark:text-emerald-400 dark:border-emerald-800',
    label: 'Notify',
    color: '#059669'
  },
  webhook: {
    cls: 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-900/20 dark:text-blue-400 dark:border-blue-800',
    label: 'Webhook',
    color: '#2563eb'
  },
  transform: {
    cls: 'bg-pink-50 text-pink-700 border-pink-200 dark:bg-pink-900/20 dark:text-pink-400 dark:border-pink-800',
    label: 'Transform',
    color: '#db2777'
  },
  'run-flow': {
    cls: 'bg-orange-50 text-orange-700 border-orange-200 dark:bg-orange-900/20 dark:text-orange-400 dark:border-orange-800',
    label: 'Run Flow',
    color: '#ea580c'
  },
  'external-api': {
    cls: 'bg-teal-50 text-teal-700 border-teal-200 dark:bg-teal-900/20 dark:text-teal-400 dark:border-teal-800',
    label: 'Ext API',
    color: '#0d9488'
  },
  'item-read': {
    cls: 'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-900/20 dark:text-indigo-400 dark:border-indigo-800',
    label: 'Read Item',
    color: '#4f46e5'
  },
  'workflow-auto-sweep': {
    cls: 'bg-cyan-50 text-cyan-700 border-cyan-200 dark:bg-cyan-900/20 dark:text-cyan-400 dark:border-cyan-800',
    label: 'Auto Sweep',
    color: '#0891b2'
  },
  'chat-post': {
    cls: 'bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200 dark:bg-fuchsia-900/20 dark:text-fuchsia-400 dark:border-fuchsia-800',
    label: 'Chat',
    color: '#c026d3'
  },
  task: {
    cls: 'bg-teal-50 text-teal-700 border-teal-200 dark:bg-teal-900/20 dark:text-teal-400 dark:border-teal-800',
    label: 'Task',
    color: '#0d9488'
  },
  'refresh-pages': {
    cls: 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-900/20 dark:text-sky-400 dark:border-sky-800',
    label: 'Tell open pages',
    color: '#0284c7'
  },
  'item-write': {
    cls: 'bg-lime-50 text-lime-700 border-lime-200 dark:bg-lime-900/20 dark:text-lime-400 dark:border-lime-800',
    label: 'Write',
    color: '#65a30d'
  },
  'partner-share': {
    cls: 'bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-900/20 dark:text-violet-400 dark:border-violet-800',
    label: 'Partner share',
    color: '#7c3aed'
  }
}

/** A JSON object option edited as text; the option updates only while the text parses. */
function JsonOptField({
  value,
  onChange,
  placeholder,
  rows = 4
}: {
  value: unknown
  onChange: (v: Record<string, unknown> | undefined) => void
  placeholder?: string
  rows?: number
}) {
  const [text, setText] = useState(() =>
    value && typeof value === 'object' ? JSON.stringify(value, null, 2) : ''
  )
  const [bad, setBad] = useState(false)
  return (
    <>
      <Textarea
        value={text}
        onChange={(e) => {
          setText(e.target.value)
          if (!e.target.value.trim()) {
            setBad(false)
            onChange(undefined)
            return
          }
          try {
            const v = JSON.parse(e.target.value)
            const ok = v && typeof v === 'object' && !Array.isArray(v)
            setBad(!ok)
            if (ok) onChange(v)
          } catch {
            setBad(true)
          }
        }}
        placeholder={placeholder}
        rows={rows}
        className='font-mono text-[13px]'
      />
      {bad && <p className='text-[11px] text-red-500'>Not a JSON object yet — not saved.</p>}
    </>
  )
}

function OpTypeBadge({ type }: { type: string }) {
  const cfg = OP_TYPE_CONFIG[type] ?? {
    cls: 'bg-slate-50 text-slate-600 border-slate-200',
    label: type
  }
  return (
    <span
      className={cn(
        'inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium',
        cfg.cls
      )}
    >
      {cfg.label}
    </span>
  )
}

// ─── Layout helpers ───────────────────────────────────────────────────────────

function autoLayout(operations: FlowOperation[]): Record<string, { x: number; y: number }> {
  const positions: Record<string, { x: number; y: number }> = {}
  if (!operations.length) return positions

  const opMap = new Map(operations.map((op) => [op.id, op]))
  const referencedIds = new Set(
    operations.flatMap((op) => [op.resolve, op.reject]).filter((id): id is string => id != null)
  )
  const root = operations.find((op) => !referencedIds.has(op.id))

  if (!root) {
    operations.forEach((op, i) => {
      positions[op.id] = { x: 340 + i * 300, y: 100 }
    })
    return positions
  }

  const visited = new Set<string>()
  const queue: Array<{ id: string; x: number; y: number }> = [{ id: root.id, x: 340, y: 100 }]
  while (queue.length) {
    const { id, x, y } = queue.shift()!
    if (visited.has(id)) continue
    visited.add(id)
    const op = opMap.get(id)
    if (!op) continue
    positions[id] = { x, y }
    if (op.resolve) queue.push({ id: op.resolve, x: x + 300, y })
    if (op.reject) queue.push({ id: op.reject, x: x + 300, y: y + 170 })
  }
  let ux = 340
  for (const op of operations) {
    if (!positions[op.id]) {
      positions[op.id] = { x: ux, y: 400 }
      ux += 300
    }
  }
  return positions
}

// Auto-detects curve axis from the dominant distance between endpoints
function bezierPath(x1: number, y1: number, x2: number, y2: number): string {
  const dx = Math.abs(x2 - x1)
  const dy = Math.abs(y2 - y1)
  if (dy > dx) {
    const cy = Math.max(60, dy * 0.5)
    return `M ${x1} ${y1} C ${x1} ${y1 + cy} ${x2} ${y2 - cy} ${x2} ${y2}`
  }
  const cx = Math.max(60, dx * 0.5)
  return `M ${x1} ${y1} C ${x1 + cx} ${y1} ${x2 - cx} ${y2} ${x2} ${y2}`
}

// ─── Shared form: multi-checkbox ──────────────────────────────────────────────

function MultiCheckbox({
  options,
  value,
  onChange
}: {
  options: { value: string; label: string }[]
  value: string[]
  onChange: (v: string[]) => void
}) {
  function toggle(v: string) {
    onChange(value.includes(v) ? value.filter((x) => x !== v) : [...value, v])
  }
  return (
    <div className='space-y-2'>
      {options.map((opt) => (
        <label key={opt.value} className='flex items-center gap-2 cursor-pointer'>
          <input
            type='checkbox'
            checked={value.includes(opt.value)}
            onChange={() => toggle(opt.value)}
            className='h-3.5 w-3.5 rounded border-slate-300 accent-nvr-cyan'
          />
          <span className='text-[13px] text-slate-700 dark:text-slate-300'>{opt.label}</span>
        </label>
      ))}
    </div>
  )
}

// ─── Event trigger editor ─────────────────────────────────────────────────────

const EVENT_TYPES = [
  { value: 'create', label: 'Create — item created' },
  { value: 'update', label: 'Update — item updated' },
  { value: 'delete', label: 'Delete — item deleted' },
  { value: 'login', label: 'Login — user authenticates' },
  { value: 'logout', label: 'Logout — user signs out' }
]

interface EventTriggerOptions {
  timing: 'before' | 'after'
  types: string[]
  collections: string[]
  return_payload: boolean
  /** Realtime round 3 #6 — also run on updates announced by procedures, imports, scripts. */
  outside_changes?: boolean
}

function EventTriggerEditor({
  options,
  onChange
}: {
  options: Partial<EventTriggerOptions>
  onChange: (o: EventTriggerOptions) => void
}) {
  const timing = options.timing ?? 'after'
  const types = options.types ?? []
  const collections = options.collections ?? []
  const returnPayload = options.return_payload ?? false
  const outsideChanges = options.outside_changes === true
  const hearsUpdate = types.length === 0 || types.includes('update')

  function set(patch: Partial<EventTriggerOptions>) {
    // Keep keys this editor does not show (concurrency, …) — a rebuilt object would drop them.
    onChange({
      ...(options as EventTriggerOptions),
      timing,
      types,
      collections,
      return_payload: returnPayload,
      ...patch
    })
  }

  const { data: colsData } = useQuery({
    queryKey: ['collections-list-for-flow'],
    queryFn: () =>
      api
        .get<{ data: Array<{ collection: string; name?: string }> }>('/collections')
        .then((r) => r.data.data),
    staleTime: 60_000
  })
  const collectionOptions = (colsData ?? []).map((c) => ({
    value: c.collection,
    label: (c as { collection: string; display_name?: string | null }).display_name ?? c.collection
  }))

  return (
    <div className='rounded-xl border border-slate-200 bg-white dark:bg-slate-900 dark:border-slate-700 p-5 space-y-4'>
      <div className='flex items-center gap-2'>
        <Zap className='h-4 w-4 text-violet-500' />
        <h2 className='text-[13px] font-semibold text-slate-900 dark:text-slate-100'>
          Event Trigger
        </h2>
      </div>
      <div className='space-y-1.5'>
        <Label>Timing</Label>
        <Select value={timing} onValueChange={(v) => set({ timing: v as 'before' | 'after' })}>
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value='before'>Before — synchronous, can modify payload</SelectItem>
            <SelectItem value='after'>After — async, post-save processing</SelectItem>
          </SelectContent>
        </Select>
        {timing === 'before' && (
          <p className='text-[11px] text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/20 rounded px-2 py-1.5 border border-amber-200 dark:border-amber-800'>
            Before hooks run synchronously. Use exec-script to validate or modify the payload.
          </p>
        )}
      </div>
      <div className='space-y-1.5'>
        <Label>Event Types</Label>
        <div className='rounded-lg border border-slate-200 dark:border-slate-700 p-3'>
          <MultiCheckbox options={EVENT_TYPES} value={types} onChange={(v) => set({ types: v })} />
        </div>
      </div>
      <div className='space-y-1.5'>
        <Label>Collections</Label>
        <p className='text-[11px] text-slate-400'>
          Leave all unchecked to apply to every collection.
        </p>
        {collectionOptions.length === 0 ? (
          <p className='text-[12px] text-slate-400'>No collections found.</p>
        ) : (
          <div className='rounded-lg border border-slate-200 dark:border-slate-700 p-3 max-h-40 overflow-y-auto'>
            <MultiCheckbox
              options={collectionOptions}
              value={collections}
              onChange={(v) => set({ collections: v })}
            />
          </div>
        )}
      </div>
      {timing === 'before' && (
        <div className='flex items-center justify-between rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2.5'>
          <div>
            <Label className='cursor-pointer'>Return Modified Payload</Label>
            <p className='text-[11px] text-slate-400'>
              Allow exec-script to return an altered payload back.
            </p>
          </div>
          <Switch checked={returnPayload} onCheckedChange={(v) => set({ return_payload: v })} />
        </div>
      )}
      {timing === 'after' && hearsUpdate && (
        <div className='flex items-center justify-between gap-3 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2.5'>
          <div>
            <Label className='cursor-pointer'>Also run on changes made outside the app</Label>
            <p className='text-[11px] text-slate-400 dark:text-slate-500'>
              Updates that procedures, imports or scripts announce. The run gets the record id and
              the changed field names, with no previous values and no person.
            </p>
          </div>
          <Switch checked={outsideChanges} onCheckedChange={(v) => set({ outside_changes: v })} />
        </div>
      )}
    </div>
  )
}

// ─── Webhook trigger editor ───────────────────────────────────────────────────

interface WebhookTriggerOptions {
  method: string
  async: boolean
  auth_type: 'none' | 'bearer' | 'hmac-sha256'
  secret: string
  return_response: boolean
  cors_origins: string
}

function WebhookTriggerEditor({
  flowId,
  options,
  onChange
}: {
  flowId: string
  options: Partial<WebhookTriggerOptions>
  onChange: (o: WebhookTriggerOptions) => void
}) {
  const method = options.method ?? '*'
  const isAsync = options.async ?? false
  const authType = options.auth_type ?? 'none'
  const secret = options.secret ?? ''
  const returnResponse = options.return_response ?? false
  const corsOrigins = options.cors_origins ?? ''

  function set(patch: Partial<WebhookTriggerOptions>) {
    onChange({
      method,
      async: isAsync,
      auth_type: authType,
      secret,
      return_response: returnResponse,
      cors_origins: corsOrigins,
      ...patch
    })
  }

  const webhookUrl = `${window.location.origin}/api/flows/webhook/${flowId}`

  return (
    <div className='rounded-xl border border-slate-200 bg-white dark:bg-slate-900 dark:border-slate-700 p-5 space-y-4'>
      <div className='flex items-center gap-2'>
        <Globe className='h-4 w-4 text-blue-500' />
        <h2 className='text-[13px] font-semibold text-slate-900 dark:text-slate-100'>
          Webhook Trigger
        </h2>
      </div>
      <div className='space-y-1.5'>
        <Label>Inbound URL</Label>
        <div className='flex items-center gap-2'>
          <Input
            readOnly
            value={webhookUrl}
            className='font-mono text-[12px] bg-slate-50 dark:bg-slate-800'
            onClick={(e) => (e.target as HTMLInputElement).select()}
          />
          <Button
            type='button'
            variant='outline'
            size='sm'
            className='shrink-0'
            onClick={() => {
              navigator.clipboard.writeText(webhookUrl)
              toast.success('Copied')
            }}
          >
            Copy
          </Button>
        </div>
      </div>
      <div className='space-y-1.5'>
        <Label>HTTP Method</Label>
        <Select value={method} onValueChange={(v) => set({ method: v })}>
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value='*'>Any method</SelectItem>
            <SelectItem value='GET'>GET</SelectItem>
            <SelectItem value='POST'>POST</SelectItem>
            <SelectItem value='PUT'>PUT</SelectItem>
            <SelectItem value='PATCH'>PATCH</SelectItem>
            <SelectItem value='DELETE'>DELETE</SelectItem>
          </SelectContent>
        </Select>
      </div>
      <div className='flex items-center justify-between rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2.5'>
        <div>
          <Label className='cursor-pointer'>Asynchronous</Label>
          <p className='text-[11px] text-slate-400'>
            Respond 202 immediately; flow runs in background.
          </p>
        </div>
        <Switch checked={isAsync} onCheckedChange={(v) => set({ async: v })} />
      </div>
      {!isAsync && (
        <div className='flex items-center justify-between rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2.5'>
          <div>
            <Label className='cursor-pointer'>Return Flow Output</Label>
            <p className='text-[11px] text-slate-400'>
              Include final flow data in the response body.
            </p>
          </div>
          <Switch checked={returnResponse} onCheckedChange={(v) => set({ return_response: v })} />
        </div>
      )}
      <div className='space-y-1.5'>
        <Label>Authentication</Label>
        <Select
          value={authType}
          onValueChange={(v) => set({ auth_type: v as WebhookTriggerOptions['auth_type'] })}
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value='none'>None</SelectItem>
            <SelectItem value='bearer'>Bearer Token</SelectItem>
            <SelectItem value='hmac-sha256'>HMAC-SHA256 Signature</SelectItem>
          </SelectContent>
        </Select>
        {authType !== 'none' && (
          <Input
            type='password'
            value={secret}
            onChange={(e) => set({ secret: e.target.value })}
            placeholder={authType === 'hmac-sha256' ? 'HMAC signing secret' : 'Bearer token value'}
            className='font-mono text-[13px]'
          />
        )}
      </div>
      <div className='space-y-1.5'>
        <Label>CORS Allowed Origins</Label>
        <Input
          value={corsOrigins}
          onChange={(e) => set({ cors_origins: e.target.value })}
          placeholder='* or https://example.com, https://app.com'
        />
      </div>
    </div>
  )
}

// ─── Manual trigger editor ────────────────────────────────────────────────────

interface ManualInputField {
  field: string
  label: string
  type: 'string' | 'number' | 'boolean'
  required: boolean
  default: string
}
interface ManualTriggerOptions {
  input_schema: ManualInputField[]
  confirm: boolean
}

function ManualTriggerEditor({
  options,
  onChange
}: {
  options: Partial<ManualTriggerOptions>
  onChange: (o: ManualTriggerOptions) => void
}) {
  const schema = options.input_schema ?? []
  const confirm = options.confirm ?? false

  function set(patch: Partial<ManualTriggerOptions>) {
    onChange({ input_schema: schema, confirm, ...patch })
  }
  function updateField(idx: number, patch: Partial<ManualInputField>) {
    set({ input_schema: schema.map((f, i) => (i === idx ? { ...f, ...patch } : f)) })
  }

  return (
    <div className='rounded-xl border border-slate-200 bg-white dark:bg-slate-900 dark:border-slate-700 p-5 space-y-4'>
      <div className='flex items-center gap-2'>
        <Settings2 className='h-4 w-4 text-orange-500' />
        <h2 className='text-[13px] font-semibold text-slate-900 dark:text-slate-100'>
          Manual Trigger
        </h2>
      </div>
      <div className='flex items-center justify-between rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2.5'>
        <div>
          <Label className='cursor-pointer'>Require Confirmation</Label>
          <p className='text-[11px] text-slate-400'>
            Show a confirm dialog before running from the UI.
          </p>
        </div>
        <Switch checked={confirm} onCheckedChange={(v) => set({ confirm: v })} />
      </div>
      <div className='space-y-2'>
        <div className='flex items-center justify-between'>
          <Label>Input Fields</Label>
          <Button
            type='button'
            variant='outline'
            size='sm'
            onClick={() =>
              set({
                input_schema: [
                  ...schema,
                  { field: '', label: '', type: 'string', required: false, default: '' }
                ]
              })
            }
            className='gap-1.5'
          >
            <Plus className='h-3.5 w-3.5' /> Add Field
          </Button>
        </div>
        {schema.length === 0 ? (
          <p className='text-[13px] text-slate-400 py-2'>
            No input fields — flow triggers with empty payload.
          </p>
        ) : (
          schema.map((field, idx) => (
            <div
              key={idx}
              className='rounded-lg border border-slate-200 dark:border-slate-700 p-3 space-y-2'
            >
              <div className='grid grid-cols-3 gap-2'>
                <div className='space-y-1'>
                  <span className='text-[10px] font-medium text-slate-500'>Field key</span>
                  <Input
                    value={field.field}
                    onChange={(e) => updateField(idx, { field: e.target.value })}
                    placeholder='my_field'
                    className='h-7 font-mono text-[12px]'
                  />
                </div>
                <div className='space-y-1'>
                  <span className='text-[10px] font-medium text-slate-500'>Label</span>
                  <Input
                    value={field.label}
                    onChange={(e) => updateField(idx, { label: e.target.value })}
                    placeholder='My Field'
                    className='h-7 text-[12px]'
                  />
                </div>
                <div className='space-y-1'>
                  <span className='text-[10px] font-medium text-slate-500'>Type</span>
                  <Select
                    value={field.type}
                    onValueChange={(v) => updateField(idx, { type: v as ManualInputField['type'] })}
                  >
                    <SelectTrigger className='h-7 text-[12px]'>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value='string'>String</SelectItem>
                      <SelectItem value='number'>Number</SelectItem>
                      <SelectItem value='boolean'>Boolean</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div className='flex items-center gap-3'>
                <label className='flex items-center gap-1.5 cursor-pointer shrink-0'>
                  <input
                    type='checkbox'
                    checked={field.required}
                    onChange={(e) => updateField(idx, { required: e.target.checked })}
                    className='h-3.5 w-3.5 accent-nvr-cyan'
                  />
                  <span className='text-[12px] text-slate-600 dark:text-slate-400'>Required</span>
                </label>
                <Input
                  value={field.default}
                  onChange={(e) => updateField(idx, { default: e.target.value })}
                  placeholder='Default value'
                  className='h-7 text-[12px] flex-1'
                />
                <button
                  type='button'
                  onClick={() => set({ input_schema: schema.filter((_, i) => i !== idx) })}
                  className='text-slate-400 hover:text-red-500 shrink-0'
                >
                  <Trash2 className='h-3.5 w-3.5' />
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  )
}

// ─── Cron editor ──────────────────────────────────────────────────────────────

const CRON_PRESETS = [
  { label: 'Every minute', expression: '* * * * *' },
  { label: 'Every 5 min', expression: '*/5 * * * *' },
  { label: 'Hourly', expression: '0 * * * *' },
  { label: 'Daily midnight', expression: '0 0 * * *' },
  { label: 'Daily 9am (UTC)', expression: '0 9 * * *' },
  { label: 'Weekdays 9am', expression: '0 9 * * 1-5' },
  { label: 'Weekly Monday', expression: '0 0 * * 1' }
]

function CronEditor({
  value,
  nextRun,
  onChange
}: {
  value: string
  nextRun?: string | null
  onChange: (expression: string) => void
}) {
  const parts = value.split(' ')
  const isValid = parts.length === 5 && parts.every((p) => p.length > 0)
  return (
    <div className='rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-5 space-y-4'>
      <div className='flex items-center gap-2'>
        <Clock className='h-4 w-4 text-slate-400' />
        <h2 className='text-[13px] font-semibold text-slate-900 dark:text-slate-100'>Schedule</h2>
      </div>
      <div>
        <p className='mb-2 text-[11px] font-medium text-slate-400'>Presets</p>
        <div className='flex flex-wrap gap-1.5'>
          {CRON_PRESETS.map((p) => (
            <button
              key={p.expression}
              type='button'
              onClick={() => onChange(p.expression)}
              className={cn(
                'rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors',
                value === p.expression
                  ? 'border-nvr-cyan/40 bg-nvr-cyan/10 text-nvr-cyan'
                  : 'border-slate-200 text-slate-600 hover:border-slate-300 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800'
              )}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>
      {/* Visual schedule builder (#376) */}
      <CronBuilder value={value} onChange={onChange} />
      <div className='space-y-1.5'>
        <Label htmlFor='cron-expression'>Cron Expression</Label>
        <div className='flex items-center gap-2'>
          <Input
            id='cron-expression'
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder='* * * * *'
            className={cn(
              'max-w-xs font-mono text-[13px]',
              value && !isValid ? 'border-red-300' : ''
            )}
            spellCheck={false}
          />
          {value && (
            <span className={cn('text-[11px]', isValid ? 'text-slate-400' : 'text-red-500')}>
              {isValid ? '✓ valid' : '✗ need 5 fields'}
            </span>
          )}
        </div>
        <p className='text-[11px] text-slate-400'>
          Format: <span className='font-mono'>minute hour day month weekday</span>
          {' · '}
          <a
            href='https://crontab.guru'
            target='_blank'
            rel='noreferrer'
            className='text-nvr-cyan hover:underline'
          >
            crontab.guru
          </a>
        </p>
      </div>
      {nextRun && (
        <div className='flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 dark:bg-emerald-900/20 dark:border-emerald-800 px-3 py-2'>
          <Clock className='h-3.5 w-3.5 shrink-0 text-emerald-600' />
          <span className='text-[11px] text-emerald-700 dark:text-emerald-400'>
            Next run: <span className='font-medium'>{new Date(nextRun).toLocaleString()}</span>
          </span>
        </div>
      )}
    </div>
  )
}

// ─── Edit Operation Dialog ────────────────────────────────────────────────────

const CONDITION_OPERATORS = [
  { value: 'eq', label: 'equals (==)' },
  { value: 'neq', label: 'not equals (!=)' },
  { value: 'gt', label: '> greater than' },
  { value: 'gte', label: '>= greater or equal' },
  { value: 'lt', label: '< less than' },
  { value: 'lte', label: '<= less or equal' },
  { value: 'contains', label: 'contains' },
  { value: 'startsWith', label: 'starts with' },
  { value: 'endsWith', label: 'ends with' },
  { value: 'in', label: 'in list (comma-separated)' },
  { value: 'notIn', label: 'not in list' },
  { value: 'exists', label: 'exists (not null)' },
  { value: 'notExists', label: 'not exists (null)' }
]

function EditOperationDialog({
  flowId,
  op,
  open,
  onOpenChange
}: {
  flowId: string
  op: FlowOperation
  open: boolean
  onOpenChange: (v: boolean) => void
}) {
  const queryClient = useQueryClient()
  const [opName, setOpName] = useState(op.name)
  const [optsState, setOptsState] = useState<Record<string, unknown>>(
    (op.options ?? {}) as Record<string, unknown>
  )

  function setOpt(key: string, value: unknown) {
    setOptsState((prev) => ({ ...prev, [key]: value }))
  }

  const mappings = (optsState.mappings as TransformMapping[]) ?? []
  const operator = (optsState.operator as string) ?? 'eq'
  const noValueOps = new Set(['exists', 'notExists'])

  const { data: flowsData } = useQuery({
    queryKey: ['flows-list-for-op'],
    queryFn: () =>
      api.get<{ data: Array<{ id: string; name: string }> }>('/flows').then((r) => r.data.data),
    enabled: op.type === 'run-flow',
    staleTime: 30_000
  })

  const { data: extApisData } = useQuery({
    queryKey: ['ext-apis-for-op'],
    queryFn: () =>
      api
        .get<{ data: Array<{ id: number; name: string }> }>('/external-apis')
        .then((r) => r.data.data),
    enabled: op.type === 'external-api',
    staleTime: 30_000
  })

  const { data: registeredOpsData } = useQuery({
    queryKey: ['flow-registered-ops'],
    queryFn: () =>
      api
        .get<{
          data: Array<{
            type: string
            label: string
            description?: string
            color?: string
            fields?: Array<{
              key: string
              label: string
              type: string
              options?: Array<{ value: string; label: string }>
              placeholder?: string
              required?: boolean
              description?: string
              defaultValue?: unknown
            }>
          }>
        }>('/flows/registered-operations')
        .then((r) => r.data.data),
    staleTime: 60_000
  })

  const registeredOpMeta = registeredOpsData?.find((o) => o.type === op.type)

  const [extApiEndpoints, setExtApiEndpoints] = useState<
    Array<{ id: number; name: string; method: string; path: string }>
  >([])
  const selectedExtApiId = optsState.api_id as number | undefined

  useEffect(() => {
    if (op.type !== 'external-api' || !selectedExtApiId) {
      setExtApiEndpoints([])
      return
    }
    api
      .get<{ data: Array<{ id: number; name: string; method: string; path: string }> }>(
        `/external-apis/${selectedExtApiId}/endpoints`
      )
      .then((r) => setExtApiEndpoints(r.data.data))
      .catch(() => setExtApiEndpoints([]))
  }, [selectedExtApiId, op.type])

  // #3080 — a mail / notification step on an active flow that reaches many people asks first.
  const [audienceAsk, setAudienceAsk] = useState<AudiencePreview | null>(null)
  const updateOp = useMutation({
    mutationFn: (body: {
      options: Record<string, unknown>
      name?: string
      confirm_audience?: boolean
    }) => api.patch(`/flows/${flowId}/operations/${op.id}`, body).then((r) => r.data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['flows', flowId] })
      setAudienceAsk(null)
      onOpenChange(false)
      toast.success('Operation updated')
    },
    onError: (err) => {
      const ask = audienceConfirmFromError(err)
      if (ask) {
        setAudienceAsk(ask)
        return
      }
      toast.error('Failed to update operation')
    }
  })

  // #3080 — Test send: this step's subject and body, to you only (never its recipients).
  const sendsToPeople = op.type === 'mail' || op.type === 'notification'
  const testSend = useMutation({
    mutationFn: () =>
      api
        .post<{ data: { channel: string; result: string } }>(
          `/flows/${flowId}/operations/test-send`,
          { type: op.type, name: opName || op.name, options: optsState }
        )
        .then((r) => r.data.data),
    onSuccess: (d) => toast.success(`Test sent to you only (${d.channel}: ${d.result})`),
    onError: (e: { response?: { data?: { error?: string } } }) =>
      toast.error(e?.response?.data?.error ?? 'Test send failed')
  })

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setAudienceAsk(null)
    updateOp.mutate({ options: optsState, name: opName || op.name })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='max-w-2xl max-h-[90vh] overflow-y-auto'>
        <DialogHeader>
          <DialogTitle className='flex items-center gap-2'>
            Edit Operation
            <span className='font-mono text-[13px] text-slate-500'>{op.key}</span>
            <OpTypeBadge type={op.type} />
          </DialogTitle>
        </DialogHeader>
        <form onSubmit={handleSubmit}>
          <DialogBody>
            <div className='space-y-4'>
              <div className='space-y-1.5'>
                <Label>Name</Label>
                <Input
                  value={opName}
                  onChange={(e) => setOpName(e.target.value)}
                  placeholder='Operation name'
                />
              </div>
              <div className='flex items-center justify-between rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2.5'>
                <div>
                  <Label className='cursor-pointer'>Asynchronous</Label>
                  <p className='text-[11px] text-slate-400'>
                    Fire and forget — chain continues down resolve path immediately without waiting
                    for this op to finish.
                  </p>
                </div>
                <Switch
                  checked={(optsState.async as boolean) ?? false}
                  onCheckedChange={(v) => setOpt('async', v)}
                />
              </div>
              {op.type === 'log' && (
                <>
                  <div className='space-y-1.5'>
                    <Label>Message</Label>
                    <Input
                      value={(optsState.message as string) ?? ''}
                      onChange={(e) => setOpt('message', e.target.value)}
                      placeholder='{{$trigger}} fired — {{collection}}'
                    />
                    <p className='text-[11px] text-slate-400'>
                      Supports {'{{variable}}'} templates.
                    </p>
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Log Level</Label>
                    <Select
                      value={(optsState.level as string) ?? 'info'}
                      onValueChange={(v) => setOpt('level', v)}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value='debug'>debug</SelectItem>
                        <SelectItem value='info'>info</SelectItem>
                        <SelectItem value='warn'>warn</SelectItem>
                        <SelectItem value='error'>error</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </>
              )}
              {op.type === 'condition' && (
                <>
                  <div className='rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-400'>
                    <strong>true</strong> → resolve path. <strong>false</strong> → reject path.
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Field Path</Label>
                    <Input
                      value={(optsState.field as string) ?? ''}
                      onChange={(e) => setOpt('field', e.target.value)}
                      placeholder='payload.status or $data.amount'
                      className='font-mono text-[13px]'
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Operator</Label>
                    <Select value={operator} onValueChange={(v) => setOpt('operator', v)}>
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {CONDITION_OPERATORS.map((o) => (
                          <SelectItem key={o.value} value={o.value}>
                            {o.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  {!noValueOps.has(operator) && (
                    <div className='space-y-1.5'>
                      <Label>Compare Value</Label>
                      <Input
                        value={(optsState.value as string) ?? ''}
                        onChange={(e) => setOpt('value', e.target.value)}
                        placeholder='e.g. active'
                      />
                    </div>
                  )}
                </>
              )}
              {op.type === 'exec-script' && (
                <>
                  <div className='rounded-lg border border-violet-200 dark:border-violet-800 bg-violet-50 dark:bg-violet-900/20 px-3 py-2 text-[11px] text-violet-700 dark:text-violet-400'>
                    <Code className='inline h-3 w-3 mr-1' />
                    Available: <code className='font-mono'>data</code> (flow data),{' '}
                    <code className='font-mono'>log</code> (logger). Return{' '}
                    <code className='font-mono'>data</code> to pass downstream. Runs isolated: no
                    network, timers, files or Node modules. Not available on cloud instances.
                  </div>
                  <div className='space-y-1.5'>
                    <Label>JavaScript Code</Label>
                    <Textarea
                      value={(optsState.code as string) ?? ''}
                      onChange={(e) => setOpt('code', e.target.value)}
                      className='font-mono text-[12px] resize-y'
                      rows={12}
                      spellCheck={false}
                      placeholder={`// Modify data and return it\ndata.computed = data.payload?.amount * 1.1;\nreturn data;`}
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Timeout (ms)</Label>
                    <Input
                      type='number'
                      value={(optsState.timeout_ms as number) ?? 5000}
                      onChange={(e) => setOpt('timeout_ms', Number(e.target.value))}
                      min={100}
                      max={30000}
                      className='w-32'
                    />
                  </div>
                </>
              )}
              {op.type === 'webhook' && (
                <>
                  <div className='space-y-1.5'>
                    <Label>
                      URL <span className='text-red-500'>*</span>
                    </Label>
                    <Input
                      value={(optsState.url as string) ?? ''}
                      onChange={(e) => setOpt('url', e.target.value)}
                      placeholder='https://example.com/webhook'
                    />
                    <p className='text-[11px] text-slate-400'>
                      Supports {'{{variable}}'} templates (values in the path or query are
                      URL-encoded). Private and internal addresses are refused.
                    </p>
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Method</Label>
                    <Select
                      value={(optsState.method as string) ?? 'POST'}
                      onValueChange={(v) => setOpt('method', v)}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => (
                          <SelectItem key={m} value={m}>
                            {m}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className='flex items-center justify-between rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2.5'>
                    <div>
                      <Label className='cursor-pointer'>Asynchronous</Label>
                      <p className='text-[11px] text-slate-400'>
                        Fire and forget; don't wait for response.
                      </p>
                    </div>
                    <Switch
                      checked={(optsState.async as boolean) ?? false}
                      onCheckedChange={(v) => setOpt('async', v)}
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Additional Headers (JSON)</Label>
                    <Textarea
                      defaultValue={
                        typeof optsState.headers === 'object'
                          ? JSON.stringify(optsState.headers, null, 2)
                          : ((optsState.headers as string) ?? '{}')
                      }
                      onChange={(e) => {
                        try {
                          setOpt('headers', JSON.parse(e.target.value))
                        } catch {
                          /* allow typing */
                        }
                      }}
                      className='font-mono text-[12px] resize-y'
                      rows={3}
                      spellCheck={false}
                    />
                  </div>
                </>
              )}
              {op.type === 'mail' && (
                <>
                  <div className='rounded-lg border border-sky-200 dark:border-sky-800 bg-sky-50 dark:bg-sky-900/20 px-3 py-2 text-[11px] text-sky-700 dark:text-sky-400'>
                    <Mail className='inline h-3 w-3 mr-1' />
                    Supports <code className='font-mono'>{'{{variable}}'}</code> templates. Requires
                    SMTP in Settings.
                  </div>
                  <div className='space-y-1.5'>
                    <Label>
                      To <span className='text-red-500'>*</span>
                    </Label>
                    <Input
                      value={(optsState.to as string) ?? ''}
                      onChange={(e) => setOpt('to', e.target.value)}
                      placeholder='user@example.com or {{$data.email}}'
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>From (override)</Label>
                    <Input
                      value={(optsState.from as string) ?? ''}
                      onChange={(e) => setOpt('from', e.target.value)}
                      placeholder='Leave blank to use MAIL_FROM setting'
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Subject</Label>
                    <Input
                      value={(optsState.subject as string) ?? ''}
                      onChange={(e) => setOpt('subject', e.target.value)}
                      placeholder='New item {{$trigger}}d in {{$collection}}'
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Body (HTML)</Label>
                    <Textarea
                      value={(optsState.body as string) ?? ''}
                      onChange={(e) => setOpt('body', e.target.value)}
                      className='font-mono text-[12px] resize-y'
                      rows={8}
                      spellCheck={false}
                      placeholder='<p>Hello {{name}}</p>'
                    />
                    <p className='text-[11px] text-slate-400'>
                      Values are HTML-escaped. Write {'{{ field | raw }}'} for a field that already
                      holds trusted HTML.
                    </p>
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Notification category</Label>
                    <Select
                      value={(optsState.category as string) || '__auto__'}
                      onValueChange={(v) => setOpt('category', v === '__auto__' ? '' : v)}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value='__auto__'>Auto — detect from the subject</SelectItem>
                        {NOTIFY_CATEGORY_OPTIONS.map((c) => (
                          <SelectItem key={c.value} value={c.value}>
                            {c.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <p className='text-[11px] text-slate-400'>
                      Which row of each recipient's Profile → Notification rules governs this send.
                      Subjects with no recognisable keyword land in "Everything else" unless set
                      here.
                    </p>
                  </div>
                  <div className='flex items-center justify-between gap-3 rounded-lg border border-slate-200 px-3 py-2 dark:border-border'>
                    <div>
                      <p className='text-[12.5px] font-medium'>One email per recipient</p>
                      <p className='text-[11px] text-slate-400'>
                        Splits the To list: each person gets their own copy, with links that open in
                        the app they use and a "you're getting this because…" footer that names
                        their reason (owner of the state, creator, contact).
                      </p>
                    </div>
                    <Switch
                      checked={optsState.split === true}
                      onCheckedChange={(v) => setOpt('split', v)}
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Why-me line (optional)</Label>
                    <Input
                      value={(optsState.why as string) ?? ''}
                      onChange={(e) => setOpt('why', e.target.value)}
                      placeholder='you own {{to_state.label}} for this record'
                    />
                    <p className='text-[11px] text-slate-400'>
                      Finishes "You're getting this because …" in the footer. Templates allowed.
                      Leave blank on a split send to use the trigger's per-recipient reasons.
                    </p>
                  </div>
                </>
              )}
              {op.type === 'workflow-auto-sweep' && (
                <>
                  <div className='rounded-lg border border-cyan-200 dark:border-cyan-800 bg-cyan-50 dark:bg-cyan-900/20 px-3 py-2 text-[11px] text-cyan-700 dark:text-cyan-400'>
                    <GitBranch className='inline h-3 w-3 mr-1' />
                    Re-evaluates every automatic (auto_trigger) transition for the open workflow
                    instances of a collection. Pair with the Staged Import Completed trigger so a
                    raw-SQL import (which fires no record hooks) still advances records whose
                    conditions now pass. Result lands under the result key as{' '}
                    <code className='font-mono'>{'{evaluated, transitioned, items}'}</code>.
                  </div>
                  <div className='space-y-1.5'>
                    <Label>
                      Collection <span className='text-red-500'>*</span>
                    </Label>
                    <Input
                      value={(optsState.collection as string) ?? ''}
                      onChange={(e) => setOpt('collection', e.target.value)}
                      placeholder='workflows'
                      className='font-mono text-[13px]'
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>
                      Only instances in these states (comma-separated keys, blank = all open)
                    </Label>
                    <Input
                      value={(optsState.states as string) ?? ''}
                      onChange={(e) => setOpt('states', e.target.value)}
                      placeholder='started, waiting_on_po'
                      className='font-mono text-[13px]'
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>
                      Only these record ids (template or comma list, blank = scan the collection)
                    </Label>
                    <Input
                      value={(optsState.items as string) ?? ''}
                      onChange={(e) => setOpt('items', e.target.value)}
                      placeholder='{{po_linked.workflow_ids}}'
                      className='font-mono text-[13px]'
                    />
                    <p className='text-[11px] text-slate-500 dark:text-slate-400'>
                      Scopes the sweep to ids an earlier op produced — a post-import flow should
                      evaluate only the records the import touched. An empty resolved list evaluates
                      nothing; it never falls back to the full scan.
                    </p>
                  </div>
                  <label className='flex items-start gap-2 text-[12px]'>
                    <input
                      type='checkbox'
                      className='mt-0.5'
                      checked={
                        optsState.recalc_rollups === undefined || optsState.recalc_rollups === null
                          ? Boolean((optsState.items as string) ?? '')
                          : Boolean(optsState.recalc_rollups)
                      }
                      onChange={(e) => setOpt('recalc_rollups', e.target.checked)}
                    />
                    <span>
                      Recompute stored rollups on the swept records first
                      <span className='block text-[11px] text-slate-500 dark:text-slate-400'>
                        A raw-SQL import leaves every stored rollup on the records it touched stale
                        (e.g. a PO-amount sum). Defaults on when the sweep is scoped by ids, off for
                        a full scan.
                      </span>
                    </span>
                  </label>
                  <div className='grid grid-cols-2 gap-3'>
                    <div className='space-y-1.5'>
                      <Label>Max instances</Label>
                      <Input
                        type='number'
                        value={(optsState.limit as number) ?? 5000}
                        onChange={(e) => setOpt('limit', Number(e.target.value) || 5000)}
                        className='font-mono text-[13px]'
                      />
                    </div>
                    <div className='space-y-1.5'>
                      <Label>Result key</Label>
                      <Input
                        value={(optsState.result_key as string) ?? ''}
                        onChange={(e) => setOpt('result_key', e.target.value)}
                        placeholder='auto_sweep'
                        className='font-mono text-[13px]'
                      />
                    </div>
                  </div>
                </>
              )}
              {op.type === 'chat-post' && (
                <>
                  <div className='rounded-lg border border-fuchsia-200 dark:border-fuchsia-800 bg-fuchsia-50 dark:bg-fuchsia-900/20 px-3 py-2 text-[11px] text-fuchsia-800 dark:text-fuchsia-300'>
                    <MessageSquare className='inline h-3 w-3 mr-1' />
                    Posts a message into a channel (<code className='font-mono'>ch:ops</code>),
                    General (<code className='font-mono'>global</code>) or a record's room (
                    <code className='font-mono'>{'wf:{{friendly_id}}'}</code>). It is sent as the
                    chat assistant when one is configured, otherwise as Nivaro. Direct messages are
                    not allowed.
                  </div>
                  <div className='space-y-1.5'>
                    <Label>
                      Room <span className='text-red-500'>*</span>
                    </Label>
                    <Input
                      value={(optsState.room as string) ?? ''}
                      onChange={(e) => setOpt('room', e.target.value)}
                      placeholder='ch:ops'
                      className='font-mono text-[13px]'
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>
                      Message <span className='text-red-500'>*</span>
                    </Label>
                    <Textarea
                      value={(optsState.message as string) ?? ''}
                      onChange={(e) => setOpt('message', e.target.value)}
                      placeholder='{{friendly_id}} moved to {{to_state.label}}'
                      rows={4}
                      className='font-mono text-[13px]'
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Result key</Label>
                    <Input
                      value={(optsState.result_key as string) ?? ''}
                      onChange={(e) => setOpt('result_key', e.target.value)}
                      placeholder='chat'
                      className='font-mono text-[13px]'
                    />
                  </div>
                </>
              )}
              {op.type === 'item-write' && (
                <>
                  <div className='rounded-lg border border-lime-200 bg-lime-50 px-3 py-2 text-[11px] text-lime-800 dark:border-lime-800 dark:bg-lime-900/20 dark:text-lime-300'>
                    <PencilLine className='mr-1 inline h-3 w-3' />
                    Updates or creates records through the normal record rules (permissions,
                    validation, hooks, history). It runs as whoever triggered the flow — the tester
                    runs it as you. When nobody triggers it (a webhook, a schedule, a system event)
                    it runs only as the Run as user below, and refuses without one. Updates take
                    record ids (<code className='font-mono'>{'{{keys}}'}</code> on an event flow) or
                    a filter, at most 200 records.
                  </div>
                  <div className='grid grid-cols-2 gap-3'>
                    <div className='space-y-1.5'>
                      <Label>Mode</Label>
                      <SimpleSelect
                        value={(optsState.mode as string) || 'update'}
                        onChange={(v) => setOpt('mode', v)}
                        options={[
                          { value: 'update', label: 'Update records' },
                          { value: 'create', label: 'Create a record' }
                        ]}
                      />
                    </div>
                    <div className='space-y-1.5'>
                      <Label>
                        Collection <span className='text-red-500'>*</span>
                      </Label>
                      <Input
                        value={(optsState.collection as string) ?? ''}
                        onChange={(e) => setOpt('collection', e.target.value)}
                        placeholder='orders'
                        className='font-mono text-[13px]'
                      />
                    </div>
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Run as (when nobody triggers it)</Label>
                    <UserCombobox
                      value={(optsState.run_as as string) || null}
                      onChange={(v) => setOpt('run_as', v ?? undefined)}
                      placeholder='Nobody — refuse to run'
                      noneLabel='Nobody — refuse to run'
                    />
                    <p className='text-[11px] text-slate-400'>
                      Never the flow's author by default: an anonymous webhook must not write with
                      an administrator's rights.
                    </p>
                  </div>
                  {(optsState.mode as string) !== 'create' && (
                    <>
                      <div className='space-y-1.5'>
                        <Label>Record ids</Label>
                        <Input
                          value={(optsState.ids as string) ?? ''}
                          onChange={(e) => setOpt('ids', e.target.value)}
                          placeholder='{{keys}} or 12,15,19'
                          className='font-mono text-[13px]'
                        />
                      </div>
                      <div className='space-y-1.5'>
                        <Label>…or a filter (used when no ids)</Label>
                        <JsonOptField
                          value={optsState.filter}
                          onChange={(v) => setOpt('filter', v)}
                          placeholder='{"status": {"_eq": "Open"}}'
                        />
                      </div>
                    </>
                  )}
                  <div className='space-y-1.5'>
                    <Label>
                      Fields to write <span className='text-red-500'>*</span>
                    </Label>
                    <JsonOptField
                      value={optsState.data}
                      onChange={(v) => setOpt('data', v)}
                      placeholder='{"status": "Closed"}'
                    />
                  </div>
                </>
              )}
              {op.type === 'task' && (
                <>
                  <div className='rounded-lg border border-teal-200 bg-teal-50 px-3 py-2 text-[11px] text-teal-800 dark:border-teal-800 dark:bg-teal-900/20 dark:text-teal-300'>
                    <ClipboardCheck className='mr-1 inline h-3 w-3' />
                    Creates a task on a record. Assign it to a person (their id or email, e.g.{' '}
                    <code className='font-mono'>{'{{record.creator.email}}'}</code>), to everyone
                    who owns the record's current state (one task each), or to a team. The person
                    who triggered the flow is recorded as the one who asked for it.
                  </div>
                  <div className='grid grid-cols-2 gap-3'>
                    <div className='space-y-1.5'>
                      <Label>
                        Collection <span className='text-red-500'>*</span>
                      </Label>
                      <Input
                        value={(optsState.collection as string) ?? ''}
                        onChange={(e) => setOpt('collection', e.target.value)}
                        placeholder='{{collection}}'
                        className='font-mono text-[13px]'
                      />
                    </div>
                    <div className='space-y-1.5'>
                      <Label>
                        Record id <span className='text-red-500'>*</span>
                      </Label>
                      <Input
                        value={(optsState.item as string) ?? ''}
                        onChange={(e) => setOpt('item', e.target.value)}
                        placeholder='{{item}}'
                        className='font-mono text-[13px]'
                      />
                    </div>
                  </div>
                  <div className='space-y-1.5'>
                    <Label>
                      Title <span className='text-red-500'>*</span>
                    </Label>
                    <Input
                      value={(optsState.title as string) ?? ''}
                      onChange={(e) => setOpt('title', e.target.value)}
                      placeholder='Enter the REQ IDs for {{friendly_id}}'
                      className='font-mono text-[13px]'
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Details</Label>
                    <Textarea
                      value={(optsState.description as string) ?? ''}
                      onChange={(e) => setOpt('description', e.target.value)}
                      rows={3}
                      className='font-mono text-[13px]'
                    />
                  </div>
                  <div className='flex items-center justify-between rounded-lg border border-slate-200 px-3 py-2 dark:border-border'>
                    <div>
                      <p className='text-[13px] font-medium'>Assign to the current owners</p>
                      <p className='text-[11px] text-muted-foreground'>
                        One task for each person who owns the record's state right now.
                      </p>
                    </div>
                    <Switch
                      checked={optsState.assign_to_owners === true}
                      onCheckedChange={(v) => setOpt('assign_to_owners', v)}
                    />
                  </div>
                  {optsState.assign_to_owners !== true && (
                    <div className='grid grid-cols-2 gap-3'>
                      <div className='space-y-1.5'>
                        <Label>Assignee (id or email)</Label>
                        <Input
                          value={(optsState.assignee as string) ?? ''}
                          onChange={(e) => setOpt('assignee', e.target.value)}
                          placeholder='{{record.creator.email}}'
                          className='font-mono text-[13px]'
                        />
                      </div>
                      <div className='space-y-1.5'>
                        <Label>Or a team (id)</Label>
                        <Input
                          value={(optsState.team_id as string) ?? ''}
                          onChange={(e) => setOpt('team_id', e.target.value)}
                          placeholder='3'
                          className='font-mono text-[13px]'
                        />
                      </div>
                    </div>
                  )}
                  <div className='grid grid-cols-2 gap-3'>
                    <div className='space-y-1.5'>
                      <Label>Due in (days)</Label>
                      <Input
                        value={(optsState.due_in_days as string) ?? ''}
                        onChange={(e) => setOpt('due_in_days', e.target.value)}
                        placeholder='3'
                        className='font-mono text-[13px]'
                      />
                    </div>
                    <div className='space-y-1.5'>
                      <Label>Priority</Label>
                      <Input
                        value={(optsState.priority as string) ?? ''}
                        onChange={(e) => setOpt('priority', e.target.value)}
                        placeholder='normal | urgent | low'
                        className='font-mono text-[13px]'
                      />
                    </div>
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Closes itself when (JSON, optional)</Label>
                    <Textarea
                      value={
                        typeof optsState.done_when === 'string'
                          ? (optsState.done_when as string)
                          : optsState.done_when
                            ? JSON.stringify(optsState.done_when)
                            : ''
                      }
                      onChange={(e) => {
                        const v = e.target.value
                        try {
                          setOpt('done_when', v.trim() ? JSON.parse(v) : null)
                        } catch {
                          setOpt('done_when', v)
                        }
                      }}
                      placeholder='[{"field": "requisition_id", "op": "nnull"}]'
                      rows={2}
                      className='font-mono text-[13px]'
                    />
                  </div>
                </>
              )}
              {op.type === 'refresh-pages' && (
                <>
                  <div className='rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-[11px] text-sky-800 dark:border-sky-800 dark:bg-sky-900/20 dark:text-sky-300'>
                    <Radio className='mr-1 inline h-3 w-3' />
                    Tells every open page that records changed, so forms, lists and queues refresh.
                    Use it after a step wrote records the normal way does not announce (a stored
                    procedure, a partner call). Only the collection, the ids and the field names are
                    sent — never values; each page re-reads through its own access.
                  </div>
                  <div className='space-y-1.5'>
                    <Label>
                      Collection <span className='text-red-500'>*</span>
                    </Label>
                    <Input
                      value={(optsState.collection as string) ?? ''}
                      onChange={(e) => setOpt('collection', e.target.value)}
                      placeholder='requisitions'
                      className='font-mono text-[13px]'
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Record ids</Label>
                    <Input
                      value={(optsState.items as string) ?? ''}
                      onChange={(e) => setOpt('items', e.target.value)}
                      placeholder='{{id}}  or  12, 13, 14  (blank = some records changed)'
                      className='font-mono text-[13px]'
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Changed fields</Label>
                    <Input
                      value={(optsState.changed_fields as string) ?? ''}
                      onChange={(e) => setOpt('changed_fields', e.target.value)}
                      placeholder='status, amount  (blank = anything)'
                      className='font-mono text-[13px]'
                    />
                  </div>
                </>
              )}
              {op.type === 'partner-share' && (
                <>
                  <div className='rounded-lg border border-violet-200 bg-violet-50 px-3 py-2 text-[11px] text-violet-800 dark:border-violet-800 dark:bg-violet-900/20 dark:text-violet-300'>
                    <Share2 className='mr-1 inline h-3 w-3' />
                    Shares a record with a partner organisation, or takes a flow's share back.
                    Shares made here are marked as made by a flow and only a flow removes them;
                    access from a record's sharing field is never touched.
                  </div>
                  <div
                    className={cn(
                      'grid gap-3',
                      (optsState.action as string) !== 'unshare' && 'grid-cols-2'
                    )}
                  >
                    <div className='space-y-1.5'>
                      <Label>Action</Label>
                      <SimpleSelect
                        value={(optsState.action as string) || 'share'}
                        onChange={(v) => setOpt('action', v)}
                        options={[
                          { value: 'share', label: 'Share' },
                          { value: 'unshare', label: 'Stop sharing' }
                        ]}
                      />
                    </div>
                    {(optsState.action as string) !== 'unshare' && (
                      <div className='space-y-1.5'>
                        <Label>Partner may</Label>
                        <SimpleSelect
                          value={(optsState.may as string) || 'read'}
                          onChange={(v) => setOpt('may', v)}
                          options={[
                            { value: 'read', label: 'Read' },
                            { value: 'reply', label: 'Read and reply' },
                            { value: 'edit', label: 'Read, reply and edit' }
                          ]}
                        />
                      </div>
                    )}
                  </div>
                  <div className='space-y-1.5'>
                    <Label>
                      Collection <span className='text-red-500'>*</span>
                    </Label>
                    <Input
                      value={(optsState.collection as string) ?? ''}
                      onChange={(e) => setOpt('collection', e.target.value)}
                      placeholder='requests'
                      className='font-mono text-[13px]'
                    />
                  </div>
                  <div className='grid grid-cols-2 gap-3'>
                    <div className='space-y-1.5'>
                      <Label>
                        Record id <span className='text-red-500'>*</span>
                      </Label>
                      <Input
                        value={(optsState.item as string) ?? ''}
                        onChange={(e) => setOpt('item', e.target.value)}
                        placeholder='{{keys}}'
                        className='font-mono text-[13px]'
                      />
                    </div>
                    <div className='space-y-1.5'>
                      <Label>
                        Organisation record <span className='text-red-500'>*</span>
                      </Label>
                      <Input
                        value={(optsState.org_item as string) ?? ''}
                        onChange={(e) => setOpt('org_item', e.target.value)}
                        placeholder='{{record.organisation}}'
                        className='font-mono text-[13px]'
                      />
                    </div>
                  </div>
                  <p className='-mt-1 text-[11px] text-slate-500 dark:text-muted-foreground'>
                    The organisation record is the id of its row in the workspace's organisation
                    collection (the value a sharing field holds).
                  </p>
                  <div className='space-y-1.5'>
                    <Label>Partner workspace</Label>
                    <PartnerWorkspaceSelect
                      value={(optsState.workspace as string) ?? ''}
                      onChange={(v) => setOpt('workspace', v)}
                    />
                    <p className='text-[11px] text-slate-500 dark:text-muted-foreground'>
                      Pick one only when two partner workspaces use the same organisation
                      collection.
                    </p>
                  </div>
                </>
              )}
              {op.type === 'item-read' && (
                <>
                  <div className='rounded-lg border border-indigo-200 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-900/20 px-3 py-2 text-[11px] text-indigo-700 dark:text-indigo-400'>
                    <Database className='inline h-3 w-3 mr-1' />
                    Reads one record and merges it into flow data under the result key. Dotted
                    fields (e.g. <code className='font-mono'>creator.email</code>) resolve through
                    M2O relations and land as flat keys — reference them downstream as{' '}
                    <code className='font-mono'>{'{{record.creator.email}}'}</code>.
                  </div>
                  <div className='space-y-1.5'>
                    <Label>
                      Collection <span className='text-red-500'>*</span>
                    </Label>
                    <Input
                      value={(optsState.collection as string) ?? ''}
                      onChange={(e) => setOpt('collection', e.target.value)}
                      placeholder='{{collection}} or a fixed name'
                      className='font-mono text-[13px]'
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>
                      Record ID <span className='text-red-500'>*</span>
                    </Label>
                    <Input
                      value={(optsState.id as string) ?? ''}
                      onChange={(e) => setOpt('id', e.target.value)}
                      placeholder='{{item}}'
                      className='font-mono text-[13px]'
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Relation fields (comma-separated dotted paths)</Label>
                    <Input
                      value={
                        Array.isArray(optsState.fields)
                          ? (optsState.fields as string[]).join(', ')
                          : ''
                      }
                      onChange={(e) =>
                        setOpt(
                          'fields',
                          e.target.value
                            .split(',')
                            .map((v) => v.trim())
                            .filter(Boolean)
                        )
                      }
                      placeholder='creator.email, additional_contact.email'
                      className='font-mono text-[13px]'
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Result key</Label>
                    <Input
                      value={(optsState.result_key as string) ?? ''}
                      onChange={(e) => setOpt('result_key', e.target.value)}
                      placeholder='record'
                      className='font-mono text-[13px]'
                    />
                  </div>
                  {!!optsState.filter && (
                    <div className='flex items-start justify-between gap-3'>
                      <div className='space-y-0.5'>
                        <Label>No match ends the run quietly</Label>
                        <p className='text-[11px] text-muted-foreground'>
                          When no record matches the filter, stop here like a condition that did not
                          match, instead of logging a failed run.
                        </p>
                      </div>
                      <Switch
                        checked={optsState.no_match === 'stop'}
                        onCheckedChange={(v) => setOpt('no_match', v ? 'stop' : undefined)}
                      />
                    </div>
                  )}
                </>
              )}
              {op.type === 'notification' && (
                <>
                  <div className='rounded-lg border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-900/20 px-3 py-2 text-[11px] text-emerald-700 dark:text-emerald-400'>
                    <Bell className='inline h-3 w-3 mr-1' />
                    Sends an in-app notification through the recipient's notification rules (bell,
                    live socket update, browser push). Supports{' '}
                    <code className='font-mono'>{'{{variable}}'}</code> templates.
                  </div>
                  <div className='space-y-1.5'>
                    <Label>
                      Recipient (User ID) <span className='text-red-500'>*</span>
                    </Label>
                    <Input
                      value={(optsState.recipient as string) ?? ''}
                      onChange={(e) => setOpt('recipient', e.target.value)}
                      placeholder='User UUID or {{$data.user_id}}'
                      className='font-mono text-[13px]'
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Subject</Label>
                    <Input
                      value={(optsState.subject as string) ?? ''}
                      onChange={(e) => setOpt('subject', e.target.value)}
                      placeholder='Item {{$trigger}}d'
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Message</Label>
                    <Textarea
                      value={(optsState.message as string) ?? ''}
                      onChange={(e) => setOpt('message', e.target.value)}
                      rows={3}
                      placeholder='Item {{id}} was updated by {{user}}.'
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Notification category</Label>
                    <Select
                      value={(optsState.category as string) || '__auto__'}
                      onValueChange={(v) => setOpt('category', v === '__auto__' ? '' : v)}
                    >
                      <SelectTrigger>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value='__auto__'>Auto — detect from the subject</SelectItem>
                        {NOTIFY_CATEGORY_OPTIONS.map((c) => (
                          <SelectItem key={c.value} value={c.value}>
                            {c.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <p className='text-[11px] text-slate-400'>
                      Which row of each recipient's Profile → Notification rules governs this send.
                      Subjects with no recognisable keyword land in "Everything else" unless set
                      here.
                    </p>
                  </div>
                  <div className='flex items-start gap-2'>
                    <Switch
                      id='op-always-inbox'
                      checked={optsState.always_inbox !== false}
                      onCheckedChange={(v) => setOpt('always_inbox', v)}
                    />
                    <Label htmlFor='op-always-inbox' className='cursor-pointer'>
                      Always land in the inbox
                      <span className='block text-[11px] font-normal text-slate-400'>
                        On: record mutes and "already viewing the record" never swallow it. Off:
                        those suppressions apply like any other notification. The recipient's In-app
                        / Push toggles for the category apply either way.
                      </span>
                    </Label>
                  </div>
                  <div className='flex items-start gap-2'>
                    <Switch
                      id='op-ack-required'
                      checked={optsState.ack_required === true}
                      onCheckedChange={(v) => setOpt('ack_required', v)}
                    />
                    <Label htmlFor='op-ack-required' className='cursor-pointer'>
                      Needs acknowledgement
                      <span className='block text-[11px] font-normal text-slate-400'>
                        The recipient sees Acknowledge on it; it stays pinned in their bell until
                        they do, and escalates to their manager after a day.
                      </span>
                    </Label>
                  </div>
                </>
              )}
              {op.type === 'transform' && (
                <>
                  <p className='text-[11px] text-slate-400'>
                    Map, set, template-render, or delete fields. Applied in order.
                  </p>
                  <div className='space-y-2'>
                    {mappings.map((m, idx) => (
                      <div
                        key={idx}
                        className='rounded-lg border border-slate-200 dark:border-slate-700 p-2.5 space-y-2'
                      >
                        <div className='grid grid-cols-[1fr_130px] gap-2'>
                          <div className='space-y-1'>
                            <span className='text-[10px] text-slate-400'>
                              {m.operation === 'delete' ? 'Path to delete' : 'Source / from'}
                            </span>
                            <Input
                              value={m.from}
                              onChange={(e) => {
                                const n = [...mappings]
                                n[idx] = { ...m, from: e.target.value }
                                setOpt('mappings', n)
                              }}
                              placeholder='payload.status'
                              className='font-mono text-[12px] h-7'
                            />
                          </div>
                          <div className='space-y-1'>
                            <span className='text-[10px] text-slate-400'>Operation</span>
                            <Select
                              value={m.operation}
                              onValueChange={(v) => {
                                const n = [...mappings]
                                n[idx] = { ...m, operation: v as TransformMapping['operation'] }
                                setOpt('mappings', n)
                              }}
                            >
                              <SelectTrigger className='h-7 text-[12px]'>
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value='copy'>→ copy to</SelectItem>
                                <SelectItem value='set'>→ set value</SelectItem>
                                <SelectItem value='template'>→ template</SelectItem>
                                <SelectItem value='delete'>delete</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                        </div>
                        {m.operation !== 'delete' && (
                          <div className='space-y-1'>
                            <span className='text-[10px] text-slate-400'>
                              {m.operation === 'copy'
                                ? 'Target path'
                                : m.operation === 'template'
                                  ? 'Template ({{var}} syntax)'
                                  : 'Value to set'}
                            </span>
                            <div className='flex items-center gap-2'>
                              <Input
                                value={m.operation === 'copy' ? m.to : m.value}
                                onChange={(e) => {
                                  const n = [...mappings]
                                  n[idx] =
                                    m.operation === 'copy'
                                      ? { ...m, to: e.target.value }
                                      : { ...m, value: e.target.value, to: m.from }
                                  setOpt('mappings', n)
                                }}
                                className='font-mono text-[12px] h-7 flex-1'
                              />
                              <button
                                type='button'
                                onClick={() =>
                                  setOpt(
                                    'mappings',
                                    mappings.filter((_, i) => i !== idx)
                                  )
                                }
                                className='text-slate-400 hover:text-red-500 shrink-0'
                              >
                                <Trash2 className='h-3.5 w-3.5' />
                              </button>
                            </div>
                          </div>
                        )}
                        {m.operation === 'delete' && (
                          <div className='flex justify-end'>
                            <button
                              type='button'
                              onClick={() =>
                                setOpt(
                                  'mappings',
                                  mappings.filter((_, i) => i !== idx)
                                )
                              }
                              className='text-slate-400 hover:text-red-500'
                            >
                              <Trash2 className='h-3.5 w-3.5' />
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                    <button
                      type='button'
                      onClick={() =>
                        setOpt('mappings', [
                          ...mappings,
                          { from: '', to: '', operation: 'copy', value: '' }
                        ])
                      }
                      className='flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-slate-300 dark:border-slate-600 py-2 text-[12px] font-medium text-slate-500 transition-colors hover:border-nvr-cyan/50 hover:text-nvr-cyan'
                    >
                      <Plus className='h-3.5 w-3.5' /> Add Mapping
                    </button>
                  </div>
                </>
              )}
              {op.type === 'run-flow' && (
                <>
                  <div className='space-y-1.5'>
                    <Label>
                      Flow to Run <span className='text-red-500'>*</span>
                    </Label>
                    <Select
                      value={(optsState.flow_id as string) ?? ''}
                      onValueChange={(v) => setOpt('flow_id', v)}
                    >
                      <SelectTrigger>
                        <SelectValue placeholder='Select a flow…' />
                      </SelectTrigger>
                      <SelectContent>
                        {(flowsData ?? [])
                          .filter((f) => f.id !== flowId)
                          .map((f) => (
                            <SelectItem key={f.id} value={f.id}>
                              {f.name}
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className='flex items-center justify-between rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2.5'>
                    <div>
                      <Label className='cursor-pointer'>Wait for Completion</Label>
                      <p className='text-[11px] text-slate-400'>
                        Block until the sub-flow finishes.
                      </p>
                    </div>
                    <Switch
                      checked={(optsState.wait as boolean) ?? true}
                      onCheckedChange={(v) => setOpt('wait', v)}
                    />
                  </div>
                  <div className='space-y-1.5'>
                    <div className='flex items-center justify-between'>
                      <Label>Payload Override (JSON)</Label>
                      <Badge variant='outline' className='font-mono text-[10px]'>
                        JSON
                      </Badge>
                    </div>
                    <Textarea
                      value={(optsState.payload as string) ?? ''}
                      onChange={(e) => setOpt('payload', e.target.value)}
                      className='font-mono text-[12px] resize-y'
                      rows={4}
                      spellCheck={false}
                      placeholder={'{\n  "source": "{{$trigger}}"\n}'}
                    />
                  </div>
                </>
              )}
              {registeredOpMeta && (
                <div className='rounded-lg border border-slate-200 dark:border-border bg-slate-50 dark:bg-muted/30 px-3 py-2 text-[11px] text-slate-500 dark:text-slate-400'>
                  Extension operation:{' '}
                  <span className='font-semibold text-slate-700 dark:text-foreground'>
                    {registeredOpMeta.label}
                  </span>
                  {registeredOpMeta.description && (
                    <span className='ml-1'>— {registeredOpMeta.description}</span>
                  )}
                </div>
              )}
              {registeredOpMeta?.fields &&
                registeredOpMeta.fields.length > 0 &&
                registeredOpMeta.fields.map((field) =>
                  field.type === 'boolean' ? (
                    <div
                      key={field.key}
                      className='flex items-center justify-between rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2.5'
                    >
                      <div>
                        <Label className='cursor-pointer'>{field.label}</Label>
                        {field.description && (
                          <p className='text-[11px] text-slate-400'>{field.description}</p>
                        )}
                      </div>
                      <Switch
                        checked={
                          (optsState[field.key] as boolean) ??
                          (field.defaultValue as boolean) ??
                          false
                        }
                        onCheckedChange={(v) => setOpt(field.key, v)}
                      />
                    </div>
                  ) : (
                    <div key={field.key} className='space-y-1.5'>
                      <Label>
                        {field.label}
                        {field.required && <span className='text-red-500 ml-0.5'>*</span>}
                      </Label>
                      {field.type === 'select' ? (
                        <Select
                          value={String(optsState[field.key] ?? field.defaultValue ?? '')}
                          onValueChange={(v) => setOpt(field.key, v)}
                        >
                          <SelectTrigger>
                            <SelectValue placeholder={field.placeholder} />
                          </SelectTrigger>
                          <SelectContent>
                            {(field.options ?? []).map((o) => (
                              <SelectItem key={o.value} value={o.value}>
                                {o.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ) : field.type === 'textarea' || field.type === 'json' ? (
                        <Textarea
                          value={String(optsState[field.key] ?? field.defaultValue ?? '')}
                          onChange={(e) => setOpt(field.key, e.target.value)}
                          placeholder={field.placeholder}
                          className={cn(
                            'resize-y',
                            field.type === 'json' && 'font-mono text-[12px]'
                          )}
                          rows={4}
                          spellCheck={false}
                        />
                      ) : field.type === 'number' ? (
                        <Input
                          type='number'
                          value={String(optsState[field.key] ?? field.defaultValue ?? '')}
                          onChange={(e) => setOpt(field.key, Number(e.target.value))}
                          placeholder={field.placeholder}
                        />
                      ) : (
                        <Input
                          value={String(optsState[field.key] ?? field.defaultValue ?? '')}
                          onChange={(e) => setOpt(field.key, e.target.value)}
                          placeholder={field.placeholder}
                        />
                      )}
                      {field.description && (
                        <p className='text-[11px] text-slate-400'>{field.description}</p>
                      )}
                    </div>
                  )
                )}
              {op.type === 'external-api' && (
                <>
                  {/* Mode toggle */}
                  <div className='flex gap-1 rounded-lg border border-slate-200 dark:border-slate-700 p-1'>
                    {(['predefined', 'custom'] as const).map((m) => (
                      <button
                        key={m}
                        type='button'
                        onClick={() => setOpt('mode', m)}
                        className={cn(
                          'flex-1 rounded py-1 text-[11px] font-medium transition-colors',
                          (optsState.mode ?? 'predefined') === m
                            ? 'bg-teal-600 text-white'
                            : 'text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'
                        )}
                      >
                        {m === 'predefined' ? 'Predefined Config' : 'Custom URL'}
                      </button>
                    ))}
                  </div>

                  {(optsState.mode ?? 'predefined') === 'predefined' ? (
                    <>
                      <div className='space-y-1.5'>
                        <Label>
                          API Config <span className='text-red-500'>*</span>
                        </Label>
                        <Select
                          value={String(optsState.api_id ?? '')}
                          onValueChange={(v) => {
                            setOpt('api_id', Number(v))
                            setOpt('endpoint', undefined)
                            setExtApiEndpoints([])
                          }}
                        >
                          <SelectTrigger>
                            <SelectValue placeholder='Select an API…' />
                          </SelectTrigger>
                          <SelectContent>
                            {(extApisData ?? []).map((a) => (
                              <SelectItem key={a.id} value={String(a.id)}>
                                {a.name}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      {extApiEndpoints.length > 0 && (
                        <div className='space-y-1.5'>
                          <Label>Endpoint</Label>
                          <Select
                            value={String(optsState.endpoint ?? '')}
                            onValueChange={(v) =>
                              setOpt('endpoint', v === '__none__' ? undefined : Number(v))
                            }
                          >
                            <SelectTrigger>
                              <SelectValue placeholder='Use base URL (no endpoint)' />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value='__none__'>— none (base URL) —</SelectItem>
                              {extApiEndpoints.map((ep) => (
                                <SelectItem key={ep.id} value={String(ep.id)}>
                                  <span className='font-mono text-[11px] text-slate-400 mr-1.5'>
                                    {ep.method}
                                  </span>
                                  {ep.name}
                                  <span className='ml-1.5 font-mono text-[10px] text-slate-400'>
                                    {ep.path}
                                  </span>
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      )}
                      <div className='space-y-1.5'>
                        <Label>Method Override</Label>
                        <Select
                          value={(optsState.method_override as string) ?? '__inherit__'}
                          onValueChange={(v) =>
                            setOpt('method_override', v === '__inherit__' ? undefined : v)
                          }
                        >
                          <SelectTrigger>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value='__inherit__'>— inherit from config —</SelectItem>
                            {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => (
                              <SelectItem key={m} value={m}>
                                {m}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className='space-y-1.5'>
                        <Label>Path Override</Label>
                        <Input
                          value={(optsState.path_override as string) ?? ''}
                          onChange={(e) => setOpt('path_override', e.target.value || undefined)}
                          placeholder='/items/{{id}}'
                          className='font-mono text-[13px]'
                        />
                        <p className='text-[11px] text-slate-400'>
                          Overrides the endpoint path. Supports {'{{variable}}'} templates.
                        </p>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className='space-y-1.5'>
                        <Label>
                          URL <span className='text-red-500'>*</span>
                        </Label>
                        <Input
                          value={(optsState.url as string) ?? ''}
                          onChange={(e) => setOpt('url', e.target.value)}
                          placeholder='https://api.example.com/items/{{id}}'
                        />
                        <p className='text-[11px] text-slate-400'>
                          Supports {'{{variable}}'} templates.
                        </p>
                      </div>
                      <div className='space-y-1.5'>
                        <Label>Method</Label>
                        <Select
                          value={(optsState.method as string) ?? 'GET'}
                          onValueChange={(v) => setOpt('method', v)}
                        >
                          <SelectTrigger>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => (
                              <SelectItem key={m} value={m}>
                                {m}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className='space-y-1.5'>
                        <Label>Headers (JSON)</Label>
                        <Textarea
                          defaultValue={
                            typeof optsState.headers === 'object'
                              ? JSON.stringify(optsState.headers, null, 2)
                              : ((optsState.headers as string) ?? '{}')
                          }
                          onChange={(e) => {
                            try {
                              setOpt('headers', JSON.parse(e.target.value))
                            } catch {
                              /* allow typing */
                            }
                          }}
                          className='font-mono text-[12px] resize-y'
                          rows={3}
                          spellCheck={false}
                        />
                      </div>
                      <div className='space-y-1.5'>
                        <Label>Timeout (ms)</Label>
                        <Input
                          type='number'
                          value={(optsState.timeout_ms as number) ?? 10000}
                          onChange={(e) => setOpt('timeout_ms', Number(e.target.value))}
                          min={500}
                          max={60000}
                          className='w-32'
                        />
                      </div>
                    </>
                  )}

                  {/* Common fields */}
                  <div className='space-y-1.5'>
                    <Label>Request Body (JSON)</Label>
                    <Textarea
                      value={(optsState.body as string) ?? ''}
                      onChange={(e) => setOpt('body', e.target.value)}
                      className='font-mono text-[12px] resize-y'
                      rows={5}
                      spellCheck={false}
                      placeholder={'{\n  "id": "{{item_id}}"\n}'}
                    />
                    <p className='text-[11px] text-slate-400'>
                      Supports {'{{variable}}'} templates. Leave blank to send no body.
                    </p>
                  </div>
                  <div className='space-y-1.5'>
                    <Label>Result Key</Label>
                    <Input
                      value={(optsState.result_key as string) ?? '$ext_response'}
                      onChange={(e) => setOpt('result_key', e.target.value || '$ext_response')}
                      className='font-mono text-[13px]'
                      placeholder='$ext_response'
                    />
                    <p className='text-[11px] text-slate-400'>
                      Flow data key where <code className='font-mono'>{'{ status, body }'}</code> is
                      stored.
                    </p>
                  </div>
                  <div className='flex items-center justify-between rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2.5'>
                    <div>
                      <Label className='cursor-pointer'>Fail on non-2xx</Label>
                      <p className='text-[11px] text-slate-400'>
                        Take reject path when response status ≥ 400.
                      </p>
                    </div>
                    <Switch
                      checked={(optsState.fail_on_error as boolean) ?? true}
                      onCheckedChange={(v) => setOpt('fail_on_error', v)}
                    />
                  </div>
                </>
              )}
            </div>
            {audienceAsk && (
              <AudienceConfirmPanel
                className='mt-4'
                preview={audienceAsk}
                busy={updateOp.isPending}
                onConfirm={() =>
                  updateOp.mutate({
                    options: optsState,
                    name: opName || op.name,
                    confirm_audience: true
                  })
                }
                onCancel={() => setAudienceAsk(null)}
              />
            )}
          </DialogBody>
          <DialogFooter>
            {sendsToPeople && (
              <Button
                type='button'
                variant='outline'
                className='mr-auto'
                disabled={testSend.isPending}
                onClick={() => testSend.mutate()}
                data-tip='Sends this step to you only, with {{placeholders}} left empty'
              >
                {testSend.isPending ? 'Sending…' : 'Test send to me'}
              </Button>
            )}
            <Button type='button' variant='outline' onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type='submit' disabled={updateOp.isPending}>
              {updateOp.isPending ? 'Saving…' : 'Save'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

// ─── Add Operation Dialog (with optional link) ────────────────────────────────

function AddOperationDialog({
  flowId,
  open,
  onOpenChange,
  sourceOpId,
  linkType,
  defaultPosition
}: {
  flowId: string
  open: boolean
  onOpenChange: (v: boolean) => void
  sourceOpId?: string | null
  linkType?: 'resolve' | 'reject' | null
  defaultPosition?: { x: number; y: number }
}) {
  const queryClient = useQueryClient()
  const [name, setName] = useState('')
  const [key, setKey] = useState('')
  const [type, setType] = useState('log')

  const { data: registeredOpsForAdd } = useQuery({
    queryKey: ['flow-registered-ops'],
    queryFn: () =>
      api
        .get<{ data: Array<{ type: string; label: string; description?: string }> }>(
          '/flows/registered-operations'
        )
        .then((r) => r.data.data),
    staleTime: 60_000
  })

  const addOp = useMutation({
    mutationFn: async (body: { name: string; key: string; type: string }) => {
      const pos = defaultPosition ?? { x: 340, y: 100 }
      const res = await api
        .post(`/flows/${flowId}/operations`, { ...body, position_x: pos.x, position_y: pos.y })
        .then((r) => r.data)
      if (sourceOpId && linkType) {
        await api.patch(`/flows/${flowId}/operations/${sourceOpId}`, { [linkType]: res.data.id })
      }
      return res
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['flows', flowId] })
      onOpenChange(false)
      setName('')
      setKey('')
      setType('log')
      toast.success('Operation added')
    },
    onError: () => toast.error('Failed to add operation')
  })

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    addOp.mutate({ name, key, type })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {sourceOpId && linkType
              ? `Add ${linkType === 'resolve' ? 'Resolve' : 'Reject'} Operation`
              : 'Add Operation'}
          </DialogTitle>
        </DialogHeader>
        <form onSubmit={handleSubmit}>
          <DialogBody>
            <div className='space-y-4'>
              <div className='space-y-1.5'>
                <Label htmlFor='op-name'>
                  Name <span className='text-red-500'>*</span>
                </Label>
                <Input
                  id='op-name'
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder='e.g. Send notification'
                  required
                />
              </div>
              <div className='space-y-1.5'>
                <Label htmlFor='op-key'>
                  Key <span className='text-red-500'>*</span>
                </Label>
                <Input
                  id='op-key'
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                  placeholder='e.g. send_notification'
                  className='font-mono text-[13px]'
                  required
                />
                <p className='text-[11px] text-slate-400'>Unique — lowercase, underscores only.</p>
              </div>
              <div className='space-y-1.5'>
                <Label htmlFor='op-type'>Type</Label>
                <Select value={type} onValueChange={setType}>
                  <SelectTrigger id='op-type'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value='condition'>Condition — branch on a field value</SelectItem>
                    <SelectItem value='exec-script'>Script — run JavaScript</SelectItem>
                    <SelectItem value='log'>Log — write to server log</SelectItem>
                    <SelectItem value='mail'>Mail — send an email</SelectItem>
                    <SelectItem value='notification'>Notification — in-app alert</SelectItem>
                    <SelectItem value='webhook'>Webhook — call external URL</SelectItem>
                    <SelectItem value='transform'>Transform — map/set/delete fields</SelectItem>
                    <SelectItem value='run-flow'>Run Flow — trigger another flow</SelectItem>
                    <SelectItem value='item-read'>
                      Read Item — fetch a record (+ relation fields) into flow data
                    </SelectItem>
                    <SelectItem value='external-api'>
                      External API — call predefined or custom endpoint
                    </SelectItem>
                    <SelectItem value='workflow-auto-sweep'>
                      Auto Sweep — re-evaluate automatic transitions on a collection
                    </SelectItem>
                    <SelectItem value='chat-post'>
                      Chat — post a message into a channel or record room
                    </SelectItem>
                    <SelectItem value='task'>
                      Task — ask someone to do something on a record
                    </SelectItem>
                    <SelectItem value='refresh-pages'>
                      Tell open pages — records changed, refresh forms, lists and queues
                    </SelectItem>
                    <SelectItem value='item-write'>
                      Write Records — update or create records
                    </SelectItem>
                    <SelectItem value='partner-share'>
                      Partner share — share a record with a partner organisation
                    </SelectItem>
                    {(registeredOpsForAdd ?? []).length > 0 && (
                      <>
                        <div className='my-1 border-t border-slate-100 dark:border-border' />
                        {(registeredOpsForAdd ?? []).map((o) => (
                          <SelectItem key={o.type} value={o.type}>
                            {o.label}
                            {o.description ? ` — ${o.description}` : ''}
                          </SelectItem>
                        ))}
                      </>
                    )}
                  </SelectContent>
                </Select>
              </div>
            </div>
          </DialogBody>
          <DialogFooter>
            <Button type='button' variant='outline' onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type='submit' disabled={addOp.isPending || !name.trim() || !key.trim()}>
              {addOp.isPending ? 'Adding…' : 'Add Operation'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

// ─── Canvas: Trigger node ─────────────────────────────────────────────────────

const TRIGGER_ICONS: Record<string, React.ElementType> = {
  manual: Settings2,
  schedule: Clock,
  event: Zap,
  webhook: Globe
}

function TriggerSummary({
  trigger,
  options
}: {
  trigger: string
  options: Record<string, unknown> | null
}) {
  if (trigger === 'schedule') {
    const cron = (options?.cron as string) ?? '—'
    return <span className='font-mono text-[11px] text-slate-400'>{cron}</span>
  }
  if (trigger === 'event') {
    const types = (options?.types as string[]) ?? []
    const cols = (options?.collections as string[]) ?? []
    return (
      <div className='text-[11px] text-slate-400 space-y-0.5'>
        {types.length > 0 && <div>Events: {types.join(', ')}</div>}
        {cols.length > 0 && <div className='truncate'>Collections: {cols.join(', ')}</div>}
      </div>
    )
  }
  if (trigger === 'manual') {
    return <span className='text-[11px] text-slate-400'>Triggers on manual run</span>
  }
  if (trigger === 'webhook') {
    const method = (options?.method as string) ?? '*'
    return (
      <span className='text-[11px] text-slate-400'>
        Inbound HTTP {method !== '*' ? method : 'any'}
      </span>
    )
  }
  return null
}

function TriggerNode({
  trigger,
  triggerOptions,
  status,
  triggerPos,
  nodeDir,
  onDirChange,
  onAddFirst,
  onPointerDown
}: {
  trigger: string
  triggerOptions: Record<string, unknown> | null
  status: 'active' | 'inactive'
  triggerPos: { x: number; y: number }
  nodeDir: 'h' | 'v'
  onDirChange: (d: 'h' | 'v') => void
  onAddFirst: () => void
  onPointerDown: (e: React.PointerEvent) => void
}) {
  const Icon = TRIGGER_ICONS[trigger] ?? Zap
  const isH = nodeDir === 'h'
  return (
    <div
      style={{ position: 'absolute', left: triggerPos.x, top: triggerPos.y, width: TRIGGER_W }}
      className='overflow-visible'
    >
      <div className='rounded-xl border-2 border-nvr-cyan bg-white dark:bg-card shadow-md select-none'>
        <div
          className='flex items-center gap-2 border-b border-slate-100 dark:border-border px-3.5 py-2.5 cursor-grab active:cursor-grabbing'
          onPointerDown={onPointerDown}
        >
          <div className='flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-nvr-cyan/10'>
            <Icon className='h-3.5 w-3.5 text-nvr-cyan' />
          </div>
          <span className='text-[12.5px] font-semibold text-slate-800 dark:text-foreground'>
            Trigger
          </span>
        </div>
        <div className='px-3.5 py-2.5 min-h-[48px]'>
          <div className='mb-1 text-[11px] font-medium capitalize text-slate-500'>{trigger}</div>
          <TriggerSummary trigger={trigger} options={triggerOptions} />
        </div>
        <div className='flex items-center justify-between border-t border-slate-100 dark:border-border px-3.5 py-2'>
          <div className='flex items-center gap-1.5'>
            <span
              className={cn(
                'h-1.5 w-1.5 rounded-full',
                status === 'active' ? 'bg-emerald-500' : 'bg-slate-300'
              )}
            />
            <span
              className={cn(
                'text-[11px] font-medium',
                status === 'active' ? 'text-emerald-600' : 'text-slate-400'
              )}
            >
              {status === 'active' ? 'Active' : 'Inactive'}
            </span>
          </div>
          <div className='flex items-center rounded border border-slate-200 dark:border-slate-700 overflow-hidden'>
            <button
              type='button'
              onClick={() => onDirChange('h')}
              className={cn(
                'flex items-center justify-center w-5 h-5 transition-colors',
                nodeDir === 'h'
                  ? 'bg-nvr-cyan/10 text-nvr-cyan'
                  : 'text-slate-400 hover:text-slate-600'
              )}
              title='Outputs right'
            >
              <ArrowRight className='h-2.5 w-2.5' />
            </button>
            <button
              type='button'
              onClick={() => onDirChange('v')}
              className={cn(
                'flex items-center justify-center w-5 h-5 border-l border-slate-200 dark:border-slate-700 transition-colors',
                nodeDir === 'v'
                  ? 'bg-nvr-cyan/10 text-nvr-cyan'
                  : 'text-slate-400 hover:text-slate-600'
              )}
              title='Outputs down'
            >
              <ArrowDown className='h-2.5 w-2.5' />
            </button>
          </div>
        </div>
      </div>
      {/* Output handle — right for H, bottom for V */}
      <div
        style={
          isH
            ? { position: 'absolute', right: -10, top: TRIG_OUT_DY - 8 }
            : { position: 'absolute', top: TRIGGER_H - 8, left: TRIGGER_W / 2 - 8 }
        }
        className={cn('flex items-center gap-1 overflow-visible', !isH && 'flex-col')}
      >
        <div className='h-4 w-4 rounded-full border-2 border-nvr-cyan bg-white dark:bg-card flex items-center justify-center shadow-sm z-10'>
          <div className='h-1.5 w-1.5 rounded-full bg-nvr-cyan' />
        </div>
        <div className={isH ? 'h-px w-5 bg-nvr-cyan/40' : 'h-5 w-px bg-nvr-cyan/40'} />
        <button
          type='button'
          onClick={onAddFirst}
          className='h-5 w-5 rounded-full border-2 border-nvr-cyan/60 bg-white dark:bg-card flex items-center justify-center hover:bg-nvr-cyan/10 transition-colors shadow-sm z-10'
          title='Add parallel branch'
        >
          <Plus className='h-3 w-3 text-nvr-cyan' />
        </button>
      </div>
    </div>
  )
}

// ─── Canvas: Operation node ───────────────────────────────────────────────────

function OperationNode({
  op,
  nodeDir,
  onDirChange,
  onEdit,
  onDelete,
  onAddResolve,
  onAddReject,
  onPointerDown
}: {
  op: FlowOperation & { x: number; y: number }
  nodeDir: 'h' | 'v'
  onDirChange: (d: 'h' | 'v') => void
  onEdit: () => void
  onDelete: () => void
  onAddResolve: () => void
  onAddReject: () => void
  onPointerDown: (e: React.PointerEvent) => void
}) {
  const Icon = OP_ICONS[op.type] ?? Zap
  const cfg = OP_TYPE_CONFIG[op.type] ?? { color: '#64748b', label: op.type }
  const isH = nodeDir === 'h'

  return (
    <div
      style={{ position: 'absolute', left: op.x, top: op.y, width: OP_W }}
      className='overflow-visible'
    >
      {/* Input handle — left for H, top for V */}
      <div
        style={
          isH
            ? { position: 'absolute', left: -10, top: OP_IN_DY - 8 }
            : { position: 'absolute', top: -10, left: OP_W / 2 - 8 }
        }
        className='h-4 w-4 rounded-full border-2 border-slate-300 bg-white dark:bg-card shadow-sm z-10'
      />

      <div className='rounded-lg border border-slate-200 dark:border-border bg-white dark:bg-card shadow-sm'>
        <div
          className='flex items-center gap-2 px-3 py-2.5 cursor-grab active:cursor-grabbing select-none'
          onPointerDown={onPointerDown}
        >
          <div
            className='flex h-6 w-6 shrink-0 items-center justify-center rounded-md'
            style={{ backgroundColor: `${cfg.color}18` }}
          >
            <Icon className='h-3.5 w-3.5' style={{ color: cfg.color }} />
          </div>
          <div className='min-w-0 flex-1'>
            <div className='truncate text-[12.5px] font-semibold text-slate-800 dark:text-foreground'>
              {op.name}
            </div>
            <div className='flex items-center gap-1.5 mt-0.5'>
              <OpTypeBadge type={op.type} />
              <span className='font-mono text-[10px] text-slate-400 truncate'>{op.key}</span>
              {!!(op.options as Record<string, unknown>)?.async && (
                <span className='rounded border border-violet-200 bg-violet-50 px-1 py-0.5 font-mono text-[9px] font-medium text-violet-600 dark:border-violet-800 dark:bg-violet-900/20 dark:text-violet-400'>
                  async
                </span>
              )}
            </div>
          </div>
        </div>
        <div className='flex items-center justify-between px-3 pb-1.5 pt-0 border-t border-slate-50 dark:border-border/50'>
          <div className='flex items-center rounded border border-slate-200 dark:border-slate-700 overflow-hidden'>
            <button
              type='button'
              onClick={() => onDirChange('h')}
              className={cn(
                'flex items-center justify-center w-5 h-5 transition-colors',
                nodeDir === 'h'
                  ? 'bg-slate-100 dark:bg-muted text-slate-600 dark:text-foreground'
                  : 'text-slate-300 hover:text-slate-500'
              )}
              title='Outputs right'
            >
              <ArrowRight className='h-2.5 w-2.5' />
            </button>
            <button
              type='button'
              onClick={() => onDirChange('v')}
              className={cn(
                'flex items-center justify-center w-5 h-5 border-l border-slate-200 dark:border-slate-700 transition-colors',
                nodeDir === 'v'
                  ? 'bg-slate-100 dark:bg-muted text-slate-600 dark:text-foreground'
                  : 'text-slate-300 hover:text-slate-500'
              )}
              title='Outputs down'
            >
              <ArrowDown className='h-2.5 w-2.5' />
            </button>
          </div>
          <div className='flex gap-1'>
            <button
              type='button'
              onClick={onEdit}
              className='rounded-md px-1.5 py-0.5 text-[10px] text-slate-400 hover:text-slate-700 hover:bg-slate-50 dark:hover:bg-muted transition-colors'
            >
              configure
            </button>
            <button
              type='button'
              onClick={onDelete}
              className='rounded-md px-1.5 py-0.5 text-[10px] text-slate-400 hover:text-red-500 hover:bg-red-50 dark:hover:bg-red-950/20 transition-colors'
            >
              remove
            </button>
          </div>
        </div>
      </div>

      {/* Resolve handle — right for H, bottom-left for V */}
      <div
        style={
          isH
            ? { position: 'absolute', left: OP_RES_DX - 8, top: OP_RES_DY - 8 }
            : { position: 'absolute', top: OP_H - 8, left: Math.round(OP_W * 0.3) - 8 }
        }
        className={cn('flex items-center gap-1 overflow-visible z-10', !isH && 'flex-col')}
      >
        <div className='h-4 w-4 rounded-full border-2 border-nvr-cyan bg-white dark:bg-card flex items-center justify-center shadow-sm'>
          <Check className='h-2.5 w-2.5 text-nvr-cyan' />
        </div>
        {!op.resolve && (
          <>
            <div className={isH ? 'h-px w-4 bg-nvr-cyan/40' : 'h-4 w-px bg-nvr-cyan/40'} />
            <button
              type='button'
              onClick={onAddResolve}
              className='h-5 w-5 rounded-full border-2 border-nvr-cyan/50 bg-white dark:bg-card flex items-center justify-center hover:bg-nvr-cyan/10 transition-colors shadow-sm'
              title='Add resolve operation'
            >
              <Plus className='h-3 w-3 text-nvr-cyan/80' />
            </button>
          </>
        )}
      </div>

      {/* Reject handle — right for H, bottom-right for V */}
      <div
        style={
          isH
            ? { position: 'absolute', left: OP_REJ_DX - 8, top: OP_REJ_DY - 8 }
            : { position: 'absolute', top: OP_H - 8, left: Math.round(OP_W * 0.65) - 8 }
        }
        className={cn('flex items-center gap-1 overflow-visible z-10', !isH && 'flex-col')}
      >
        <div className='h-4 w-4 rounded-full border-2 border-rose-400 bg-white dark:bg-card flex items-center justify-center shadow-sm'>
          <X className='h-2.5 w-2.5 text-rose-400' />
        </div>
        {!op.reject && (
          <>
            <div className={isH ? 'h-px w-4 bg-rose-400/40' : 'h-4 w-px bg-rose-400/40'} />
            <button
              type='button'
              onClick={onAddReject}
              className='h-5 w-5 rounded-full border-2 border-rose-400/50 bg-white dark:bg-card flex items-center justify-center hover:bg-rose-50 dark:hover:bg-rose-950/20 transition-colors shadow-sm'
              title='Add reject operation'
            >
              <Plus className='h-3 w-3 text-rose-400' />
            </button>
          </>
        )}
      </div>
    </div>
  )
}

// ─── Canvas minimap (#624) ────────────────────────────────────────────────────

const MINIMAP_W = 160
const MINIMAP_H = Math.round((MINIMAP_W * CANVAS_H) / CANVAS_W) // preserves aspect

function CanvasMinimap({
  triggerPos,
  ops,
  viewport,
  scale,
  onNavigate
}: {
  triggerPos: { x: number; y: number }
  ops: Array<{ x: number; y: number }>
  viewport: { l: number; t: number; w: number; h: number }
  scale: number
  onNavigate: (canvasX: number, canvasY: number) => void
}) {
  const mm = MINIMAP_W / CANVAS_W
  const ref = useRef<HTMLDivElement>(null)
  const dragging = useRef(false)

  function navigateTo(e: React.PointerEvent) {
    const rect = ref.current?.getBoundingClientRect()
    if (!rect) return
    const canvasX = Math.max(0, Math.min(CANVAS_W, (e.clientX - rect.left) / mm))
    const canvasY = Math.max(0, Math.min(CANVAS_H, (e.clientY - rect.top) / mm))
    onNavigate(canvasX, canvasY)
  }

  const vp = {
    left: (viewport.l / scale) * mm,
    top: (viewport.t / scale) * mm,
    width: Math.min(MINIMAP_W, (viewport.w / scale) * mm),
    height: Math.min(MINIMAP_H, (viewport.h / scale) * mm)
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: spatial navigation widget
    <div
      ref={ref}
      className='absolute bottom-4 right-4 z-10 overflow-hidden rounded-lg border border-slate-200 bg-white/90 shadow-sm backdrop-blur-sm dark:border-slate-700 dark:bg-card/90'
      style={{ width: MINIMAP_W, height: MINIMAP_H, cursor: 'pointer', touchAction: 'none' }}
      onPointerDown={(e) => {
        e.stopPropagation()
        dragging.current = true
        ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
        navigateTo(e)
      }}
      onPointerMove={(e) => {
        if (dragging.current) navigateTo(e)
      }}
      onPointerUp={() => {
        dragging.current = false
      }}
      title='Minimap — click or drag to move the viewport'
    >
      {/* Trigger */}
      <div
        className='absolute rounded-[1px] bg-[#00ceff]'
        style={{
          left: triggerPos.x * mm,
          top: triggerPos.y * mm,
          width: Math.max(3, TRIGGER_W * mm),
          height: Math.max(3, TRIGGER_H * mm)
        }}
      />
      {/* Operations */}
      {ops.map((p, i) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: positional dots, no stable id needed
          key={i}
          className='absolute rounded-[1px] bg-slate-400 dark:bg-slate-500'
          style={{
            left: p.x * mm,
            top: p.y * mm,
            width: Math.max(3, OP_W * mm),
            height: Math.max(2, OP_H * mm)
          }}
        />
      ))}
      {/* Viewport window */}
      <div className='absolute rounded-[2px] border border-[#00ceff] bg-[#00ceff]/10' style={vp} />
    </div>
  )
}

// ─── Canvas ───────────────────────────────────────────────────────────────────

type AddOpState = {
  sourceOpId: string | null
  linkType: 'resolve' | 'reject' | null
  defaultPosition: { x: number; y: number }
} | null

function FlowCanvas({ flow, flowId }: { flow: Flow; flowId: string }) {
  const queryClient = useQueryClient()
  const [editingOp, setEditingOp] = useState<FlowOperation | null>(null)
  const [addOpState, setAddOpState] = useState<AddOpState>(null)
  const [pendingDelete, setPendingDelete] = useState<string | null>(null)
  const TRIGGER_DIR_KEY = `${flowId}:tdir`
  const [triggerDir, setTriggerDir] = useState<'h' | 'v'>(
    () => (localStorage.getItem(TRIGGER_DIR_KEY) as 'h' | 'v') ?? 'h'
  )

  const [opDirs, setOpDirs] = useState<Record<string, 'h' | 'v'>>(() => {
    const out: Record<string, 'h' | 'v'> = {}
    for (const op of flow.operations) {
      const d = (op.options as Record<string, unknown>)?.direction
      if (d === 'h' || d === 'v') out[op.id] = d
    }
    return out
  })

  function getOpDir(opId: string): 'h' | 'v' {
    return opDirs[opId] ?? 'h'
  }

  function changeTriggerDir(d: 'h' | 'v') {
    setTriggerDir(d)
    localStorage.setItem(TRIGGER_DIR_KEY, d)
  }

  const allZero = flow.operations.every((op) => op.position_x === 0 && op.position_y === 0)
  const layoutedPositions =
    allZero && flow.operations.length > 0 ? autoLayout(flow.operations) : null

  const TRIGGER_POS_KEY = `nivaro-trigger-pos-${flowId}`
  const [triggerPos, setTriggerPos] = useState<{ x: number; y: number }>(() => {
    try {
      return JSON.parse(localStorage.getItem(TRIGGER_POS_KEY) ?? '') as { x: number; y: number }
    } catch {
      return { x: TRIGGER_X, y: TRIGGER_Y }
    }
  })

  // ─── Zoom / pan / minimap (#624) ────────────────────────────────────────────
  const ZOOM_KEY = `nivaro-canvas-zoom-${flowId}`
  const MIN_ZOOM = 0.4
  const MAX_ZOOM = 1.6
  const scrollRef = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(() => {
    const v = Number(localStorage.getItem(ZOOM_KEY))
    return Number.isFinite(v) && v >= MIN_ZOOM && v <= MAX_ZOOM ? v : 1
  })
  const scaleRef = useRef(scale)
  scaleRef.current = scale
  const [viewport, setViewport] = useState({ l: 0, t: 0, w: 0, h: 0 })
  const [isPanning, setIsPanning] = useState(false)
  const panState = useRef<{
    startX: number
    startY: number
    startL: number
    startT: number
  } | null>(null)
  // Applied in a layout effect AFTER the scaled sizing div re-renders — setting
  // scroll before the new size exists clamps it to the old extents.
  const pendingScrollRef = useRef<{ left: number; top: number } | null>(null)

  function bumpViewport() {
    const el = scrollRef.current
    if (!el) return
    setViewport((v) =>
      v.l === el.scrollLeft &&
      v.t === el.scrollTop &&
      v.w === el.clientWidth &&
      v.h === el.clientHeight
        ? v
        : { l: el.scrollLeft, t: el.scrollTop, w: el.clientWidth, h: el.clientHeight }
    )
  }

  /** Zoom keeping the given viewport point (default: center) fixed under the cursor. */
  function applyZoom(next: number, clientX?: number, clientY?: number) {
    const clamped = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, next))
    const cur = scaleRef.current
    if (clamped === cur) return
    const el = scrollRef.current
    if (el) {
      const rect = el.getBoundingClientRect()
      const vx = clientX != null ? clientX - rect.left : el.clientWidth / 2
      const vy = clientY != null ? clientY - rect.top : el.clientHeight / 2
      const px = (el.scrollLeft + vx) / cur // canvas-space anchor
      const py = (el.scrollTop + vy) / cur
      pendingScrollRef.current = { left: px * clamped - vx, top: py * clamped - vy }
    }
    setScale(clamped)
    try {
      localStorage.setItem(ZOOM_KEY, String(clamped))
    } catch {
      /* private mode */
    }
  }

  /** Fit every node (trigger + ops) into the viewport. */
  function fitView() {
    const el = scrollRef.current
    if (!el) return
    const xs = [triggerPos.x, triggerPos.x + TRIGGER_W]
    const ys = [triggerPos.y, triggerPos.y + TRIGGER_H]
    for (const op of flow.operations) {
      const p = getOpPos(op)
      xs.push(p.x, p.x + OP_W)
      ys.push(p.y, p.y + OP_H)
    }
    const margin = 60
    const minX = Math.max(0, Math.min(...xs) - margin)
    const minY = Math.max(0, Math.min(...ys) - margin)
    const bw = Math.max(...xs) + margin - minX
    const bh = Math.max(...ys) + margin - minY
    const next = Math.min(
      MAX_ZOOM,
      Math.max(MIN_ZOOM, Math.min(el.clientWidth / bw, el.clientHeight / bh, 1))
    )
    pendingScrollRef.current = {
      left: minX * next - Math.max(0, (el.clientWidth - bw * next) / 2),
      top: minY * next - Math.max(0, (el.clientHeight - bh * next) / 2)
    }
    setScale(next)
    try {
      localStorage.setItem(ZOOM_KEY, String(next))
    } catch {
      /* private mode */
    }
  }

  useLayoutEffect(() => {
    const pending = pendingScrollRef.current
    const el = scrollRef.current
    if (pending && el) {
      el.scrollLeft = Math.max(0, pending.left)
      el.scrollTop = Math.max(0, pending.top)
      pendingScrollRef.current = null
    }
    bumpViewport()
  }, [scale])

  // Ctrl/Cmd + wheel (and trackpad pinch, which arrives as ctrl+wheel) zooms
  // around the cursor. Native listener — React's synthetic wheel handlers are
  // passive, so preventDefault would be ignored and the page would zoom too.
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      const factor = Math.exp(-e.deltaY * 0.0022)
      applyZoom(scaleRef.current * factor, e.clientX, e.clientY)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    bumpViewport()
    const onResize = () => bumpViewport()
    window.addEventListener('resize', onResize)
    return () => {
      el.removeEventListener('wheel', onWheel)
      window.removeEventListener('resize', onResize)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** Pan on empty canvas — node HEADER pointerdowns stopPropagation (that is
   *  the drag handle), but a node's footer buttons (configure / remove) and
   *  the branch handles bubble here. Capturing the pointer on the canvas
   *  retargets the pointerup, so the button's click never fires — every
   *  in-canvas control was dead. Bail on any interactive target. */
  function handleCanvasPointerDown(e: React.PointerEvent) {
    if (e.button !== 0 && e.button !== 1) return
    const target = e.target as HTMLElement | null
    if (target?.closest('button, a, input, select, textarea, [role="button"]')) return
    const el = scrollRef.current
    if (!el) return
    panState.current = {
      startX: e.clientX,
      startY: e.clientY,
      startL: el.scrollLeft,
      startT: el.scrollTop
    }
    setIsPanning(true)
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  }

  const [localPositions, setLocalPositions] = useState<Record<string, { x: number; y: number }>>({})
  const dragState = useRef<
    | {
        kind: 'op'
        opId: string
        startMouseX: number
        startMouseY: number
        startNodeX: number
        startNodeY: number
      }
    | {
        kind: 'trigger'
        startMouseX: number
        startMouseY: number
        startNodeX: number
        startNodeY: number
      }
    | null
  >(null)

  const patchPos = useMutation({
    mutationFn: ({ opId, x, y }: { opId: string; x: number; y: number }) =>
      api.patch(`/flows/${flowId}/operations/${opId}`, { position_x: x, position_y: y }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['flows', flowId] })
  })

  const patchOpOptions = useMutation({
    mutationFn: ({ opId, options }: { opId: string; options: Record<string, unknown> }) =>
      api.patch(`/flows/${flowId}/operations/${opId}`, { options })
  })

  const deleteOp = useMutation({
    mutationFn: (opId: string) => api.delete(`/flows/${flowId}/operations/${opId}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['flows', flowId] })
      setPendingDelete(null)
      toast.success('Operation removed')
    },
    onError: () => toast.error('Failed to remove operation')
  })

  function getOpPos(op: FlowOperation): { x: number; y: number } {
    if (localPositions[op.id]) return localPositions[op.id]
    if (layoutedPositions?.[op.id]) return layoutedPositions[op.id]
    return { x: op.position_x, y: op.position_y }
  }

  function handlePointerDown(e: React.PointerEvent, op: FlowOperation) {
    e.stopPropagation()
    const pos = getOpPos(op)
    dragState.current = {
      kind: 'op',
      opId: op.id,
      startMouseX: e.clientX,
      startMouseY: e.clientY,
      startNodeX: pos.x,
      startNodeY: pos.y
    }
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  }

  function handleTriggerPointerDown(e: React.PointerEvent) {
    e.stopPropagation()
    dragState.current = {
      kind: 'trigger',
      startMouseX: e.clientX,
      startMouseY: e.clientY,
      startNodeX: triggerPos.x,
      startNodeY: triggerPos.y
    }
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  }

  function handlePointerMove(e: React.PointerEvent) {
    const ds = dragState.current
    if (!ds) {
      // Background pan (#624) — translate the scroll container.
      const ps = panState.current
      const el = scrollRef.current
      if (ps && el) {
        el.scrollLeft = ps.startL - (e.clientX - ps.startX)
        el.scrollTop = ps.startT - (e.clientY - ps.startY)
      }
      return
    }
    // Node drags live in canvas space — screen deltas shrink/grow with zoom.
    const dx = (e.clientX - ds.startMouseX) / scaleRef.current
    const dy = (e.clientY - ds.startMouseY) / scaleRef.current
    if (ds.kind === 'op') {
      setLocalPositions((prev) => ({
        ...prev,
        [ds.opId]: {
          x: Math.max(0, ds.startNodeX + dx),
          y: Math.max(0, ds.startNodeY + dy)
        }
      }))
    } else {
      setTriggerPos({
        x: Math.max(0, ds.startNodeX + dx),
        y: Math.max(0, ds.startNodeY + dy)
      })
    }
  }

  function handlePointerUp(e: React.PointerEvent) {
    if (panState.current) {
      panState.current = null
      setIsPanning(false)
    }
    const ds = dragState.current
    if (!ds) return
    const dx = (e.clientX - ds.startMouseX) / scaleRef.current
    const dy = (e.clientY - ds.startMouseY) / scaleRef.current
    if (ds.kind === 'op') {
      const finalPos = { x: Math.max(0, ds.startNodeX + dx), y: Math.max(0, ds.startNodeY + dy) }
      patchPos.mutate({ opId: ds.opId, x: finalPos.x, y: finalPos.y })
    } else {
      const finalPos = { x: Math.max(0, ds.startNodeX + dx), y: Math.max(0, ds.startNodeY + dy) }
      setTriggerPos(finalPos)
      localStorage.setItem(TRIGGER_POS_KEY, JSON.stringify(finalPos))
    }
    dragState.current = null
  }

  const opMap = new Map(flow.operations.map((op) => [op.id, op]))
  const referencedIds = new Set(
    flow.operations
      .flatMap((op) => [op.resolve, op.reject])
      .filter((id): id is string => id != null)
  )
  const rootOps = flow.operations.filter((op) => !referencedIds.has(op.id))

  function changeOpDir(opId: string, d: 'h' | 'v') {
    setOpDirs((prev) => ({ ...prev, [opId]: d }))
    const op = opMap.get(opId)
    if (op) {
      patchOpOptions.mutate({
        opId,
        options: { ...((op.options as Record<string, unknown>) ?? {}), direction: d }
      })
    }
  }

  function addFromHandle(sourceOpId: string, linkType: 'resolve' | 'reject') {
    const source = opMap.get(sourceOpId)
    if (!source) return
    const pos = getOpPos(source)
    const isH = getOpDir(sourceOpId) === 'h'
    const newX = isH ? pos.x + 300 : linkType === 'reject' ? pos.x + 270 : pos.x
    const newY = isH ? (linkType === 'reject' ? pos.y + 170 : pos.y) : pos.y + 220
    setAddOpState({ sourceOpId, linkType, defaultPosition: { x: newX, y: newY } })
  }

  function addFirstOp() {
    const isH = triggerDir === 'h'
    const x = isH
      ? triggerPos.x + TRIGGER_W + 80
      : rootOps.length > 0
        ? Math.max(...rootOps.map((op) => getOpPos(op).x)) + 270
        : triggerPos.x
    const y = isH
      ? rootOps.length > 0
        ? Math.max(...rootOps.map((op) => getOpPos(op).y)) + 170
        : triggerPos.y
      : triggerPos.y + TRIGGER_H + 80
    setAddOpState({ sourceOpId: null, linkType: null, defaultPosition: { x, y } })
  }

  return (
    <>
      <div className='relative flex-1 overflow-hidden flex flex-col'>
        <div
          ref={scrollRef}
          className='relative flex-1 overflow-auto'
          style={{
            backgroundImage: 'radial-gradient(circle, rgba(0,0,0,0.10) 1px, transparent 1px)',
            backgroundSize: `${20 * scale}px ${20 * scale}px`,
            backgroundColor: '#f8fafc',
            cursor: isPanning ? 'grabbing' : 'default'
          }}
          onScroll={bumpViewport}
          onPointerDown={handleCanvasPointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
        >
          {/* Sizing shell — scaled extents so the scrollbars track the zoom. */}
          <div
            style={{
              position: 'relative',
              width: CANVAS_W * scale,
              height: CANVAS_H * scale,
              minWidth: '100%',
              minHeight: '100%'
            }}
          >
            <div
              style={{
                position: 'absolute',
                left: 0,
                top: 0,
                width: CANVAS_W,
                height: CANVAS_H,
                transform: `scale(${scale})`,
                transformOrigin: '0 0'
              }}
            >
              {/* SVG edges */}
              <svg
                aria-hidden='true'
                style={{
                  position: 'absolute',
                  inset: 0,
                  width: CANVAS_W,
                  height: CANVAS_H,
                  pointerEvents: 'none',
                  overflow: 'visible'
                }}
              >
                <defs>
                  <marker
                    id='arrow-slate'
                    markerWidth='6'
                    markerHeight='6'
                    refX='5'
                    refY='3'
                    orient='auto'
                  >
                    <path d='M0,0 L0,6 L6,3 z' fill='#94a3b8' />
                  </marker>
                  <marker
                    id='arrow-cyan'
                    markerWidth='6'
                    markerHeight='6'
                    refX='5'
                    refY='3'
                    orient='auto'
                  >
                    <path d='M0,0 L0,6 L6,3 z' fill='#00ceff' />
                  </marker>
                  <marker
                    id='arrow-rose'
                    markerWidth='6'
                    markerHeight='6'
                    refX='5'
                    refY='3'
                    orient='auto'
                  >
                    <path d='M0,0 L0,6 L6,3 z' fill='#f43f5e' />
                  </marker>
                </defs>

                {/* Trigger → root ops (fan-out) */}
                {rootOps.map((rootOp) => {
                  const rp = getOpPos(rootOp)
                  const tIsH = triggerDir === 'h'
                  const rIsH = getOpDir(rootOp.id) === 'h'
                  const x1 = triggerPos.x + (tIsH ? TRIGGER_W : TRIGGER_W / 2)
                  const y1 = triggerPos.y + (tIsH ? TRIG_OUT_DY : TRIGGER_H)
                  const x2 = rp.x + (rIsH ? OP_IN_DX : OP_W / 2)
                  const y2 = rp.y + (rIsH ? OP_IN_DY : 0)
                  return (
                    <path
                      key={rootOp.id}
                      d={bezierPath(x1, y1, x2, y2)}
                      fill='none'
                      stroke='#94a3b8'
                      strokeWidth='1.5'
                      markerEnd='url(#arrow-slate)'
                    />
                  )
                })}

                {/* Op → resolve/reject edges */}
                {flow.operations.map((op) => {
                  const sp = getOpPos(op)
                  const sIsH = getOpDir(op.id) === 'h'
                  return (
                    <g key={op.id}>
                      {op.resolve &&
                        opMap.has(op.resolve) &&
                        (() => {
                          const tp = getOpPos(opMap.get(op.resolve)!)
                          const tIsH = getOpDir(op.resolve) === 'h'
                          const x1 = sp.x + (sIsH ? OP_RES_DX : Math.round(OP_W * 0.3))
                          const y1 = sp.y + (sIsH ? OP_RES_DY : OP_H)
                          return (
                            <path
                              d={bezierPath(
                                x1,
                                y1,
                                tp.x + (tIsH ? OP_IN_DX : OP_W / 2),
                                tp.y + (tIsH ? OP_IN_DY : 0)
                              )}
                              fill='none'
                              stroke='#00ceff'
                              strokeWidth='1.5'
                              markerEnd='url(#arrow-cyan)'
                            />
                          )
                        })()}
                      {op.reject &&
                        opMap.has(op.reject) &&
                        (() => {
                          const tp = getOpPos(opMap.get(op.reject)!)
                          const tIsH = getOpDir(op.reject) === 'h'
                          const x1 = sp.x + (sIsH ? OP_REJ_DX : Math.round(OP_W * 0.65))
                          const y1 = sp.y + (sIsH ? OP_REJ_DY : OP_H)
                          return (
                            <path
                              d={bezierPath(
                                x1,
                                y1,
                                tp.x + (tIsH ? OP_IN_DX : OP_W / 2),
                                tp.y + (tIsH ? OP_IN_DY : 0)
                              )}
                              fill='none'
                              stroke='#f43f5e'
                              strokeWidth='1.5'
                              markerEnd='url(#arrow-rose)'
                            />
                          )
                        })()}
                    </g>
                  )
                })}
              </svg>

              {/* Trigger node */}
              <TriggerNode
                trigger={flow.trigger}
                triggerOptions={flow.trigger_options}
                status={flow.status}
                triggerPos={triggerPos}
                nodeDir={triggerDir}
                onDirChange={changeTriggerDir}
                onAddFirst={addFirstOp}
                onPointerDown={handleTriggerPointerDown}
              />

              {/* Operation nodes */}
              {flow.operations.map((op) => {
                const pos = getOpPos(op)
                return (
                  <div key={op.id} className='group'>
                    {pendingDelete === op.id ? (
                      <div
                        style={{ position: 'absolute', left: pos.x, top: pos.y, width: OP_W }}
                        className='rounded-lg border border-red-200 bg-white dark:bg-card shadow-sm p-3 flex flex-col gap-2'
                      >
                        <p className='text-[12px] text-slate-700 font-medium'>
                          Remove <span className='font-semibold'>{op.name}</span>?
                        </p>
                        <div className='flex gap-1.5'>
                          <button
                            type='button'
                            onClick={() => deleteOp.mutate(op.id)}
                            className='flex-1 rounded bg-red-500 py-1 text-[11px] font-medium text-white hover:bg-red-600'
                          >
                            Remove
                          </button>
                          <button
                            type='button'
                            onClick={() => setPendingDelete(null)}
                            className='flex-1 rounded border py-1 text-[11px] hover:bg-slate-50 dark:hover:bg-muted'
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <OperationNode
                        op={{ ...op, ...pos }}
                        nodeDir={getOpDir(op.id)}
                        onDirChange={(d) => changeOpDir(op.id, d)}
                        onEdit={() => setEditingOp(op)}
                        onDelete={() => setPendingDelete(op.id)}
                        onAddResolve={() => addFromHandle(op.id, 'resolve')}
                        onAddReject={() => addFromHandle(op.id, 'reject')}
                        onPointerDown={(e) => handlePointerDown(e, op)}
                      />
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        </div>

        {/* Zoom controls (#624) */}
        <div className='absolute bottom-4 left-4 z-10 flex items-center overflow-hidden rounded-lg border border-slate-200 bg-white shadow-sm dark:border-slate-700 dark:bg-card'>
          <button
            type='button'
            onClick={() => applyZoom(scale - 0.1)}
            className='px-2.5 py-1.5 text-[13px] text-slate-500 hover:bg-slate-50 dark:hover:bg-muted'
            aria-label='Zoom out'
          >
            −
          </button>
          <button
            type='button'
            onClick={() => applyZoom(1)}
            title='Reset zoom to 100%'
            className='min-w-[46px] border-x border-slate-100 px-1.5 py-1.5 text-center text-[11px] tabular-nums text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-muted'
          >
            {Math.round(scale * 100)}%
          </button>
          <button
            type='button'
            onClick={() => applyZoom(scale + 0.1)}
            className='px-2.5 py-1.5 text-[13px] text-slate-500 hover:bg-slate-50 dark:hover:bg-muted'
            aria-label='Zoom in'
          >
            +
          </button>
          <button
            type='button'
            onClick={fitView}
            title='Fit all nodes in view'
            className='border-l border-slate-100 px-2.5 py-1.5 text-[11px] font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-muted'
          >
            Fit
          </button>
        </div>

        {/* Minimap (#624) — scaled node rects + draggable viewport window. */}
        <CanvasMinimap
          triggerPos={triggerPos}
          ops={flow.operations.map((op) => getOpPos(op))}
          viewport={viewport}
          scale={scale}
          onNavigate={(canvasX, canvasY) => {
            const el = scrollRef.current
            if (!el) return
            el.scrollLeft = canvasX * scale - el.clientWidth / 2
            el.scrollTop = canvasY * scale - el.clientHeight / 2
          }}
        />

        {flow.operations.length === 0 && (
          <div className='pointer-events-none absolute bottom-6 left-1/2 -translate-x-1/2 select-none rounded-full border border-slate-200 dark:border-slate-700 bg-white/80 dark:bg-card/80 backdrop-blur-sm px-4 py-2 text-[12px] text-slate-400 whitespace-nowrap'>
            Click{' '}
            <span className='font-mono bg-slate-100 dark:bg-muted px-1 rounded pointer-events-none'>
              +
            </span>{' '}
            on the trigger to add your first operation
          </div>
        )}
      </div>

      {editingOp && (
        <EditOperationDialog
          flowId={flowId}
          op={editingOp}
          open={!!editingOp}
          onOpenChange={(v) => {
            if (!v) setEditingOp(null)
          }}
        />
      )}

      {addOpState !== null && (
        <AddOperationDialog
          flowId={flowId}
          open
          onOpenChange={(v) => {
            if (!v) setAddOpState(null)
          }}
          sourceOpId={addOpState.sourceOpId}
          linkType={addOpState.linkType}
          defaultPosition={addOpState.defaultPosition}
        />
      )}
    </>
  )
}

// ─── Versions section ─────────────────────────────────────────────────────────

type FlowVersionRow = {
  id: number
  version: number
  created_at: string
  created_by: string | null
  first_name: string | null
  last_name: string | null
  user_email: string | null
}

function versionAuthor(v: FlowVersionRow): string {
  if (v.first_name || v.last_name) return [v.first_name, v.last_name].filter(Boolean).join(' ')
  return v.user_email ?? 'System'
}

interface FlowTestStep {
  key: string
  name: string
  type: string
  status: 'resolve' | 'reject' | 'async'
  preview?: unknown
}

interface FlowTestResult {
  steps: FlowTestStep[]
  output: Record<string, unknown>
  error: string | null
  dry_run: boolean
}

const STEP_STATUS_CLS: Record<FlowTestStep['status'], string> = {
  resolve:
    'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-400 dark:border-emerald-800',
  reject:
    'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/40 dark:text-red-400 dark:border-red-800',
  async:
    'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-400 dark:border-amber-800'
}

interface ReplayPreview {
  dry_run: boolean
  matched: number
  truncated: boolean
  skipped_deletes: number
  sample: Array<{ id: number; collection: string; action: string; item: string; timestamp: string }>
}
interface ReplayResult {
  dry_run: false
  executed: number
  failed: number
  missing: number
}

/**
 * Replay — re-run this event flow over a historical window ("the flow was
 * broken for three days"). Wraps POST /flows/:id/replay: Preview is a dry run
 * (count + sample, nothing executes); the real run fans out actual side
 * effects, so it sits behind the preview and an explicit confirm. Runs land
 * in the Run History panel below.
 */
function FlowReplaySection({ flowId }: { flowId: string }) {
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const toLocal = (d: Date) => {
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
  const [from, setFrom] = useState(() => toLocal(new Date(Date.now() - 3 * 24 * 3600 * 1000)))
  const [to, setTo] = useState(() => toLocal(new Date()))
  const [limit, setLimit] = useState('500')
  const [preview, setPreview] = useState<ReplayPreview | null>(null)
  const [result, setResult] = useState<ReplayResult | null>(null)
  const [confirming, setConfirming] = useState(false)

  const body = (dryRun: boolean) => ({
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    limit: Number(limit) || 500,
    dry_run: dryRun
  })

  const runPreview = useMutation({
    mutationFn: () =>
      api
        .post<{ data: ReplayPreview }>(`/flows/${flowId}/replay`, body(true))
        .then((r) => r.data.data),
    onSuccess: (data) => {
      setPreview(data)
      setResult(null)
      setConfirming(false)
    },
    onError: (err) =>
      toast.error(
        (err as { response?: { data?: { error?: string } } }).response?.data?.error ??
          'Preview failed'
      )
  })

  const runReplay = useMutation({
    mutationFn: () =>
      api
        .post<{ data: ReplayResult }>(`/flows/${flowId}/replay`, body(false))
        .then((r) => r.data.data),
    onSuccess: (data) => {
      setResult(data)
      setConfirming(false)
      queryClient.invalidateQueries({ queryKey: ['flow-runs', flowId] })
      toast.success(
        `Replayed ${formatNumber(data.executed)} write(s)${data.failed ? ` — ${formatNumber(data.failed)} failed` : ''}`
      )
    },
    onError: (err) => {
      setConfirming(false)
      toast.error(
        (err as { response?: { data?: { error?: string } } }).response?.data?.error ??
          'Replay failed'
      )
    }
  })

  return (
    <div className='rounded-xl border border-slate-200 bg-white dark:bg-slate-900 dark:border-slate-700'>
      <button
        type='button'
        onClick={() => setOpen((v) => !v)}
        className='flex w-full items-center justify-between px-5 py-4'
      >
        <div className='flex items-center gap-2'>
          <History className='h-4 w-4 text-slate-400' />
          <h2 className='text-[13px] font-semibold text-slate-900 dark:text-slate-100'>Replay</h2>
        </div>
        {open ? (
          <ChevronDown className='h-4 w-4 text-slate-400' />
        ) : (
          <ChevronRight className='h-4 w-4 text-slate-400' />
        )}
      </button>
      {open && (
        <div className='space-y-3 border-t border-slate-100 dark:border-border p-5'>
          <p className='text-[11px] leading-relaxed text-slate-500 dark:text-slate-400'>
            Re-run this flow for every matching write in a time window — catch-up after the flow was
            broken or inactive. Records are replayed with their CURRENT values; deletes are skipped.
          </p>
          <div className='grid grid-cols-2 gap-2'>
            <label className='space-y-1'>
              <span className='text-[11px] font-medium text-slate-500'>From</span>
              <input
                type='datetime-local'
                value={from}
                onChange={(e) => setFrom(e.target.value)}
                className='w-full rounded-md border border-slate-200 px-2 py-1.5 text-[12px] dark:border-border dark:bg-card'
              />
            </label>
            <label className='space-y-1'>
              <span className='text-[11px] font-medium text-slate-500'>To</span>
              <input
                type='datetime-local'
                value={to}
                onChange={(e) => setTo(e.target.value)}
                className='w-full rounded-md border border-slate-200 px-2 py-1.5 text-[12px] dark:border-border dark:bg-card'
              />
            </label>
          </div>
          <label className='flex items-center gap-2'>
            <span className='text-[11px] font-medium text-slate-500'>Max writes</span>
            <input
              type='number'
              min={1}
              max={1000}
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
              className='w-24 rounded-md border border-slate-200 px-2 py-1 text-[12px] tabular-nums dark:border-border dark:bg-card'
            />
          </label>
          <Button
            type='button'
            variant='outline'
            size='sm'
            disabled={runPreview.isPending}
            onClick={() => runPreview.mutate()}
            className='w-full'
          >
            {runPreview.isPending ? 'Scanning…' : 'Preview matching writes'}
          </Button>

          {preview && (
            <div className='space-y-2 rounded-lg border border-slate-200 p-3 dark:border-border'>
              <p className='text-[12px]'>
                <span className='font-semibold tabular-nums'>{formatNumber(preview.matched)}</span>{' '}
                matching write(s)
                {preview.truncated && (
                  <span className='ml-1 text-amber-600 dark:text-amber-400'>
                    (more exist — raise the limit or narrow the window)
                  </span>
                )}
                {preview.skipped_deletes > 0 && (
                  <span className='ml-1 text-slate-400'>
                    · {preview.skipped_deletes} delete(s) skipped
                  </span>
                )}
              </p>
              {preview.sample.length > 0 && (
                <div className='max-h-40 overflow-y-auto'>
                  <table className='w-full text-[11px] tabular-nums'>
                    <tbody>
                      {preview.sample.map((r) => (
                        <tr key={r.id} className='border-t border-slate-100 dark:border-border/60'>
                          <td className='py-1 pr-2 text-slate-500'>{r.action}</td>
                          <td className='py-1 pr-2'>{r.collection}</td>
                          <td className='py-1 pr-2 font-mono'>{r.item}</td>
                          <td className='py-1 text-slate-400'>
                            {new Date(r.timestamp).toLocaleString()}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {preview.matched > 0 &&
                (confirming ? (
                  <div className='flex items-center gap-2'>
                    <Button
                      type='button'
                      size='sm'
                      disabled={runReplay.isPending}
                      onClick={() => runReplay.mutate()}
                      className='flex-1 bg-amber-500 text-white hover:brightness-110'
                    >
                      {runReplay.isPending
                        ? 'Replaying…'
                        : `Yes — run ${preview.matched} flow run(s)`}
                    </Button>
                    <Button
                      type='button'
                      variant='outline'
                      size='sm'
                      onClick={() => setConfirming(false)}
                    >
                      Cancel
                    </Button>
                  </div>
                ) : (
                  <Button
                    type='button'
                    size='sm'
                    onClick={() => setConfirming(true)}
                    className='w-full'
                  >
                    Replay {preview.matched} write(s)…
                  </Button>
                ))}
            </div>
          )}

          {result && (
            <p className='text-[12px]'>
              Done —{' '}
              <span className='font-semibold tabular-nums'>{formatNumber(result.executed)}</span>{' '}
              executed
              {result.failed > 0 && (
                <span className='text-red-600 dark:text-red-400'>
                  {' '}
                  · {formatNumber(result.failed)} failed
                </span>
              )}
              {result.missing > 0 && (
                <span className='text-slate-400'>
                  {' '}
                  · {formatNumber(result.missing)} record(s) since deleted
                </span>
              )}
              . See Run History below.
            </p>
          )}
        </div>
      )}
    </div>
  )
}

function FlowTesterSection({
  flowId,
  trigger,
  defaultOpen = false
}: {
  flowId: string
  trigger: string
  /** ?test=1 — a draft flow made from an AI plan opens straight in the tester. */
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  const [payload, setPayload] = useState(() =>
    trigger === 'workflow-transition'
      ? JSON.stringify(
          {
            collection: 'workflows',
            item: 1,
            transition_label: 'Approve',
            from_state: { key: 'a', label: 'State A' },
            to_state: { key: 'b', label: 'State B' },
            comment: '',
            owners: [],
            owner_emails: 'owner@example.com'
          },
          null,
          2
        )
      : trigger === 'event'
        ? JSON.stringify(
            {
              collection: 'my_collection',
              action: 'create',
              keys: [],
              payload: {},
              previousData: {}
            },
            null,
            2
          )
        : '{}'
  )
  const [dryRun, setDryRun] = useState(true)
  const [result, setResult] = useState<FlowTestResult | null>(null)
  const [showOutput, setShowOutput] = useState(false)

  const runTest = useMutation({
    mutationFn: () => {
      let parsed: Record<string, unknown>
      try {
        parsed = payload.trim() ? JSON.parse(payload) : {}
      } catch {
        throw new Error('invalid-json')
      }
      return api
        .post<{ data: FlowTestResult }>(`/flows/${flowId}/test`, {
          payload: parsed,
          dry_run: dryRun
        })
        .then((r) => r.data.data)
    },
    onSuccess: (data) => setResult(data),
    onError: (err) =>
      toast.error(
        (err as Error).message === 'invalid-json' ? 'Payload is not valid JSON' : 'Test run failed'
      )
  })

  return (
    <div className='rounded-xl border border-slate-200 bg-white dark:bg-slate-900 dark:border-slate-700'>
      <button
        type='button'
        onClick={() => setOpen((v) => !v)}
        className='flex w-full items-center justify-between px-5 py-4'
      >
        <div className='flex items-center gap-2'>
          <Zap className='h-4 w-4 text-slate-400' />
          <h2 className='text-[13px] font-semibold text-slate-900 dark:text-slate-100'>Tester</h2>
        </div>
        {open ? (
          <ChevronDown className='h-4 w-4 text-slate-400' />
        ) : (
          <ChevronRight className='h-4 w-4 text-slate-400' />
        )}
      </button>
      {open && (
        <div className='space-y-3 border-t border-slate-100 dark:border-border p-5'>
          <div className='space-y-1.5'>
            <Label className='text-[12px]'>Trigger payload (JSON)</Label>
            <Textarea
              value={payload}
              onChange={(e) => setPayload(e.target.value)}
              rows={8}
              spellCheck={false}
              className='font-mono text-[11.5px] resize-y'
            />
          </div>
          <div className='flex items-center justify-between'>
            <label className='flex cursor-pointer items-center gap-2 text-[12px] text-slate-600 dark:text-slate-400'>
              <Switch checked={dryRun} onCheckedChange={setDryRun} />
              Dry run — render mail/API calls without sending
            </label>
            <Button
              size='sm'
              onClick={() => runTest.mutate()}
              disabled={runTest.isPending}
              className='gap-1.5'
            >
              <Zap className='h-3.5 w-3.5' />
              {runTest.isPending ? 'Running…' : 'Run test'}
            </Button>
          </div>
          {!dryRun && (
            <p className='rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-700 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-400'>
              Live mode: mail, notifications, webhooks and external API calls really fire.
            </p>
          )}
          {result && (
            <div className='space-y-2'>
              {result.error && (
                <pre className='overflow-auto rounded-lg bg-red-50 p-2.5 font-mono text-[11px] text-red-700 dark:bg-red-950/40 dark:text-red-400'>
                  {result.error}
                </pre>
              )}
              {result.steps.length === 0 && !result.error && (
                <p className='text-[12px] text-slate-400'>No operations executed.</p>
              )}
              {result.steps.map((step, i) => (
                <div
                  // biome-ignore lint/suspicious/noArrayIndexKey: trace is positional
                  key={i}
                  className='rounded-lg border border-slate-200 dark:border-border p-2.5'
                >
                  <div className='flex items-center gap-2'>
                    <span
                      className={cn(
                        'inline-flex items-center rounded border px-1.5 py-0.5 text-[10px] font-semibold',
                        STEP_STATUS_CLS[step.status]
                      )}
                    >
                      {step.status}
                    </span>
                    <span className='text-[12px] font-medium text-slate-700 dark:text-foreground'>
                      {step.name}
                    </span>
                    <OpTypeBadge type={step.type} />
                  </div>
                  {step.preview != null && (
                    <pre className='mt-2 max-h-48 overflow-auto rounded-lg bg-slate-900 p-2.5 font-mono text-[10.5px] text-slate-100'>
                      {JSON.stringify(step.preview, null, 2)}
                    </pre>
                  )}
                </div>
              ))}
              <button
                type='button'
                onClick={() => setShowOutput((v) => !v)}
                className='text-[11.5px] font-medium text-slate-500 hover:text-slate-700 dark:hover:text-slate-300'
              >
                {showOutput ? 'Hide' : 'Show'} final flow data
              </button>
              {showOutput && (
                <pre className='max-h-56 overflow-auto rounded-lg bg-slate-900 p-2.5 font-mono text-[10.5px] text-slate-100'>
                  {JSON.stringify(result.output, null, 2)}
                </pre>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

type FlowFieldChange = { field: string; from: unknown; to: unknown }
type FlowVersionDiff = {
  flow: FlowFieldChange[]
  operations: {
    added: Array<Record<string, unknown>>
    removed: Array<Record<string, unknown>>
    changed: Array<{ id: string; label: string; fields: FlowFieldChange[] }>
  }
}
function diffValue(v: unknown): string {
  if (v == null || v === '') return '∅'
  if (typeof v === 'object') {
    const j = JSON.stringify(v)
    return j.length > 120 ? `${j.slice(0, 117)}…` : j
  }
  const str = String(v)
  return str.length > 120 ? `${str.slice(0, 117)}…` : str
}
// #87 — what changed between a version and the live flow (or another version).
function FlowVersionDiffPanel({
  flowId,
  version,
  versions,
  onClose
}: {
  flowId: string
  version: number
  versions: FlowVersionRow[]
  onClose: () => void
}) {
  const [against, setAgainst] = useState<string>('current')
  const { data, isLoading } = useQuery({
    queryKey: ['flow-version-diff', flowId, version, against],
    queryFn: () =>
      api
        .get<{ data: { from_version: number; to: string; diff: FlowVersionDiff } }>(
          `/flows/${flowId}/versions/${version}/diff`,
          { params: { against } }
        )
        .then((r) => r.data.data)
  })
  const diff = data?.diff
  const total = diff
    ? diff.flow.length +
      diff.operations.added.length +
      diff.operations.removed.length +
      diff.operations.changed.length
    : 0
  const opLabel = (o: Record<string, unknown>) =>
    String(o.name ?? o.key ?? o.type ?? o.id ?? 'operation')
  return (
    <div
      data-flow-version-diff={version}
      className='mt-2 rounded-lg border border-slate-200 bg-slate-50 p-3 text-[11.5px] dark:border-border dark:bg-muted/40'
    >
      <div className='flex items-center gap-2'>
        <span className='font-semibold text-slate-700 dark:text-foreground'>v{version} →</span>
        <SimpleSelect
          value={against}
          onChange={setAgainst}
          ariaLabel='Compare against'
          className='h-6 w-auto rounded border-slate-200 bg-white px-1.5 text-[11px] dark:border-border dark:bg-background'
          options={[
            { value: 'current', label: 'Current flow' },
            ...versions
              .filter((v) => v.version !== version)
              .map((v) => ({ value: String(v.version), label: `v${v.version}` }))
          ]}
        />
        {diff && (
          <span className='text-slate-400'>
            {total === 0 ? 'no differences' : `${total} difference${total === 1 ? '' : 's'}`}
          </span>
        )}
        <button
          type='button'
          onClick={onClose}
          className='ml-auto rounded p-0.5 text-slate-400 hover:bg-slate-200 hover:text-slate-700 dark:hover:bg-muted'
          aria-label='Close diff'
        >
          <X className='h-3.5 w-3.5' />
        </button>
      </div>
      {isLoading ? (
        <Skeleton className='mt-2 h-10 rounded' />
      ) : !diff ? null : total === 0 ? (
        <p className='mt-2 text-slate-400'>These two definitions are identical.</p>
      ) : (
        <div className='mt-2 space-y-2'>
          {diff.flow.length > 0 && (
            <div>
              <div className='text-[10px] font-semibold uppercase tracking-wide text-slate-400'>
                Flow
              </div>
              {diff.flow.map((c) => (
                <div
                  key={c.field}
                  className='flex flex-wrap items-baseline gap-1.5 py-0.5'
                  data-diff-field={c.field}
                >
                  <span className='font-mono text-slate-600 dark:text-slate-300'>{c.field}</span>
                  <span className='text-red-600/80 line-through dark:text-red-400/80'>
                    {diffValue(c.from)}
                  </span>
                  <span className='text-emerald-700 dark:text-emerald-400'>{diffValue(c.to)}</span>
                </div>
              ))}
            </div>
          )}
          {diff.operations.added.map((o) => (
            <div
              key={`a${String(o.id)}`}
              className='flex items-center gap-1.5'
              data-diff-op='added'
            >
              <span className='rounded bg-emerald-50 px-1 text-[10px] font-semibold text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400'>
                added
              </span>
              <span className='text-slate-700 dark:text-foreground'>{opLabel(o)}</span>
              <span className='text-slate-400'>{String(o.type ?? '')}</span>
            </div>
          ))}
          {diff.operations.removed.map((o) => (
            <div
              key={`r${String(o.id)}`}
              className='flex items-center gap-1.5'
              data-diff-op='removed'
            >
              <span className='rounded bg-red-50 px-1 text-[10px] font-semibold text-red-700 dark:bg-red-500/10 dark:text-red-400'>
                removed
              </span>
              <span className='text-slate-700 dark:text-foreground'>{opLabel(o)}</span>
              <span className='text-slate-400'>{String(o.type ?? '')}</span>
            </div>
          ))}
          {diff.operations.changed.map((c) => (
            <div key={`c${c.id}`} data-diff-op='changed'>
              <div className='flex items-center gap-1.5'>
                <span className='rounded bg-amber-50 px-1 text-[10px] font-semibold text-amber-700 dark:bg-amber-500/10 dark:text-amber-400'>
                  changed
                </span>
                <span className='text-slate-700 dark:text-foreground'>{c.label}</span>
              </div>
              {c.fields.map((f) => (
                <div key={f.field} className='ml-4 flex flex-wrap items-baseline gap-1.5 py-0.5'>
                  <span className='font-mono text-slate-600 dark:text-slate-300'>{f.field}</span>
                  <span className='text-red-600/80 line-through dark:text-red-400/80'>
                    {diffValue(f.from)}
                  </span>
                  <span className='text-emerald-700 dark:text-emerald-400'>{diffValue(f.to)}</span>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function FlowVersionsSection({ flowId }: { flowId: string }) {
  const queryClient = useQueryClient()
  const [confirmVersion, setConfirmVersion] = useState<number | null>(null)
  const [diffVersion, setDiffVersion] = useState<number | null>(null)

  const { data: versions, isLoading } = useQuery({
    queryKey: ['flow-versions', flowId],
    queryFn: () =>
      api.get<{ data: FlowVersionRow[] }>(`/flows/${flowId}/versions`).then((r) => r.data.data)
  })

  const restoreMut = useMutation({
    mutationFn: (version: number) =>
      api.post(`/flows/${flowId}/versions/${version}/restore`).then((r) => r.data),
    onSuccess: (_data, version) => {
      setConfirmVersion(null)
      toast.success(`Restored version ${version}`)
      queryClient.invalidateQueries({ queryKey: ['flows', flowId] })
      queryClient.invalidateQueries({ queryKey: ['flows'] })
      queryClient.invalidateQueries({ queryKey: ['flow-versions', flowId] })
    },
    onError: () => toast.error('Failed to restore version')
  })

  return (
    <div className='rounded-xl border border-slate-200 bg-white dark:bg-slate-900 dark:border-slate-700 p-5 space-y-3'>
      <div className='flex items-center gap-2'>
        <History className='h-4 w-4 text-slate-400' />
        <h2 className='text-[13px] font-semibold text-slate-900 dark:text-slate-100'>Versions</h2>
        {versions && versions.length > 0 && (
          <span className='ml-auto rounded-full bg-slate-100 dark:bg-muted px-2 py-0.5 text-[10px] font-semibold text-slate-500 dark:text-muted-foreground'>
            {versions.length}
          </span>
        )}
      </div>
      {isLoading ? (
        <div className='space-y-2'>
          <Skeleton className='h-8 rounded' />
          <Skeleton className='h-8 rounded' />
        </div>
      ) : !versions || versions.length === 0 ? (
        <p className='text-[12px] text-slate-400'>
          No versions yet. A version is captured automatically before each change to the trigger or
          operations.
        </p>
      ) : (
        <div className='divide-y divide-slate-100 dark:divide-border'>
          {versions.map((v) => (
            <div key={v.id} className='py-2'>
              <div className='flex items-center gap-2'>
                <span className='font-mono text-[11px] font-semibold text-slate-700 dark:text-foreground shrink-0'>
                  v{v.version}
                </span>
                <span className='min-w-0 flex-1 truncate text-[11.5px] text-slate-500 dark:text-muted-foreground'>
                  {versionAuthor(v)}
                </span>
                <span className='shrink-0 text-[10.5px] text-slate-400'>
                  {formatRelative(v.created_at)}
                </span>
              </div>
              <div className='mt-1 flex items-center justify-end gap-1.5'>
                {confirmVersion === v.version ? (
                  <>
                    <span className='text-[10.5px] text-slate-500'>Restore this version?</span>
                    <Button
                      size='sm'
                      variant='destructive'
                      className='h-5 px-2 text-[10.5px]'
                      disabled={restoreMut.isPending}
                      onClick={() => restoreMut.mutate(v.version)}
                    >
                      {restoreMut.isPending ? 'Restoring…' : 'Yes, restore'}
                    </Button>
                    <Button
                      size='sm'
                      variant='outline'
                      className='h-5 px-2 text-[10.5px]'
                      onClick={() => setConfirmVersion(null)}
                    >
                      Cancel
                    </Button>
                  </>
                ) : (
                  <>
                    <button
                      type='button'
                      data-flow-version-diff-btn={v.version}
                      onClick={() => setDiffVersion(diffVersion === v.version ? null : v.version)}
                      className={`rounded px-1.5 py-0.5 text-[10.5px] transition-colors hover:bg-slate-50 hover:text-slate-700 dark:hover:bg-muted ${diffVersion === v.version ? 'text-slate-700 dark:text-foreground' : 'text-slate-400'}`}
                    >
                      Diff
                    </button>
                    <button
                      type='button'
                      onClick={() => setConfirmVersion(v.version)}
                      className='rounded px-1.5 py-0.5 text-[10.5px] text-slate-400 transition-colors hover:bg-slate-50 hover:text-slate-700 dark:hover:bg-muted'
                    >
                      Restore
                    </button>
                  </>
                )}
              </div>
              {diffVersion === v.version && (
                <FlowVersionDiffPanel
                  flowId={flowId}
                  version={v.version}
                  versions={versions}
                  onClose={() => setDiffVersion(null)}
                />
              )}
            </div>
          ))}
        </div>
      )}
      <p className='text-[10.5px] text-slate-400'>
        Restoring snapshots the current state first, then replaces the flow and its operations.
      </p>
    </div>
  )
}

// ─── Main page ────────────────────────────────────────────────────────────────

export function FlowEditPage() {
  const { id } = useParams<{ id: string }>()
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const goBack = useGoBack('/flows')
  const queryClient = useQueryClient()
  const [view, setView] = useState<EditorView>('editor')

  const { data: flow, isLoading } = useQuery({
    queryKey: ['flows', id],
    queryFn: () => api.get(`/flows/${id}`).then((r) => r.data.data as Flow),
    enabled: !!id
  })

  const { data: registeredTriggers } = useQuery({
    queryKey: ['flow-registered-triggers'],
    queryFn: () =>
      api
        .get<{
          data: Array<{
            type: string
            label: string
            description?: string
            fields?: Array<{
              key: string
              label: string
              type: string
              options?: Array<{ value: string; label: string }>
              placeholder?: string
              required?: boolean
              description?: string
              defaultValue?: unknown
            }>
          }>
        }>('/flows/registered-triggers')
        .then((r) => r.data.data),
    staleTime: 60_000
  })

  const [form, setForm] = useState<
    Partial<Flow & { trigger_options: Record<string, unknown> | null }>
  >({})

  const name = form.name ?? flow?.name ?? ''
  const description = form.description ?? flow?.description ?? ''
  const trigger = form.trigger ?? flow?.trigger ?? 'manual'
  const status = form.status ?? flow?.status ?? 'active'
  const accountability = form.accountability ?? flow?.accountability ?? 'all'

  const triggerOptions: Record<string, unknown> =
    form.trigger_options != null
      ? form.trigger_options
      : form.trigger == null || form.trigger === flow?.trigger
        ? ((flow?.trigger_options ?? {}) as Record<string, unknown>)
        : {}

  function setTriggerOptions(opts: Record<string, unknown>) {
    setForm((p) => ({ ...p, trigger_options: opts }))
  }

  function handleTriggerChange(v: string) {
    setForm((p) => ({ ...p, trigger: v, trigger_options: null }))
  }

  // #3080 — turning on a flow whose mail / notification steps reach many people asks first.
  const [audienceAsk, setAudienceAsk] = useState<AudiencePreview | null>(null)
  const lastFlowBody = useRef<Partial<Flow> | null>(null)
  // rt4 #14 — another administrator's save to this flow: a quiet line, never a silent reload,
  // and a save made from the older copy is refused (409) instead of overwriting theirs.
  const { user } = useAuth()
  const { change, clear: clearChange } = useConfigWatch('flow', id, { meId: user?.id })
  const [stale, setStale] = useState(false)
  const formDirty = Object.entries(form).some(
    ([k, v]) => JSON.stringify(v ?? null) !== JSON.stringify((flow as never)?.[k] ?? null)
  )
  const showTheirs = () => {
    void queryClient.invalidateQueries({ queryKey: ['flows', id] })
    clearChange()
    setStale(false)
  }
  const updateFlow = useMutation({
    mutationFn: (body: Partial<Flow> & { confirm_audience?: boolean; __force?: boolean }) => {
      const { __force, ...rest } = body
      return api
        .patch(`/flows/${id}`, rest, {
          headers: __force ? {} : configBaseRevHeaders(flow?.updated_at)
        })
        .then((r) => r.data)
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['flows', id] })
      queryClient.invalidateQueries({ queryKey: ['flows'] })
      setAudienceAsk(null)
      setStale(false)
      clearChange()
      toast.success('Flow saved')
    },
    onError: (err) => {
      if (isConfigStale(err)) {
        setStale(true)
        return
      }
      const ask = audienceConfirmFromError(err)
      if (ask) {
        setAudienceAsk(ask)
        return
      }
      toast.error('Failed to save flow')
    }
  })

  const triggerManually = useMutation({
    mutationFn: () => api.post(`/flows/${id}/trigger`).then((r) => r.data),
    onSuccess: () => toast.success('Flow triggered'),
    onError: () => toast.error('Failed to trigger flow')
  })

  function handleSave() {
    const body: Partial<Flow> = {
      name,
      description: description || null,
      trigger,
      status,
      accountability,
      trigger_options: form.trigger_options ?? flow?.trigger_options ?? null
    }
    lastFlowBody.current = body
    setAudienceAsk(null)
    updateFlow.mutate(body)
  }

  return (
    <div className='flex flex-1 min-h-0 flex-col'>
      {/* Header */}
      <div className='shrink-0 border-b border-slate-200 dark:border-border bg-white dark:bg-card px-6 py-3'>
        <div className='flex items-center justify-between'>
          <div className='flex items-center gap-2'>
            <button
              type='button'
              onClick={goBack}
              className='flex items-center gap-1.5 rounded-lg p-1 text-slate-400 transition-colors hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-700'
            >
              <ArrowLeft className='h-4 w-4' />
            </button>
            <span className='text-[13px] text-slate-400'>/</span>
            <span className='text-[13px] font-medium text-slate-500'>Flows</span>
            <span className='text-[13px] text-slate-400'>/</span>
            {isLoading ? (
              <Skeleton className='h-4 w-32' />
            ) : (
              <span className='text-[13px] font-semibold text-slate-900 dark:text-foreground'>
                {flow?.name ?? 'Flow'}
              </span>
            )}
          </div>
          <div className='flex items-center gap-2'>
            {/* #12 — every recorded change to this flow. */}
            {flow && id && <ConfigHistoryButton collection='nivaro_flows' item={id} />}
            {flow && (
              <button
                type='button'
                onClick={() =>
                  setForm((p) => ({
                    ...p,
                    status: (p.status ?? flow.status) === 'active' ? 'inactive' : 'active'
                  }))
                }
                className={cn(
                  'flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[12px] font-medium transition-colors',
                  (form.status ?? flow.status) === 'active'
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-400'
                    : 'border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 dark:border-border dark:bg-muted dark:text-slate-400'
                )}
              >
                <span
                  className={cn(
                    'h-1.5 w-1.5 rounded-full',
                    (form.status ?? flow.status) === 'active' ? 'bg-emerald-500' : 'bg-slate-400'
                  )}
                />
                {(form.status ?? flow.status) === 'active' ? 'Active' : 'Inactive'}
              </button>
            )}
            {/* Flow shadow mode (#354): full logic runs DRY — side-effect ops
                render but never send; runs log with a 'shadow:' trigger. */}
            {flow && (
              <button
                type='button'
                onClick={() =>
                  setForm((p) => ({
                    ...p,
                    shadow_mode: !(
                      (p as { shadow_mode?: boolean }).shadow_mode ??
                      (flow as { shadow_mode?: boolean }).shadow_mode
                    )
                  }))
                }
                data-tip='Shadow mode: the flow runs log-only (dry) — a trial period before it acts for real'
                className={cn(
                  'flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[12px] font-medium transition-colors',
                  ((form as { shadow_mode?: boolean }).shadow_mode ??
                    (flow as { shadow_mode?: boolean }).shadow_mode)
                    ? 'border-violet-200 bg-violet-50 text-violet-700 hover:bg-violet-100 dark:border-violet-500/40 dark:bg-violet-500/10 dark:text-violet-300'
                    : 'border-slate-200 bg-slate-50 text-slate-500 hover:bg-slate-100 dark:border-border dark:bg-muted dark:text-slate-400'
                )}
              >
                {((form as { shadow_mode?: boolean }).shadow_mode ??
                (flow as { shadow_mode?: boolean }).shadow_mode)
                  ? 'Shadow (dry)'
                  : 'Shadow off'}
              </button>
            )}
            {status === 'active' && trigger === 'manual' && flow && (
              <Button
                size='sm'
                variant='outline'
                onClick={() => triggerManually.mutate()}
                disabled={triggerManually.isPending}
                className='gap-1.5'
              >
                <Zap className='h-3.5 w-3.5' />
                {triggerManually.isPending ? 'Running…' : 'Run Flow'}
              </Button>
            )}
            <Button
              size='sm'
              variant='outline'
              onClick={async () => {
                try {
                  await exportFlow(id!)
                } catch {
                  toast.error('Export failed')
                }
              }}
            >
              <Download className='mr-1.5 h-3.5 w-3.5' /> Export
            </Button>
            <Button size='sm' onClick={handleSave} disabled={updateFlow.isPending}>
              {updateFlow.isPending ? 'Saving…' : 'Save'}
            </Button>
          </div>
        </div>
        {audienceAsk && (
          <AudienceConfirmPanel
            className='mt-3'
            preview={audienceAsk}
            busy={updateFlow.isPending}
            onConfirm={() => {
              if (lastFlowBody.current)
                updateFlow.mutate({ ...lastFlowBody.current, confirm_audience: true })
            }}
            onCancel={() => setAudienceAsk(null)}
          />
        )}
      </div>
      <ConfigChangeStrip
        change={change}
        stale={stale}
        dirty={formDirty}
        onShow={showTheirs}
        onSaveAnyway={() => {
          if (lastFlowBody.current) updateFlow.mutate({ ...lastFlowBody.current, __force: true })
        }}
        onDismiss={() => {
          clearChange()
          setStale(false)
        }}
      />

      <DiagramTabs value={view} onChange={setView} />

      {isLoading ? (
        <div className='flex-1 p-6 space-y-4 max-w-xl'>
          <Skeleton className='h-40 w-full rounded-xl' />
          <Skeleton className='h-32 w-full rounded-xl' />
        </div>
      ) : !flow ? (
        <div className='flex-1 flex items-center justify-center text-[13px] text-slate-400'>
          Flow not found.
        </div>
      ) : view === 'diagram' ? (
        <FlowDiagram
          flowId={id!}
          name={flow.name}
          trigger={flow.trigger}
          triggerOptions={flow.trigger_options}
          operations={flow.operations}
        />
      ) : (
        <div className='flex flex-1 min-h-0 overflow-hidden'>
          {/* Settings panel */}
          <aside className='w-[340px] shrink-0 overflow-y-auto border-r border-slate-200 dark:border-border bg-white dark:bg-card p-5 space-y-5'>
            <div className='space-y-4'>
              <div className='space-y-1.5'>
                <Label htmlFor='edit-name' className='text-[12px]'>
                  Name
                </Label>
                <Input
                  id='edit-name'
                  value={name}
                  onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
                  placeholder='Flow name'
                  className='h-8 text-[13px]'
                />
              </div>
              <div className='space-y-1.5'>
                <Label htmlFor='edit-description' className='text-[12px]'>
                  Description
                </Label>
                <Textarea
                  id='edit-description'
                  value={description ?? ''}
                  onChange={(e) => setForm((p) => ({ ...p, description: e.target.value }))}
                  placeholder='What does this flow do?'
                  rows={2}
                  className='resize-none text-[13px]'
                />
                <ConfigReadBack
                  kind='flow'
                  sentences={describeFlow({
                    trigger,
                    trigger_options: triggerOptions,
                    operations: flow?.operations ?? []
                  })}
                />
              </div>
              <div className='space-y-1.5'>
                <Label htmlFor='edit-trigger' className='text-[12px]'>
                  Trigger
                </Label>
                <Select value={trigger} onValueChange={handleTriggerChange}>
                  <SelectTrigger id='edit-trigger' className='h-8 text-[13px]'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value='manual'>Manual</SelectItem>
                    <SelectItem value='schedule'>Schedule (cron)</SelectItem>
                    <SelectItem value='event'>Event (item hooks)</SelectItem>
                    <SelectItem value='webhook'>Webhook (inbound HTTP)</SelectItem>
                    {(registeredTriggers ?? []).length > 0 && (
                      <>
                        <div className='my-1 border-t border-slate-100 dark:border-border' />
                        {(registeredTriggers ?? []).map((t) => (
                          <SelectItem
                            key={t.type}
                            value={t.type}
                            title={t.description || undefined}
                          >
                            {t.label}
                          </SelectItem>
                        ))}
                      </>
                    )}
                  </SelectContent>
                </Select>
              </div>
              <div className='space-y-1.5'>
                <Label htmlFor='edit-accountability' className='text-[12px]'>
                  Accountability
                </Label>
                <Select
                  value={accountability ?? 'all'}
                  onValueChange={(v) => setForm((p) => ({ ...p, accountability: v }))}
                >
                  <SelectTrigger id='edit-accountability' className='h-8 text-[13px]'>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value='all'>All (track activity)</SelectItem>
                    <SelectItem value='activity'>Activity only</SelectItem>
                    <SelectItem value='null'>None</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            {trigger === 'schedule' && (
              <CronEditor
                value={(triggerOptions?.cron as string) ?? ''}
                nextRun={flow.next_run}
                onChange={(cron) => setTriggerOptions({ cron })}
              />
            )}
            {trigger === 'event' && (
              <EventTriggerEditor
                options={triggerOptions as Partial<EventTriggerOptions>}
                onChange={(o) => setTriggerOptions(o as unknown as Record<string, unknown>)}
              />
            )}
            {trigger === 'webhook' && (
              <WebhookTriggerEditor
                flowId={id!}
                options={triggerOptions as Partial<WebhookTriggerOptions>}
                onChange={(o) => setTriggerOptions(o as unknown as Record<string, unknown>)}
              />
            )}
            {trigger === 'manual' && (
              <ManualTriggerEditor
                options={triggerOptions as Partial<ManualTriggerOptions>}
                onChange={(o) => setTriggerOptions(o as unknown as Record<string, unknown>)}
              />
            )}
            {(() => {
              const extTrigger = (registeredTriggers ?? []).find((t) => t.type === trigger)
              if (!extTrigger) return null
              if (!extTrigger.fields?.length)
                return (
                  <div className='space-y-1 rounded-lg border border-slate-200 dark:border-border bg-slate-50 dark:bg-muted/30 px-3 py-2 text-[11px] text-slate-500'>
                    <p>
                      Extension trigger: <span className='font-semibold'>{extTrigger.label}</span>.
                      No configuration required.
                    </p>
                    {extTrigger.description && (
                      <p className='text-slate-400'>{extTrigger.description}</p>
                    )}
                  </div>
                )
              return (
                <div className='space-y-3'>
                  <p className='text-[11px] font-medium text-slate-500'>
                    {extTrigger.label} Options
                  </p>
                  {extTrigger.fields.map((field) =>
                    field.type === 'boolean' ? (
                      <div
                        key={field.key}
                        className='flex items-center justify-between rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2.5'
                      >
                        <div>
                          <Label className='cursor-pointer text-[12px]'>{field.label}</Label>
                          {field.description && (
                            <p className='text-[11px] text-slate-400'>{field.description}</p>
                          )}
                        </div>
                        <Switch
                          checked={
                            (triggerOptions[field.key] as boolean) ??
                            (field.defaultValue as boolean) ??
                            false
                          }
                          onCheckedChange={(v) =>
                            setTriggerOptions({ ...triggerOptions, [field.key]: v })
                          }
                        />
                      </div>
                    ) : (
                      <div key={field.key} className='space-y-1.5'>
                        <Label className='text-[12px]'>
                          {field.label}
                          {field.required && <span className='text-red-500 ml-0.5'>*</span>}
                        </Label>
                        {field.type === 'select' ? (
                          <Select
                            value={String(triggerOptions[field.key] ?? field.defaultValue ?? '')}
                            onValueChange={(v) =>
                              setTriggerOptions({ ...triggerOptions, [field.key]: v })
                            }
                          >
                            <SelectTrigger className='h-8 text-[13px]'>
                              <SelectValue placeholder={field.placeholder} />
                            </SelectTrigger>
                            <SelectContent>
                              {(field.options ?? []).map((o) => (
                                <SelectItem key={o.value} value={o.value}>
                                  {o.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        ) : field.type === 'textarea' || field.type === 'json' ? (
                          <Textarea
                            value={String(triggerOptions[field.key] ?? field.defaultValue ?? '')}
                            onChange={(e) =>
                              setTriggerOptions({ ...triggerOptions, [field.key]: e.target.value })
                            }
                            placeholder={field.placeholder}
                            className={cn(
                              'resize-none text-[13px]',
                              field.type === 'json' && 'font-mono text-[12px]'
                            )}
                            rows={3}
                            spellCheck={false}
                          />
                        ) : field.type === 'number' ? (
                          <Input
                            type='number'
                            value={String(triggerOptions[field.key] ?? field.defaultValue ?? '')}
                            onChange={(e) =>
                              setTriggerOptions({
                                ...triggerOptions,
                                [field.key]: Number(e.target.value)
                              })
                            }
                            placeholder={field.placeholder}
                            className='h-8 text-[13px]'
                          />
                        ) : (
                          <Input
                            value={String(triggerOptions[field.key] ?? field.defaultValue ?? '')}
                            onChange={(e) =>
                              setTriggerOptions({ ...triggerOptions, [field.key]: e.target.value })
                            }
                            placeholder={field.placeholder}
                            className='h-8 text-[13px]'
                          />
                        )}
                        {field.description && (
                          <p className='text-[11px] text-slate-400'>{field.description}</p>
                        )}
                      </div>
                    )
                  )}
                </div>
              )
            })()}

            {id && (
              <FlowTesterSection
                flowId={id}
                trigger={trigger}
                defaultOpen={searchParams.get('test') === '1'}
              />
            )}
            {id && trigger === 'event' && <FlowReplaySection flowId={id} />}
            {id && <FlowVersionsSection flowId={id} />}
            {id && <FlowRunsPanel flowId={id} />}
          </aside>

          {/* Canvas */}
          {id && <FlowCanvas flow={flow} flowId={id} />}
        </div>
      )}
    </div>
  )
}
