import { singularNoun, spacedWords } from '../integration-error-explain.js'

/**
 * Plain words for the admin partner trail (services/partner/admin-insights.ts partnerTrail): one
 * sentence per row, said after the person's name ("signed in with an emailed code", "opened
 * Quote #7"). Never a stored code, a JSON detail or a raw collection name.
 *
 * Partner rows (nivaro_partner_activity) and the core's own activity actions have fixed words
 * here. An extension names its own activity actions (`ctx.partners.registerTrailLabels`): the
 * keys are its actions as it logs them (`vendor-portal-view`), stored by the core with the
 * extension prefix (`efp-ops:vendor-portal-view`); `{record}` in a label is the record ("Vendor
 * bid #2", "a record" when the row names none). An action nobody named reads as its own words.
 */

/** Registered extension labels: extension id → (stored action → label). Same for every app. */
const registered = new Map<string, Map<string, string>>()
const LABELS_PER_EXTENSION = 100
const LABEL_MAX = 120

export function registerTrailLabels(extId: string, labels: Record<string, unknown>): void {
  if (!labels || typeof labels !== 'object') return
  const own = new Map<string, string>()
  for (const [key, value] of Object.entries(labels)) {
    if (own.size >= LABELS_PER_EXTENSION) break
    if (typeof value !== 'string' || !value.trim() || !key.trim()) continue
    own.set(`${extId}:${key.trim()}`.toLowerCase(), value.trim().slice(0, LABEL_MAX))
  }
  registered.set(String(extId), own)
}

export function unregisterTrailLabels(extId: string): void {
  registered.delete(String(extId))
}

/** Tests only. */
export function _resetTrailLabels(): void {
  registered.clear()
}

function registeredLabel(action: string): string | null {
  const key = action.toLowerCase()
  for (const own of registered.values()) {
    const label = own.get(key)
    if (label) return label
  }
  return null
}

/** "vendor_bids", "7" → "Vendor bid #7"; null without a collection. */
export function recordWords(collection: string | null, item: string | null): string | null {
  if (!collection) return null
  const noun = singularNoun(collection)
  return item ? `${noun} #${item}` : noun
}

// A function replacer: `$&`, `$1` … in a record id stay as written.
const fill = (label: string, record: string | null) =>
  label.replace(/\{record\}/g, () => record ?? 'a record')

/** A stored detail / comment as an object when it is JSON, else null. */
export function jsonObject(v: unknown): Record<string, unknown> | null {
  if (typeof v !== 'string') return v && typeof v === 'object' ? (v as never) : null
  const t = v.trim()
  if (!t.startsWith('{')) return null
  try {
    const o = JSON.parse(t)
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null
  } catch {
    return null
  }
}

/** Whether a stored text is a code or structured data rather than a sentence for a person. */
export function looksRaw(text: string | null): boolean {
  if (!text) return true
  const t = text.trim()
  return (
    t === '' ||
    t.startsWith('{') ||
    t.startsWith('[') ||
    /^[a-z0-9]+(?:[_:-][a-z0-9]+)+$/i.test(t) ||
    t === 'partner authenticator'
  )
}

const SIGN_IN_METHOD: Record<string, string> = {
  email: 'signed in with an emailed code',
  totp: 'signed in with an authenticator app',
  setup: 'signed in for the first time'
}

/** What a partner row (nivaro_partner_activity) says, after the person's name. */
export function partnerRowWords(
  action: string,
  record: string | null,
  detail: Record<string, unknown> | null,
  extra: { member?: string | null; invitee?: string | null } = {}
): string {
  const on = (verb: string, alone: string) => (record ? `${verb} ${record}` : alone)
  const method = typeof detail?.method === 'string' ? detail.method : ''
  const member = extra.member || 'a team member'
  switch (action) {
    case 'sign_in':
      return SIGN_IN_METHOD[method] ?? 'signed in'
    case 'read':
      return on('opened', 'opened a record')
    case 'download':
      return on('downloaded a file from', 'downloaded a file')
    case 'create':
      return on('created', 'created a record')
    case 'update':
      return on('changed', 'changed a record')
    case 'move':
      return record ? `moved ${record} to its next step` : 'moved a record to its next step'
    case 'comment':
      return on('commented on', 'commented')
    case 'upload':
      return on('uploaded a file to', 'uploaded a file')
    case 'share':
      return on('shared', 'shared a record')
    case 'unshare':
      return on('stopped sharing', 'stopped sharing a record')
    case 'invite':
      return extra.invitee ? `invited ${extra.invitee}` : 'invited a colleague'
    case 'team_change':
      if (detail?.kind === 'admin_on') return `made ${member} an organisation admin`
      if (detail?.kind === 'admin_off') return `took organisation admin away from ${member}`
      if (detail?.status === 'disabled') return `turned off ${member}'s access`
      return 'changed the team'
    case 'profile':
      return 'changed their profile'
    case 'factor_change':
      if (method === 'totp') return 'set up an authenticator app'
      if (method === 'end_other_sessions') return 'signed out of their other sessions'
      return 'changed their sign-in step'
    case 'chat_send':
      return 'sent a chat message'
    case 'chat_upload':
      return 'shared a file in chat'
    case 'huddle_join':
      return 'joined a call'
    case 'huddle_leave':
      return 'left a call'
    default:
      return fallbackWords(action, record)
  }
}

const ACTIVITY_WORDS: Record<string, string> = {
  login: 'signed in',
  logout: 'signed out',
  'login-refused': 'was refused at sign-in',
  totp_enabled: 'turned on an authenticator app',
  create: 'created {record}',
  update: 'changed {record}',
  delete: 'deleted {record}',
  comment: 'commented on {record}',
  share: 'shared {record}',
  unshare: 'stopped sharing {record}',
  'file-download': 'downloaded a file',
  chat_send: 'sent a chat message',
  chat_upload: 'shared a file in chat'
}

/** What an activity-log row says, after the person's name; `known` = the words are fixed (the
 *  stored comment then adds nothing). */
export function activityRowWords(
  action: string,
  record: string | null
): { words: string; known: boolean } {
  const ext = registeredLabel(action)
  if (ext) return { words: fill(ext, record), known: true }
  const core = ACTIVITY_WORDS[action]
  if (core) {
    const words = fill(core, record)
    return {
      words: core === 'downloaded a file' && record ? `${words} from ${record}` : words,
      known: true
    }
  }
  return { words: fallbackWords(action, record), known: false }
}

/** An action nobody named: its own words ("efp-ops:vendor-portal-view" → "vendor portal view"). */
function fallbackWords(action: string, record: string | null): string {
  const bare = action.includes(':') ? action.slice(action.indexOf(':') + 1) : action
  const words = spacedWords(bare).toLowerCase().trim() || 'did something'
  return record ? `${words} · ${record}` : words
}
