import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Liquid } from 'liquidjs'
import nodemailer from 'nodemailer'
import { config } from '../config.js'
import { db } from '../db/index.js'
import { registerAppKeyed } from './app-forget.js'
import { chainFields } from './chain-columns.js'
import { encodeDeferredSnippet } from './deferred-snippet.js'
import { perAppJobs } from './deployment-mode.js'
import { decryptValue, isEncrypted } from './encryption.js'
import {
  HUB_BRAND,
  HUB_PRODUCT_NAME,
  hubStandaloneCached,
  inkOn,
  isStockProjectName
} from './hub/brand.js'
import { newMessageId, recordSend } from './inbound-mail/message-id.js'
import { useZonedDates } from './liquid-dates.js'
import {
  applySenderName,
  brandTemplateContext,
  DEFAULT_ACCENT,
  DEFAULT_SENDER_NAME,
  type MailBrand,
  type MailBrandingLookup,
  normalizeMailLogo,
  resolveMailBranding
} from './mail-branding.js'
import { markNoResend } from './mail-no-resend.js'
import { resendFields } from './mail-resends.js'
import { retryFields } from './mail-retry-state.js'
import { stampMailRecordLinks } from './mail-since-links.js'
import { filterSuppressed, recordBouncesFromError } from './mail-suppressions.js'
import type { NotifyCategory } from './notification-channels.js'
import { overlaySettings } from './settings-overrides.js'
import { currentTenantKey } from './tenant-rooms.js'
import { noteChannel, noteChannelRedirect } from './traffic-taps/channels.js'

const __dirname = fileURLToPath(new URL('.', import.meta.url))

// ─── Pluggable template roots ────────────────────────────────────────────────
// Core templates live in api/templates/mail; extensions may ship their own
// under <extension>/templates/mail (auto-registered by the extension loader).
// LiquidJS resolves lookups in root-array order, so a later-registered
// extension root WINS — including for `{% layout 'base' %}` — which is how a
// deployment rebrands every email (chrome + overrides) without forking core.

const CORE_TEMPLATE_ROOT = join(__dirname, '../../templates/mail')
let templateRoots: string[] = [CORE_TEMPLATE_ROOT]

// ─── Output escaping (M27, security audit 2026-10-27) ────────────────────────
// Every `{{ value }}` a mail template prints is HTML-escaped, so a record value, a comment or a
// name can never add markup to an email. What the APP built as HTML (the `html` fragment
// sendRawMail wraps, the brand values mail-branding.ts already escaped) travels as SafeHtml and
// prints as is — in core templates, extension templates and DB overrides alike — and core
// templates also mark those spots `| raw`. `| escape` stays a single escape (it is registered
// as a raw-marking filter). MAIL_OUTPUT_ESCAPE=off restores the old unescaped engine.

/** An app-built HTML fragment (or a value the app already escaped): printed as is. */
export class SafeHtml {
  constructor(readonly html: string) {}
  toString(): string {
    return this.html
  }
}

/** Marks a trusted, app-built HTML string so the escaping mail engine prints it as is. */
export function safeHtml(html: string): SafeHtml {
  return new SafeHtml(html)
}

export function mailOutputEscapeEnabled(): boolean {
  return (process.env.MAIL_OUTPUT_ESCAPE ?? '').trim().toLowerCase() !== 'off'
}

type FilterFn = (this: unknown, v: unknown, ...args: unknown[]) => unknown

/** The mail Liquid engine over `roots`. Exported for the template-parity test. */
export function buildMailEngine(roots: string[], escapeOutput = mailOutputEscapeEnabled()): Liquid {
  if (!escapeOutput) return useZonedDates(new Liquid({ root: [...roots], extname: '.liquid' }))
  let builtinEscape: FilterFn | null = null
  const outputEscape = function (this: unknown, v: unknown): string {
    if (v instanceof SafeHtml) return v.html
    return String((builtinEscape as FilterFn).call(this, v))
  }
  const engine = new Liquid({ root: [...roots], extname: '.liquid', outputEscape })
  builtinEscape = engine.filters.escape as FilterFn
  const builtinEscapeOnce = engine.filters.escape_once as FilterFn
  // `{{ x | escape }}` already escaped: the auto-escape must not run a second time.
  engine.registerFilter('escape', { handler: builtinEscape, raw: true })
  engine.registerFilter('escape_once', { handler: builtinEscapeOnce, raw: true })
  return useZonedDates(engine)
}

/** Brand values arrive escaped by mail-branding.ts: carry them as SafeHtml. */
function trustedBrand(ctx: Record<string, unknown>): Record<string, unknown> {
  const brand = ctx.brand as Record<string, unknown> | undefined
  if (!brand || typeof brand !== 'object') return ctx
  const out: Record<string, unknown> = { ...brand }
  for (const key of ['logo', 'sender_name', 'footer']) {
    const v = out[key]
    if (typeof v === 'string' && v !== '') out[key] = safeHtml(v)
  }
  return { ...ctx, brand: out }
}

const brandCtx = (brand: MailBrand) => trustedBrand(brandTemplateContext(brand))

// Dates format in the instance zone, never the container's UTC (liquid-dates.ts).
function buildEngine(): Liquid {
  return buildMailEngine(templateRoots)
}

let engine = buildEngine()

// ─── Standalone Hub mail chrome ──────────────────────────────────────────────
// A standalone Nivaro Hub (HUB=on, no app data: services/hub/standalone.ts) sends its mail in its
// own chrome: templates/mail-hub/base.liquid is consulted after any extension's templates and
// BEFORE core, so every template's `{% layout 'base' %}` lands on the Hub layout (an extension's
// own base.liquid rebrand still wins), and the From name says "Nivaro Hub". Only there: a regular
// install, and a Hub that also holds app data, keep the stock chrome. An operator's own branding
// (logo, sender name, colour) still wins over the Hub defaults. Sends and previews (template
// editor, mail-type harness, draft preview) take the same chrome (mailChrome).

/** Signal amber: the Hub's accent (admin hub-brand.css), the rule under the mail header. */
export const HUB_MAIL_ACCENT = '#f5a623'
const HUB_MAIL_ROOT = join(__dirname, '../../templates/mail-hub')
let hubEngine: Liquid | null = null

function hubMailEngine(): Liquid {
  if (!hubEngine)
    hubEngine = buildMailEngine([
      ...templateRoots.filter((r) => r !== CORE_TEMPLATE_ROOT),
      HUB_MAIL_ROOT,
      CORE_TEMPLATE_ROOT
    ])
  return hubEngine
}

/** The Hub defaults over a resolved brand: only the values nobody chose are replaced. */
export function hubMailBrand(brand: MailBrand, markUrl: string | null): MailBrand {
  // "Nivaro", the database default "Nivaro CMS" or nothing = a name nobody chose.
  const stockName =
    brand.sender_name === DEFAULT_SENDER_NAME || isStockProjectName(brand.sender_name)
  return {
    ...brand,
    logo: brand.logo ?? (markUrl ? normalizeMailLogo(markUrl) : null),
    color: brand.color.toLowerCase() === DEFAULT_ACCENT ? HUB_MAIL_ACCENT : brand.color,
    sender_name: stockName ? HUB_PRODUCT_NAME : brand.sender_name,
    from_name: brand.from_name ?? HUB_PRODUCT_NAME
  }
}

/** Which chrome a send uses: the Hub's on a standalone Hub, else the stock one (unchanged). */
export async function mailChrome(
  brand: MailBrand,
  deps: { standalone?: () => Promise<boolean>; markUrl?: () => Promise<string | null> } = {}
): Promise<{
  brand: MailBrand
  engine: Liquid
  hub: boolean
  /** Extra template values the Hub layout reads (the HUB badge's ink, by contrast). */
  extra: Record<string, unknown>
}> {
  let standalone = false
  try {
    standalone = await (deps.standalone ?? hubStandaloneCached)()
  } catch {
    standalone = false
  }
  if (!standalone) return { brand, engine, hub: false, extra: {} }
  const markUrl = await (deps.markUrl ?? hubMailMarkUrl)()
  const hubBrand = hubMailBrand(brand, markUrl)
  return {
    brand: hubBrand,
    engine: hubMailEngine(),
    hub: true,
    extra: { hub_badge_ink: inkOn(hubBrand.color) }
  }
}

/** The Hub mark's absolute address (a mail client fetches it without a session). */
async function hubMailMarkUrl(): Promise<string | null> {
  try {
    const { adminBaseUrl } = await import('../admin-base.js')
    const base = (adminBaseUrl() ?? '').replace(/\/+$/, '')
    return /^https?:\/\//i.test(base) ? `${base}${HUB_BRAND.mailMark}` : null
  } catch {
    return null
  }
}

/** Register an extension's mail-template directory (highest precedence wins —
 *  last registered is consulted first, core is always the final fallback). */
export function registerMailTemplateRoot(dir: string): void {
  if (templateRoots.includes(dir)) return
  templateRoots = [dir, ...templateRoots]
  engine = buildEngine()
  hubEngine = null
}

// DB override layer (#18): a nivaro_mail_templates row shadows the file
// template of the same name — rebranding an email no longer needs a deploy.
// 60s cache; busted by the mail-templates routes on save/revert. Per app (currentTenantKey()):
// on a shared deployment each app brands its own mail.
const overrideCache = registerAppKeyed(new Map<string, { at: number; map: Map<string, string> }>())
/** Drop cached overrides: the current app's, or every app's outside one. */
export function bustMailTemplateOverrides(): void {
  const app = currentTenantKey()
  if (app) overrideCache.delete(app)
  else overrideCache.clear()
}
async function getTemplateOverride(name: string): Promise<string | null> {
  const app = currentTenantKey()
  let hit = overrideCache.get(app)
  if (!hit || Date.now() - hit.at > 60_000) {
    try {
      const rows = (await db('nivaro_mail_templates').select('name', 'body')) as Array<{
        name: string
        body: string
      }>
      hit = { at: Date.now(), map: new Map(rows.map((r) => [r.name, r.body])) }
    } catch {
      // Table may not exist yet mid-migration — file templates carry on.
      hit = { at: Date.now(), map: new Map() }
    }
    overrideCache.set(app, hit)
  }
  return hit.map.get(name) ?? null
}

/** Render a mail template by name — DB override first, then the pluggable
 *  file roots. Overrides still resolve `{% layout 'base' %}` against the
 *  roots, so an override keeps the branded chrome unless it replaces it. */
export async function renderMailTemplate(
  template: string,
  data?: Record<string, unknown>,
  opts?: { brand?: MailBrand }
): Promise<string> {
  const { ctx, engine } = await withBrand(data, {}, opts?.brand)
  const override = await getTemplateOverride(template)
  if (override !== null) {
    return engine.parseAndRender(override, ctx)
  }
  return engine.renderFile(template, ctx)
}

/** Mail branding (#1463): base.liquid reads `brand` off the context. It is
 *  always resolved here (explicit workspace → record's workspace →
 *  recipient's → instance, with the harness's render scope honoured when the
 *  lookup names no workspace) and spread LAST, so template data can never
 *  supply an unescaped `brand` of its own. */
async function withBrand(
  data: Record<string, unknown> | undefined,
  lookup: MailBrandingLookup,
  brand?: MailBrand
): Promise<{ ctx: Record<string, unknown>; engine: Liquid }> {
  // The same chrome a send would take (a standalone Hub previews its own layout).
  const chrome = await mailChrome(brand ?? (await resolveMailBranding(lookup)))
  const ctx = trustedBrand(brandTemplateContext(chrome.brand))
  return { ctx: { ...(data ?? {}), ...ctx, ...chrome.extra }, engine: chrome.engine }
}

/** Wrap a bare HTML fragment in the branded `message` chrome — the same wrap
 *  sendRawMail applies — for callers that need the finished document without
 *  sending it (the mail-type harness preview). */
export async function wrapMailFragment(
  html: string,
  title?: string | null,
  extra?: Record<string, unknown>
): Promise<string> {
  if (/<html[\s>]/i.test(html)) return html
  try {
    const { ctx, engine } = await withBrand(extra, {})
    return await engine.renderFile('message', {
      ...ctx,
      html: safeHtml(html),
      title: title ?? null
    })
  } catch {
    return html
  }
}

/** Origins this instance's own apps answer on: the admin build
 *  (adminBaseUrl), PUBLIC_URL and the registered portal / frontend app. */
export async function isOwnAppUrl(url: string): Promise<boolean> {
  const originOf = (u: string | null | undefined) => {
    try {
      const p = new URL(String(u ?? '').trim())
      return p.protocol === 'http:' || p.protocol === 'https:' ? p.origin.toLowerCase() : null
    } catch {
      return null
    }
  }
  const want = originOf(url)
  if (!want) return false
  const own = new Set<string>()
  try {
    const { adminBaseUrl } = await import('../admin-base.js')
    const a = originOf(adminBaseUrl())
    if (a) own.add(a)
  } catch {
    /* no admin host known */
  }
  const pub = originOf(config.PUBLIC_URL)
  if (pub) own.add(pub)
  try {
    const { portalRegistration } = await import('./app-links.js')
    const portal = originOf((await portalRegistration())?.base)
    if (portal) own.add(portal)
  } catch {
    /* no portal registered */
  }
  return own.has(want)
}

/** A Profile link opens on the notification rules card (ProfileView scrolls to the hash), not
 *  the top of the page — "Change how you're notified" should land on the rules (army 11). */
export function toRulesCard(url: string): string {
  return /\/profile\/?$/.test(url) ? `${url.replace(/\/$/, '')}#notification-rules` : url
}

/**
 * The "why me" footer context: `why` + a link to the recipient's
 * notification rules in the app THEY use (portal vs admin). A single
 * recipient resolves by address; a list resolves with no recipient (portal
 * when configured). Best-effort — a lookup failure just drops the link.
 */
export async function whyContext(
  to: string | string[],
  why?: string | null,
  /** The sender's own rules link (a mail that belongs to one app — the EFP
   *  invoice reminder's links are all portal links): one host per mail
   *  (army9 b13), instead of the recipient's usual app. */
  rulesUrl?: string | null
): Promise<{ why?: string; rules_url?: string }> {
  const text = String(why ?? '').trim()
  if (!text) return {}
  // Only a link into one of this instance's own apps: a webhook-triggered
  // flow's payload is outside input (Fable review M8).
  if (typeof rulesUrl === 'string' && (await isOwnAppUrl(rulesUrl)))
    return { why: text, rules_url: toRulesCard(rulesUrl.trim()) }
  try {
    const { linkTo, userIdForEmail } = await import('./app-links.js')
    const list = (Array.isArray(to) ? to : String(to).split(/[,;]/))
      .map((s) => s.trim())
      .filter(Boolean)
    const userId = list.length === 1 ? await userIdForEmail(list[0]) : null
    const rules_url = toRulesCard(await linkTo('profile', {}, { recipientUserId: userId }))
    return { why: text, rules_url }
  } catch {
    return { why: text }
  }
}

/** Render an UNSAVED draft body (editor preview) through the engine — layout
 *  tags resolve against the file roots exactly like a stored override. */
export async function previewMailBody(
  body: string,
  data?: Record<string, unknown>
): Promise<string> {
  const { ctx, engine } = await withBrand(data, {})
  return engine.parseAndRender(body, ctx)
}

/** The file template's source (for the editor's baseline + revert preview). */
export async function readFileTemplate(name: string): Promise<string | null> {
  const { readFile } = await import('node:fs/promises')
  for (const root of templateRoots) {
    try {
      return await readFile(join(root, `${name}.liquid`), 'utf8')
    } catch {
      /* next root */
    }
  }
  return null
}

/** Template names available across every registered root. */
export async function listFileTemplates(): Promise<string[]> {
  const { readdir } = await import('node:fs/promises')
  const names = new Set<string>()
  for (const root of templateRoots) {
    try {
      for (const f of await readdir(root)) {
        if (f.endsWith('.liquid')) names.add(f.replace(/\.liquid$/, ''))
      }
    } catch {
      /* extension root may be absent in this deployment */
    }
  }
  return [...names].sort()
}

export interface SmtpConfig {
  host: string
  port: number
  secure: boolean
  user: string | null
  pass: string | null
  from: string
  testMode: boolean
  testRecipient: string | null
  testAllowlist: string[]
  /** MAIL_CATCH_HOST / MAIL_CATCH_PORT: in test mode, mail for recipients outside the allowlist
   *  goes here, addressed as it was (a catch inbox such as Mailpit), instead of being redirected
   *  to the test recipient or dropped. Env only, so a restored database cannot change it. */
  catchHost: string | null
  catchPort: number
  /** "[STAGING]" etc. — prefixed onto every outgoing subject when set, so
   *  recipients always know which instance is talking. Null = no prefix. */
  envLabel: string | null
}

/** A saved SMTP password: stored plain by Settings → Email, or sealed (enc:v1) with the app's key
 *  when a move to a Hub shared deployment kept the server's env mail settings (move-carry.ts).
 *  One that does not open reads as no password (the relay then refuses, visibly in the mail log). */
function savedSmtpPass(raw: unknown): string | null {
  const v = typeof raw === 'string' ? raw : null
  if (!v || !isEncrypted(v)) return v
  try {
    return decryptValue(v)
  } catch {
    return null
  }
}

/**
 * Resolves SMTP config — DB values win over env vars when set.
 * Env vars remain the fallback so existing deployments continue to work.
 */
export async function getSmtpConfig(): Promise<SmtpConfig> {
  try {
    const row = await overlaySettings(
      (await db('nivaro_settings')
        .select(
          'smtp_host',
          'smtp_port',
          'smtp_user',
          'smtp_pass',
          'smtp_from',
          'smtp_secure',
          'mail_test_mode',
          'mail_test_recipient',
          'mail_test_allowlist',
          'environment_label'
        )
        .orderBy('id', 'asc')
        .first()) as Record<string, unknown> | undefined
    )

    const savedHost = String(row?.smtp_host ?? '').trim()
    // Hub shared deployment: an app with a saved relay uses only its own saved sign-in, port and
    // security — never the deployment's SMTP_USER / SMTP_PASSWORD sent to the app's relay (a
    // sealed password that does not open is no password, never the deployment's).
    const own = savedHost !== '' && perAppJobs()
    const host = savedHost || config.SMTP_HOST
    const port = (row?.smtp_port as number | null) ?? (own ? 587 : config.SMTP_PORT)
    const user = (row?.smtp_user as string | null) || (own ? null : config.SMTP_USER || null)
    const pass = savedSmtpPass(row?.smtp_pass) || (own ? null : config.SMTP_PASSWORD || null)
    const from = (row?.smtp_from as string | null) || config.MAIL_FROM
    const secure =
      row?.smtp_secure != null
        ? row.smtp_secure === 1 || row.smtp_secure === true
        : own
          ? false
          : config.SMTP_SECURE

    const envLabel = String(row?.environment_label ?? '').trim() || null
    return { host, port, secure, user, pass, from, envLabel, ...resolveTestMode(row) }
  } catch {
    // DB not ready during startup — fall back to env vars
    return {
      host: config.SMTP_HOST,
      port: config.SMTP_PORT,
      secure: config.SMTP_SECURE,
      user: config.SMTP_USER || null,
      pass: config.SMTP_PASSWORD || null,
      from: config.MAIL_FROM,
      envLabel: null,
      ...resolveTestMode(undefined)
    }
  }
}

// ─── Mail test mode ──────────────────────────────────────────────────────────
// Dev/staging safety net: when enabled, every outgoing mail is redirected to a
// single test inbox instead of its real recipients. The env vars WIN over the
// settings row so a staging box restored from a prod backup (test bit off)
// stays protected. (Read via process.env, not config.ts, deliberately.)

/** "[STAGING] [TEST — was: x] Subject" — the environment always leads. */
function withEnvLabel(smtp: SmtpConfig, subject: string): string {
  return smtp.envLabel ? `[${smtp.envLabel}] ${subject}` : subject
}

function envBool(v: string | undefined): boolean {
  return v === '1' || v?.toLowerCase() === 'true'
}

function resolveTestMode(row: Record<string, unknown> | undefined): {
  testMode: boolean
  testRecipient: string | null
  testAllowlist: string[]
  catchHost: string | null
  catchPort: number
} {
  const dbMode = row?.mail_test_mode === 1 || row?.mail_test_mode === true
  // MODE: env OR settings — env wins so a prod-DB restore into staging can
  // never flip test mode off. RECIPIENT: the source that turned test mode ON
  // supplies it. Settings on → the Settings field is authoritative (empty =
  // non-allowlisted mail is DROPPED, never the env address — an operator
  // clears the field to stop receiving other people's mail, 2026-09-11). Settings off
  // and env forcing the mode → the env recipient (the prod-restore case).
  const testMode = envBool(process.env.MAIL_TEST_MODE) || dbMode
  const dbRecipient = String(row?.mail_test_recipient ?? '').trim()
  const testRecipient = dbMode
    ? dbRecipient || null
    : dbRecipient || process.env.MAIL_TEST_RECIPIENT || null
  const testAllowlist = String(row?.mail_test_allowlist ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
  const catchHost = process.env.MAIL_CATCH_HOST?.trim() || null
  const catchPort = Number(process.env.MAIL_CATCH_PORT) || 1025
  return { testMode, testRecipient, testAllowlist, catchHost, catchPort }
}

/**
 * One bare address: `local@domain.tld`, nothing else — no display name, angle brackets, quotes,
 * spaces, commas or a second address (2026-12-02). nodemailer picks an address out of a messy
 * entry ("evil@x.test allowed@corp.test" goes to evil@x.test), so anything an allowlist, the
 * bounce list or the inactive-person check judges as a whole string must be this shape first.
 */
export function isBareAddress(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > 254) return false
  return /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(value)
}

function isAllowlisted(email: string, allowlist: string[]): boolean {
  const e = email.trim().toLowerCase()
  // A messy entry is never allowlisted (it is redirected / caught / dropped like any other).
  if (!isBareAddress(e)) return false
  return allowlist.some((a) => (a.startsWith('@') ? e.endsWith(a) : e === a))
}

/**
 * Apply test-mode redirection to a recipient set. Exported for tests.
 * Returns null when the mail should be DROPPED (test mode on, nothing
 * allowlisted, and no test recipient configured). With a catch host, the
 * recipients outside the allowlist come back in `caught`, unchanged: they go
 * to the catch inbox and nothing is redirected or dropped.
 */
export function applyMailTestMode(
  smtp: Pick<SmtpConfig, 'testMode' | 'testRecipient' | 'testAllowlist'> &
    Partial<Pick<SmtpConfig, 'catchHost'>>,
  to: string | string[],
  subject: string
): { to: string[]; subject: string; redirected: string[]; caught: string[] } | null {
  const recipients = (Array.isArray(to) ? to : String(to).split(','))
    .map((s) => s.trim())
    .filter(Boolean)
  if (!smtp.testMode) return { to: recipients, subject, redirected: [], caught: [] }

  const kept = recipients.filter((r) => isAllowlisted(r, smtp.testAllowlist))
  const redirected = recipients.filter((r) => !isAllowlisted(r, smtp.testAllowlist))
  if (redirected.length === 0) return { to: kept, subject, redirected: [], caught: [] }
  if (smtp.catchHost) return { to: kept, subject, redirected: [], caught: redirected }

  if (!smtp.testRecipient) {
    if (kept.length === 0) return null
    return {
      to: kept,
      subject: `[TEST — dropped: ${redirected.join(', ')}] ${subject}`,
      redirected,
      caught: []
    }
  }
  const finalTo = [...new Set([...kept, smtp.testRecipient])]
  return {
    to: finalTo,
    subject: `[TEST — was: ${redirected.join(', ')}] ${subject}`,
    redirected,
    caught: []
  }
}

/**
 * Daily-digest deferral: recipients whose preferences.email_digest is 'daily'
 * are pulled OUT of the send and captured in nivaro_deferred_emails — the
 * daily action digest flushes them as one summary. Applied AFTER test-mode
 * routing so staging redirection still wins. Fails open: any error sends
 * normally (losing a digest entry beats losing the email).
 */

/**
 * Drop addresses belonging to accounts that have left — suspended, or redacted
 * under a deletion request. A suspended person cannot act on what we send, and
 * mailing a redacted one is the part that actually matters legally.
 *
 * Matched by address because that is all a mail call carries; an address with
 * no user row is left alone, since plenty of legitimate recipients (vendors,
 * distribution lists) are not users at all. A lookup failure delivers rather
 * than silently swallowing the mail.
 */
export async function dropInactiveRecipients(
  to: string[],
  /** See MailOptions.rolePicked: machine accounts are skipped only among these. */
  rolePicked?: boolean | string[]
): Promise<{ kept: string[]; skipped: Array<{ address: string; reason: string }> }> {
  const byRole = new Set(
    Array.isArray(rolePicked) ? rolePicked.map((a) => String(a).trim().toLowerCase()) : []
  )
  const pickedByRole = (email: string) => rolePicked === true || byRole.has(email)
  if (to.length === 0) return { kept: to, skipped: [] }
  try {
    const rows = (await db('nivaro_users')
      .whereIn(
        db.raw('LOWER(email)') as never,
        to.map((a) => a.toLowerCase())
      )
      .select('email', 'status', 'is_redacted', 'account_kind')) as Array<{
      email: string | null
      status?: string | null
      is_redacted?: boolean | number
      account_kind?: string | null
    }>
    const blocked = new Map<string, string>()
    for (const r of rows) {
      const redacted = r.is_redacted === true || r.is_redacted === 1
      const suspended = String(r.status ?? '').toLowerCase() === 'suspended'
      // A machine identity (integration / service / agent account) is never a person: it is
      // never mailed as a record's creator, owner or subscriber (role-picked addresses only;
      // an address an admin configured still gets its mail — review rev11-api) (army 11: the legacy LinX
      // integration mailbox got "Approve — PW26-80906 …" as the workflow's creator).
      // Placeholders stand in for people and keep their old handling.
      const machine =
        !!r.account_kind &&
        r.account_kind !== 'placeholder' &&
        pickedByRole(String(r.email ?? '').toLowerCase())
      if (redacted || suspended || machine)
        blocked.set(
          String(r.email ?? '').toLowerCase(),
          machine
            ? 'machine account (not a person)'
            : redacted
              ? 'account redacted'
              : 'account suspended'
        )
    }
    if (blocked.size === 0) return { kept: to, skipped: [] }
    return {
      kept: to.filter((a) => !blocked.has(a.toLowerCase())),
      skipped: to
        .filter((a) => blocked.has(a.toLowerCase()))
        .map((a) => ({ address: a, reason: blocked.get(a.toLowerCase())! }))
    }
  } catch {
    return { kept: to, skipped: [] }
  }
}

/**
 * One mail-log row per recipient a send left out on purpose — suspended /
 * redacted accounts, and people whose rules say "No email" for this category —
 * so "why didn't X get it?" has an answer on the record's Mail tab (army 4,
 * 2026-11-05: three suspended owners and the opt-outs left no row at all).
 * Logged as 'dropped' with a `skipped: <reason>` error (the suppression rows'
 * convention), never as a separate status: the delivery board and mail-log
 * filter know the four statuses only.
 */
async function logSkipped(
  skipped: Array<{ address: string; reason: string }>,
  subject: string,
  ctx: {
    template?: string | null
    collection?: string | null
    item?: string | number | null
    resendOf?: number | null
    resentBy?: string | null
  }
): Promise<void> {
  for (const s of skipped) {
    await logMail(s.address, subject, 'dropped', { ...ctx, error: `skipped: ${s.reason}` })
  }
}

export const NO_EMAIL_REASON = 'their notification rules turn email off for this'
/** A CC whose mail had no To left (inactive, bounced, or held back by test mode). */
export const NO_TO_REASON = 'no To recipient left (a copy is never sent alone)'

async function applyDigestDeferral(
  recipients: string[],
  subject: string,
  htmlOrText: string,
  skip?: boolean,
  explicitCategory?: NotifyCategory,
  senderCadence?: boolean,
  /** Filled with the addresses left out because their rules say "No email". */
  offOut?: string[],
  /** The record the mail is about: the daily summary links the held line to it. */
  record?: {
    collection?: string | null
    item?: string | number | null
    notification?: number | null
  }
): Promise<string[]> {
  if (skip || recipients.length === 0) return recipients
  try {
    const lower = recipients.map((r) => r.toLowerCase())
    const users = (await db('nivaro_users')
      .whereRaw(`LOWER(email) IN (${lower.map(() => '?').join(',')})`, lower)
      .select('id', 'email', 'preferences')) as Array<{
      id: string
      email: string
      preferences: string | Record<string, unknown> | null
    }>
    if (users.length === 0) return recipients
    const daily = new Map<string, string>()
    const off = new Set<string>()
    const {
      inQuietHours,
      classifyNotification,
      emailModeFor,
      getNotifyPrefs,
      isCriticalSubject,
      quietOverridden
    } = await import('./notification-channels.js')
    const category = explicitCategory ?? classifyNotification(subject)
    const critical = isCriticalSubject(subject)
    for (const u of users) {
      let prefs: Record<string, unknown> | null = null
      try {
        prefs =
          typeof u.preferences === 'string' ? JSON.parse(u.preferences) : (u.preferences ?? null)
      } catch {
        prefs = null
      }
      // #3077 — the person's own rules over their role's defaults (cached per person).
      const np = ((await getNotifyPrefs(u.id).catch(() => null)) ??
        prefs?.notification_prefs ??
        null) as Parameters<typeof emailModeFor>[0]
      // Per-category email mode (the profile's notification rules), falling
      // back to the account-wide instant/daily default. Critical subjects
      // (SLA escalations, maintenance, monitor failures) always send now.
      // Precedence: a sender that already chose the cadence (a subscription
      // set to Instantly) beats the category's "Daily summary" default — the
      // per-subscription setting is the more specific one. "No email" and
      // quiet hours still apply; critical subjects always send now.
      const categoryMode = critical
        ? 'instant'
        : emailModeFor(np, category, prefs?.['email_digest'])
      const mode = senderCadence && categoryMode === 'daily' ? 'instant' : categoryMode
      if (mode === 'off') {
        off.add(u.email.toLowerCase())
        continue
      }
      if (mode === 'daily') daily.set(u.email.toLowerCase(), u.id)
      else if (!critical) {
        // Quiet hours defer email the same way daily-digest prefs do — the
        // digest flush delivers everything held overnight — unless the person
        // let this category through their quiet hours (#78).
        try {
          if (np && inQuietHours(np) && !quietOverridden(np, category))
            daily.set(u.email.toLowerCase(), u.id)
        } catch {
          // never let a prefs read break mail
        }
      }
    }
    const kept = off.size > 0 ? recipients.filter((r) => !off.has(r.toLowerCase())) : recipients
    if (offOut && off.size > 0) offOut.push(...recipients.filter((r) => off.has(r.toLowerCase())))
    if (daily.size === 0) return kept
    // The useful sentence + the record, not the stripped page (services/deferred-snippet.ts).
    const snippet = encodeDeferredSnippet(htmlOrText, record)
    const now = new Date()
    const deferredRows = kept
      .filter((r) => daily.has(r.toLowerCase()))
      .map((r) => ({
        user: daily.get(r.toLowerCase())!,
        email: r,
        subject: subject.slice(0, 500),
        snippet,
        created_at: now
      }))
    if (deferredRows.length > 0) await db('nivaro_deferred_emails').insert(deferredRows)
    return kept.filter((r) => !daily.has(r.toLowerCase()))
  } catch (err) {
    console.warn(
      '[mail] digest deferral failed — sending normally:',
      err instanceof Error ? err.message : err
    )
    return recipients
  }
}

/**
 * SMTP time limits (ms). Bounded so one send can never outlive the automatic-retry send lock
 * (services/mail-retry.ts SEND_LOCK_TTL_S, kept well above their sum): connect 30 s, greeting
 * 30 s, and 60 s of silence on an open socket (nodemailer's defaults are 2 min / 30 s / 10 min).
 */
export const SMTP_TIMEOUTS = {
  connectionTimeout: 30_000,
  greetingTimeout: 30_000,
  socketTimeout: 60_000
} as const

function buildTransporter(smtp: SmtpConfig) {
  return nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    ...SMTP_TIMEOUTS,
    ...(smtp.user ? { auth: { user: smtp.user, pass: smtp.pass ?? '' } } : {})
  })
}

/**
 * Test mode with a catch host: the mail for recipients outside the allowlist goes to the catch
 * inbox, addressed to them as it was, never to them. Logged 'dropped' with where it went (they do
 * not receive it). Throws like any SMTP failure; callers run it BEFORE the real send so a retry
 * never mails the allowlisted recipients twice.
 */
async function sendCaught(
  smtp: SmtpConfig,
  caught: string[],
  message: Record<string, unknown>,
  log: {
    subject: string
    template: string | null | undefined
    body: string
    collection?: string | null
    item?: string | number | null
    resendOf?: number | null
    resentBy?: string | null
  }
): Promise<number | null> {
  const where = `caught in ${smtp.catchHost}:${smtp.catchPort} (MAIL_CATCH_HOST)`
  noteChannelRedirect('mail', caught.length)
  try {
    await buildCatchTransporter(smtp).sendMail({
      ...message,
      to: caught,
      headers: { ...(message.headers as object | undefined), 'X-Tags': 'caught' }
    })
  } catch (err) {
    // Never stamped for an automatic retry (migration 536): a replay of a diverted send could
    // reach the real recipients once test mode is off.
    await logMail(caught, log.subject, 'failed', { ...log, error: err, autoRetry: false })
    throw err
  }
  return logMail(caught, log.subject, 'dropped', { ...log, error: where })
}

function buildCatchTransporter(smtp: SmtpConfig) {
  return nodemailer.createTransport({ host: smtp.catchHost!, port: smtp.catchPort, secure: false })
}

/**
 * Test mode with a catch host: after mail went out for real to allowlisted recipients, a copy goes
 * to the catch inbox too (tagged "delivered"), so it shows everything the instance sent. Best
 * effort: the real send already happened, so a catch inbox that is down only logs a warning.
 */
async function copyDelivered(
  smtp: SmtpConfig,
  delivered: string[],
  message: Record<string, unknown>
): Promise<void> {
  if (!smtp.testMode || !smtp.catchHost || delivered.length === 0) return
  try {
    await buildCatchTransporter(smtp).sendMail({
      ...message,
      to: delivered,
      headers: { ...(message.headers as object | undefined), 'X-Tags': 'delivered' }
    })
  } catch (err) {
    console.warn(
      '[mail] copy to the catch inbox failed (the mail itself was sent):',
      err instanceof Error ? err.message : err
    )
  }
}

/**
 * Live SMTP reachability — connects and EHLOs, never sends. 'unconfigured'
 * when no host is set (mail deliberately no-ops there, that's not an outage).
 */
export async function probeSmtp(): Promise<'ok' | 'down' | 'unconfigured'> {
  const smtp = await getSmtpConfig()
  if (!smtp.host) return 'unconfigured'
  const transporter = buildTransporter(smtp)
  try {
    await Promise.race([
      transporter.verify(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 4000))
    ])
    return 'ok'
  } catch {
    return 'down'
  } finally {
    transporter.close()
  }
}

export interface MailOptions {
  /** Record context (#261) — logged, powers the record communications view. */
  collection?: string | null
  item?: string | number | null
  to: string | string[]
  subject: string
  template: string
  data?: Record<string, unknown>
  text?: string
  /** Bypass daily-digest deferral (the digest email itself, test sends). */
  skipDigest?: boolean
  /** Addresses picked BY ROLE (creator, owner, watcher, subscriber, summary reader) — `true` =
   *  all of them. A machine account among them is skipped (it is not a person); an address an
   *  administrator typed (a scheduled report to a shared mailbox) is never skipped for that. */
  rolePicked?: boolean | string[]
  /** Notification-rules category this mail belongs to (see NotifyUserOptions.category). */
  category?: NotifyCategory
  /** 'sender' = the caller already chose when this goes out (a subscription
   *  set to Instantly): the category's Daily-summary default is skipped; No
   *  email and quiet hours still apply. */
  cadence?: 'sender'
  /** Why THIS recipient is getting the mail, as the tail of "You're getting
   *  this because …" — rendered in the footer with a link to their
   *  notification rules. Per recipient by construction: pass it on
   *  single-recipient sends; a list send gets one shared line. */
  why?: string | null
  /** Mail branding (#1463): the workspace whose chrome this email wears. Unset
   *  = the record's (`record` / `collection`) workspace, else the recipient's. */
  workspace_id?: string | null
  /** The record the email is about, when it differs from the logged
   *  `collection`/`item` context (otherwise those two already decide). */
  record?: { collection: string; id: string | number } | null
  /** The inbox row this mail rides with (notifyUser): a mail held for the daily
   *  summary is left out of it once that row was handled. */
  notification_id?: number | null
  /** Migration 536, OPT-IN: true = a failure with a temporary mail-server error is resent
   *  automatically from the stored copy (1, 6, 21, 81 min later). Only for senders with no retry
   *  of their own — never notifications (outbox), flows (dead-letter retry), scheduled reports /
   *  digests (their own Send now / reruns) or test sends. Ignored when the send has a `text`
   *  alternative (not stored), attachments, a body over the stored 200,000 characters or a
   *  recipient list over the stored 1,000. */
  autoRetry?: boolean
  /** Secrets the mail carries (a one-time sign-in code, a reset link's token): every copy the
   *  mail log keeps has them masked, and such a send is never retried from the log. */
  logRedact?: string[]
}

/** `body` with every non-empty `secrets` entry masked — what the mail log keeps of a mail that
 *  carries a one-time secret (MailOptions.logRedact). */
export function redactLoggedBody(body: string, secrets: readonly string[] | undefined): string {
  let out = body
  for (const s of secrets ?? []) if (typeof s === 'string' && s) out = out.split(s).join('••••••')
  return out
}

/** The branding lookup a send derives from its options (#1463). */
function brandLookupFor(opts: {
  workspace_id?: string | null
  record?: { collection: string; id: string | number } | null
  collection?: string | null
  item?: string | number | null
  to: string | string[]
}): MailBrandingLookup {
  const list = (Array.isArray(opts.to) ? opts.to : String(opts.to).split(/[,;]/))
    .map((s) => s.trim())
    .filter(Boolean)
  return {
    workspaceId: opts.workspace_id ?? null,
    recordCollection: opts.record?.collection ?? opts.collection ?? null,
    recordId: opts.record?.id ?? opts.item ?? null,
    recipientEmail: list.length === 1 ? list[0] : null
  }
}

/** Outbound mail log (#71): every send ATTEMPT gets a row — sent, failed
 *  (with the SMTP error), dropped (test mode / no recipients), deferred
 *  (digest). Fire-and-forget: logging must never break sending. */
function logMail(
  to: string | string[],
  subject: string,
  status: 'sent' | 'failed' | 'dropped' | 'deferred',
  opts?: {
    template?: string | null
    error?: unknown
    body?: string
    /** Record context (#261) — powers the per-record communications view. */
    collection?: string | null
    item?: string | number | null
    /** How long the SMTP hand-off took (sent / failed). */
    ms?: number
    /** Migration 534: the original row a resend replays, and who pressed Resend. */
    resendOf?: number | null
    resentBy?: string | null
    /** Migration 536: true = may be stamped for an automatic retry (see MailOptions.autoRetry). */
    autoRetry?: boolean
  }
): Promise<number | null> {
  // #1140: every attempt is a call into the Traffic Map's email node.
  noteChannel('mail', status, { ms: opts?.ms })
  const addr = (Array.isArray(to) ? to.join(', ') : String(to)).slice(0, 1000)
  // #706 — a mail sent inside a chain is a step of it (probed per tenant, so a
  // database behind migration 385 keeps logging).
  // A resend names its original (probed, so a database behind 534 keeps logging).
  // A failed original with a temporary error gets its first automatic retry
  // (probed, so a database behind 536 keeps logging and never retries).
  return Promise.all([
    chainFields('nivaro_mail_log').catch(() => ({})),
    resendFields({ resendOf: opts?.resendOf, resentBy: opts?.resentBy }).catch(() => ({})),
    retryFields({
      status,
      error: opts?.error,
      body: opts?.body,
      to: Array.isArray(to) ? to.join(', ') : String(to),
      resendOf: opts?.resendOf,
      autoRetry: opts?.autoRetry
    }).catch(() => ({}))
  ])
    .then(([chain, resend, retry]) =>
      db('nivaro_mail_log')
        .insert({
          ...chain,
          ...resend,
          ...retry,
          to: addr,
          subject: String(subject ?? '').slice(0, 500),
          template: opts?.template ? String(opts.template).slice(0, 120) : null,
          collection: opts?.collection ? String(opts.collection).slice(0, 255) : null,
          item: opts?.item != null ? String(opts.item).slice(0, 255) : null,
          status,
          error: opts?.error
            ? String(opts.error instanceof Error ? opts.error.message : opts.error).slice(0, 2000)
            : null,
          body: opts?.body ? String(opts.body).slice(0, 200_000) : null,
          created_at: new Date()
        })
        .returning('id')
    )
    .then((rows: unknown) => {
      const first = Array.isArray(rows) ? rows[0] : rows
      const id = first && typeof first === 'object' ? (first as { id?: unknown }).id : first
      return Number.isFinite(Number(id)) ? Number(id) : null
    })
    .catch((err: unknown) => {
      // Logging must never break sending — but a PERSISTENT insert failure
      // (schema drift) must not be invisible either, or the log quietly
      // records nothing while everyone trusts it.
      if (!mailLogWarned) {
        mailLogWarned = true
        console.warn(
          '[mail-log] insert failing — the mail log is NOT recording:',
          err instanceof Error ? err.message : err
        )
      }
      return null
    })
}
let mailLogWarned = false

/** What happened to a send — the notification row records it per channel.
 *  'sent' / 'failed' carry the mail-log row id so an inbox row can link to
 *  the delivery board; 'deferred' = folded into the daily summary;
 *  'dropped' = test mode with no test recipient, or every recipient inactive;
 *  'unconfigured' = no SMTP host. */
export type MailOutcome = 'sent' | 'deferred' | 'dropped' | 'failed' | 'unconfigured'
export interface MailResult {
  status: MailOutcome
  log_id: number | null
  /** Test mode with a catch host: the To recipients' copy went to the catch inbox (Mailpit).
   *  Set beside status 'dropped' (nobody real got it) or 'sent' (allowlisted ones did). */
  caught?: true
  /** Migration 608: the Message-ID a real send went out with (status 'sent' only). A reply,
   *  bounce or auto-reply names it; services/inbound-mail matches on it. */
  message_id?: string
}

export async function sendMail(opts: MailOptions): Promise<MailResult> {
  // Chaos drill (#333 → registry #2827): a mail_down fault makes sends fail like a dead SMTP
  // host would, verifying the callers' failure paths (mail log, outbox).
  {
    const { chaosPoint } = await import('./chaos/registry.js')
    if (chaosPoint('mail.send')) throw new Error('chaos: mail transport down (drill)')
  }

  const smtp = await getSmtpConfig()
  if (!smtp.host || smtp.host === 'localhost') {
    console.warn('[mail] SMTP not configured, skipping email to', opts.to)
    return { status: 'unconfigured', log_id: null }
  }
  // The why-me footer rides the template context (the base layout renders
  // it); an explicit `why` in data wins over the option.
  const whyCtx = await whyContext(opts.to, (opts.data?.why as string | undefined) ?? opts.why)
  // Mail branding (#1463): the workspace chrome the base layout renders, and
  // the From display name when the workspace names a sender.
  // A standalone Hub swaps in its own chrome + engine (mailChrome); everyone else: unchanged.
  const { brand, engine, extra } = await mailChrome(await resolveMailBranding(brandLookupFor(opts)))
  // The resolved brand is spread LAST so caller data can never smuggle an
  // unescaped `brand` object into the chrome.
  const renderData = { ...(opts.data ?? {}), ...whyCtx, ...brandCtx(brand), ...extra }
  let html: string
  try {
    html = await engine.renderFile(opts.template, renderData)
  } catch (err) {
    // A stale/missing template name must never produce a failed or unstyled
    // send — fall back to the generic branded 'message' chrome carrying
    // whatever readable content the data has.
    console.warn(
      `[mail] template "${opts.template}" failed to render, using fallback:`,
      err instanceof Error ? err.message : err
    )
    const raw = opts.data?.message ?? opts.text ?? ''
    const safe = String(raw).replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string
    )
    html = await engine.renderFile('message', {
      ...brandCtx(brand),
      ...extra,
      ...whyCtx,
      title: opts.subject,
      html: safeHtml(safe ? `<p style="margin:0;white-space:pre-wrap;">${safe}</p>` : '')
    })
  }
  // Realtime round 3 #2 — record links carry the send time (`?since=`), so the record page
  // opened from this email can say what changed since it was sent.
  const stamped = await stampMailRecordLinks(html, opts.text)
  html = stamped.html
  const text = stamped.text
  // What the mail log keeps: the body with any one-time secret masked, marked so a Resend or an
  // automatic retry never replays it (mail-no-resend.ts 'secret').
  const hasSecret = (opts.logRedact ?? []).some((v) => typeof v === 'string' && v !== '')
  const logBody = markNoResend(redactLoggedBody(html, opts.logRedact), hasSecret ? ['secret'] : [])
  // Digest deferral FIRST, against the ORIGINAL recipients — the preference
  // belongs to the intended reader; test-mode redirection happens after, on
  // whatever still sends.
  const original = (Array.isArray(opts.to) ? opts.to : String(opts.to).split(','))
    .map((s) => s.trim())
    .filter(Boolean)
  const recordCtx = { template: opts.template, collection: opts.collection, item: opts.item }
  const inactive = await dropInactiveRecipients(original, opts.rolePicked)
  await logSkipped(inactive.skipped, opts.subject, recordCtx)
  const active = inactive.kept
  if (active.length === 0) return { status: 'dropped', log_id: null }
  const off: string[] = []
  const afterDigest = await applyDigestDeferral(
    active,
    opts.subject,
    html,
    opts.skipDigest,
    opts.category,
    opts.cadence === 'sender',
    off,
    { collection: opts.collection, item: opts.item, notification: opts.notification_id ?? null }
  )
  await logSkipped(
    off.map((address) => ({ address, reason: NO_EMAIL_REASON })),
    opts.subject,
    recordCtx
  )
  const deferredTo = active.filter((a) => !afterDigest.includes(a) && !off.includes(a))
  let deferredLogId: number | null = null
  if (deferredTo.length > 0) {
    // The deferred row keeps the record so its Mail tab shows who will hear
    // in their daily summary.
    deferredLogId = await logMail(deferredTo, opts.subject, 'deferred', recordCtx)
  }
  if (afterDigest.length === 0)
    return deferredTo.length > 0
      ? { status: 'deferred', log_id: deferredLogId }
      : { status: 'dropped', log_id: null }
  const routed = applyMailTestMode(smtp, afterDigest, opts.subject)
  if (routed?.redirected.length) noteChannelRedirect('mail', routed.redirected.length)
  if (!routed || (routed.to.length === 0 && routed.caught.length === 0)) {
    console.warn('[mail] test mode: dropped email to', opts.to, '(no test recipient configured)')
    const id = await logMail(afterDigest, opts.subject, 'dropped', recordCtx)
    return { status: 'dropped', log_id: id }
  }
  let caughtLogId: number | null = null
  if (routed.caught.length) {
    caughtLogId = await sendCaught(
      smtp,
      routed.caught,
      {
        from: applySenderName(smtp.from, brand.from_name),
        subject: withEnvLabel(smtp, routed.subject),
        html,
        text
      },
      {
        subject: opts.subject,
        template: opts.template,
        body: logBody,
        collection: opts.collection,
        item: opts.item
      }
    )
  }
  if (routed.to.length === 0) return { status: 'dropped', log_id: caughtLogId }
  // Bounce handling (#1299): a suppressed address is never sent to again —
  // each one gets its own 'dropped' row naming the bounce reason.
  const sup = await filterSuppressed(routed.to)
  let suppressedLogId: number | null = null
  for (const d of sup.dropped) {
    suppressedLogId = await logMail(d.address, opts.subject, 'dropped', {
      template: opts.template,
      error: `suppressed: ${d.reason}`,
      collection: opts.collection,
      item: opts.item
    })
  }
  if (sup.kept.length === 0) return { status: 'dropped', log_id: suppressedLogId }
  routed.to = sup.kept
  const sendStarted = Date.now()
  // Migration 608: our own Message-ID, so a reply / bounce / auto-reply is matched to this send.
  const messageId = newMessageId(smtp.from, 'core')
  try {
    const message = {
      from: applySenderName(smtp.from, brand.from_name),
      subject: withEnvLabel(smtp, routed.subject),
      html,
      text,
      messageId
    }
    await buildTransporter(smtp).sendMail({ ...message, to: routed.to })
    const id = await logMail(routed.to, opts.subject, 'sent', {
      template: opts.template,
      body: logBody,
      collection: opts.collection,
      item: opts.item,
      ms: Date.now() - sendStarted
    })
    // Migration 608: the send record a reply / bounce is matched by (never the mail log).
    await recordSend({
      messageId,
      mailLogId: id,
      recipients: routed.to,
      intended: routed.redirected.length ? afterDigest : null,
      collection: opts.collection,
      item: opts.item,
      template: opts.template
    })
    await copyDelivered(smtp, routed.to, message)
    return { status: 'sent', log_id: id, message_id: messageId }
  } catch (err) {
    await logMail(routed.to, opts.subject, 'failed', {
      template: opts.template,
      error: err,
      body: logBody,
      collection: opts.collection,
      item: opts.item,
      ms: Date.now() - sendStarted,
      // A text alternative is not stored: a replay would differ from what was meant.
      autoRetry: opts.autoRetry === true && !opts.text && !opts.logRedact?.length
    })
    // A hard bounce marks the address (#1299); the send's error still surfaces.
    await recordBouncesFromError(err, routed.to).catch(() => undefined)
    throw err
  }
}

/** CC addresses of a send: trimmed, de-duplicated, without any address already in `to`. */
function ccList(cc: string | string[] | undefined, to: string[]): string[] {
  if (cc == null) return []
  const seen = new Set(to.map((a) => a.toLowerCase()))
  const out: string[] = []
  for (const raw of Array.isArray(cc) ? cc : String(cc).split(/[,;]/)) {
    const a = String(raw ?? '').trim()
    if (!a || seen.has(a.toLowerCase())) continue
    seen.add(a.toLowerCase())
    out.push(a)
  }
  return out
}

export async function sendRawMail(opts: {
  to: string | string[]
  /** Copies (2026-12-02, ctx.mail.send): judged like `to` — inactive people, bounced addresses
   *  and test mode apply to each — but never deferred to a daily summary. An address already in
   *  `to` is left out. Logged with the To addresses on the same mail-log row. */
  cc?: string | string[]
  /** Reply-To header: replies reach these addresses while the mail goes out from the platform
   *  sender. A header, never a recipient, so test mode leaves it as given. */
  replyTo?: string | string[]
  subject: string
  html: string
  text?: string
  attachments?: Array<{ filename: string; content: Buffer; contentType?: string }>
  /** Optional heading rendered above the body inside the branded chrome. */
  title?: string
  /** Set false to send the html exactly as given (no branded chrome). */
  wrap?: boolean
  /** Bypass daily-digest deferral (the digest email itself, test sends). */
  skipDigest?: boolean
  /** Addresses picked BY ROLE (creator, owner, watcher, subscriber, summary reader) — `true` =
   *  all of them. A machine account among them is skipped (it is not a person); an address an
   *  administrator typed (a scheduled report to a shared mailbox) is never skipped for that. */
  rolePicked?: boolean | string[]
  /** Notification-rules category this mail belongs to (see NotifyUserOptions.category). */
  category?: NotifyCategory
  /** See MailOptions.cadence. */
  cadence?: 'sender'
  /** Record context (#261) — logged, powers the record communications view. */
  collection?: string | null
  item?: string | number | null
  /** See MailOptions.why. */
  why?: string | null
  /** Logged as the mail-log `template` so raw sends (flow ops, digests)
   *  group on the delivery board instead of landing as "(untemplated)". */
  template?: string | null
  /** See MailOptions.workspace_id / MailOptions.record (#1463). */
  workspace_id?: string | null
  record?: { collection: string; id: string | number } | null
  /** Migration 534: this send replays mail-log row `resendOf` (Resend in the mail log);
   *  every row it writes names that original and who pressed Resend. */
  resendOf?: number | null
  resentBy?: string | null
  /** See MailOptions.autoRetry (migration 536) — opt-in. */
  autoRetry?: boolean
  /** See MailOptions.logRedact: one-time secrets masked in every logged copy; such a row is
   *  never resent or retried. */
  logRedact?: string[]
  /** Migration 608: 'ext' = an extension's send (ctx.mail.send). Its Message-ID is
   *  `<nvr.ext.…>`, so a human reply to it is left to the extension (inbound mail acts only on
   *  replies to core sends) while its bounces are still tracked. Default 'core'. */
  messageIdKind?: 'core' | 'ext'
}): Promise<MailResult> {
  // Chaos drill (#333 → registry #2827): a mail_down fault makes sends fail like a dead SMTP
  // host would, verifying the callers' failure paths (mail log, outbox).
  {
    const { chaosPoint } = await import('./chaos/registry.js')
    if (chaosPoint('mail.send')) throw new Error('chaos: mail transport down (drill)')
  }

  const smtp = await getSmtpConfig()
  if (!smtp.host || smtp.host === 'localhost') {
    console.warn('[mail] SMTP not configured, skipping email to', opts.to)
    return { status: 'unconfigured', log_id: null }
  }
  // Every raw sender historically shipped a bare HTML fragment with no
  // branding at all. Unless explicitly opted out — or the caller already
  // built a full document — wrap the fragment in the branded base layout
  // (the 'message' template), so ad-hoc emails match templated ones.
  // Mail branding (#1463): the workspace chrome + From display name.
  const { brand, engine, extra } = await mailChrome(await resolveMailBranding(brandLookupFor(opts)))
  let html = opts.html
  if (opts.wrap !== false && !/<html[\s>]/i.test(html)) {
    try {
      const whyCtx = await whyContext(opts.to, opts.why)
      html = await engine.renderFile('message', {
        ...brandCtx(brand),
        ...extra,
        ...whyCtx,
        html: safeHtml(html),
        title: opts.title ?? null
      })
    } catch {
      // Template missing/broken — the unwrapped fragment still sends.
    }
  }
  // Realtime round 3 #2 — record links carry the send time (`?since=`).
  html = (await stampMailRecordLinks(html, undefined)).html
  // Digest deferral FIRST, against the ORIGINAL recipients; test-mode
  // redirection applies to whatever still sends.
  const original = (Array.isArray(opts.to) ? opts.to : String(opts.to).split(','))
    .map((s) => s.trim())
    .filter(Boolean)
  const ccOriginal = ccList(opts.cc, original)
  const logTemplate = opts.template ?? null
  const resend = { resendOf: opts.resendOf ?? null, resentBy: opts.resentBy ?? null }
  const recordCtx = {
    template: logTemplate,
    collection: opts.collection,
    item: opts.item,
    ...resend
  }
  const inactive = await dropInactiveRecipients(original, opts.rolePicked)
  await logSkipped(inactive.skipped, opts.subject, recordCtx)
  const active2 = inactive.kept
  // Copies: inactive people are skipped like a To; never deferred (a copy is a typed address).
  const ccInactive = ccOriginal.length
    ? await dropInactiveRecipients(ccOriginal, opts.rolePicked)
    : { kept: [] as string[], skipped: [] }
  await logSkipped(ccInactive.skipped, opts.subject, recordCtx)
  const ccActive = ccInactive.kept
  // A copy is never sent alone, and a CC is never promoted to To: when no To is left the whole
  // mail is dropped and every copy gets its own row saying why.
  const dropCopies = (copies: string[]) =>
    logSkipped(
      copies.map((address) => ({ address, reason: NO_TO_REASON })),
      opts.subject,
      recordCtx
    )
  if (active2.length === 0) {
    await dropCopies(ccActive)
    return { status: 'dropped', log_id: null }
  }
  const off: string[] = []
  const afterDigest = await applyDigestDeferral(
    active2,
    opts.subject,
    opts.html,
    opts.skipDigest,
    opts.category,
    opts.cadence === 'sender',
    off,
    { collection: opts.collection, item: opts.item }
  )
  await logSkipped(
    off.map((address) => ({ address, reason: NO_EMAIL_REASON })),
    opts.subject,
    recordCtx
  )
  const deferredTo = active2.filter((a) => !afterDigest.includes(a) && !off.includes(a))
  let deferredLogId: number | null = null
  if (deferredTo.length > 0) {
    deferredLogId = await logMail(deferredTo, opts.subject, 'deferred', recordCtx)
  }
  if (afterDigest.length === 0) {
    await dropCopies(ccActive)
    return deferredTo.length > 0
      ? { status: 'deferred', log_id: deferredLogId }
      : { status: 'dropped', log_id: null }
  }
  // Test mode routes To and CC together: a copy to a non-allowlisted address is redirected,
  // caught or dropped exactly like a To (never a real copy from dev/staging).
  const routed = applyMailTestMode(smtp, [...afterDigest, ...ccActive], opts.subject)
  if (routed?.redirected.length) noteChannelRedirect('mail', routed.redirected.length)
  if (!routed || (routed.to.length === 0 && routed.caught.length === 0)) {
    console.warn('[mail] test mode: dropped email to', opts.to, '(no test recipient configured)')
    const id = await logMail([...afterDigest, ...ccActive], opts.subject, 'dropped', recordCtx)
    return { status: 'dropped', log_id: id }
  }
  const ccKeys = new Set(ccActive.map((a) => a.toLowerCase()))
  // The test inbox a redirect sent the mail to is a To, even when it was also typed as a CC.
  const redirectedTo =
    routed.redirected.length && smtp.testRecipient ? smtp.testRecipient.toLowerCase() : null
  const isCopy = (a: string) => ccKeys.has(a.toLowerCase()) && a.toLowerCase() !== redirectedTo
  // Test mode left no To at all (none allowlisted, no test inbox, none caught): drop it all.
  if (!routed.to.some((a) => !isCopy(a)) && !routed.caught.some((a) => !isCopy(a))) {
    await dropCopies([...routed.to, ...routed.caught])
    return { status: 'dropped', log_id: null }
  }
  const {
    title: _title,
    wrap: _wrap,
    skipDigest: _sd,
    why: _why,
    template: _template,
    category: _category,
    cadence: _cadence,
    collection: _collection,
    item: _item,
    workspace_id: _workspaceId,
    record: _record,
    resendOf: _resendOf,
    resentBy: _resentBy,
    autoRetry: _autoRetry,
    logRedact: _logRedact,
    messageIdKind: _messageIdKind,
    cc: _cc,
    replyTo,
    ...mailOpts
  } = opts
  const replyList = (Array.isArray(replyTo) ? replyTo : String(replyTo ?? '').split(/[,;]/))
    .map((a) => String(a ?? '').trim())
    .filter(Boolean)
  const replyHeader = replyList.length
    ? { replyTo: replyList.length === 1 ? replyList[0] : replyList }
    : {}
  // The STORED copy names what a mail-log Resend would lose (services/mail-no-resend.ts), with
  // any one-time secret masked (logRedact; such a row is never resent: 'secret').
  const rawSecret = (opts.logRedact ?? []).some((v) => typeof v === 'string' && v !== '')
  const logBody = markNoResend(redactLoggedBody(html, opts.logRedact), [
    ...(opts.attachments?.length ? (['attachments'] as const) : []),
    ...(ccOriginal.length ? (['cc'] as const) : []),
    ...(replyList.length ? (['reply-to'] as const) : []),
    ...(rawSecret ? (['secret'] as const) : [])
  ])
  let caughtLogId: number | null = null
  if (routed.caught.length) {
    caughtLogId = await sendCaught(
      smtp,
      routed.caught,
      {
        from: applySenderName(smtp.from, brand.from_name),
        ...mailOpts,
        ...replyHeader,
        html,
        subject: withEnvLabel(smtp, routed.subject)
      },
      {
        subject: opts.subject,
        template: logTemplate,
        body: logBody,
        collection: opts.collection,
        item: opts.item,
        ...resend
      }
    )
  }
  // The To recipients' copy reached the catch inbox (test mode with a catch host).
  const caught = routed.caught.some((a) => !isCopy(a)) ? ({ caught: true } as const) : {}
  if (routed.to.length === 0) return { status: 'dropped', log_id: caughtLogId, ...caught }
  // Bounce handling (#1299): suppressed addresses never send; one 'dropped'
  // row per address names the bounce reason.
  const sup = await filterSuppressed(routed.to)
  let suppressedLogId: number | null = null
  for (const d of sup.dropped) {
    suppressedLogId = await logMail(d.address, opts.subject, 'dropped', {
      template: logTemplate,
      error: `suppressed: ${d.reason}`,
      collection: opts.collection,
      item: opts.item,
      ...resend
    })
  }
  // Split what is left back into To and CC. No real To left (bounced, or caught) → the copies
  // are not sent alone.
  const sendTo = sup.kept.filter((a) => !isCopy(a))
  const sendCc = sup.kept.filter((a) => isCopy(a))
  if (sendTo.length === 0) {
    await dropCopies(sendCc)
    return { status: 'dropped', log_id: caughtLogId ?? suppressedLogId, ...caught }
  }
  routed.to = sup.kept
  const sendStarted = Date.now()
  // Migration 608: our own Message-ID (see MailResult.message_id).
  const messageId = newMessageId(smtp.from, opts.messageIdKind === 'ext' ? 'ext' : 'core')
  try {
    const message = {
      from: applySenderName(smtp.from, brand.from_name),
      ...mailOpts,
      ...(sendCc.length ? { cc: sendCc } : {}),
      ...replyHeader,
      html,
      subject: withEnvLabel(smtp, routed.subject),
      messageId
    }
    await buildTransporter(smtp).sendMail({ ...message, to: sendTo })
    const id = await logMail(routed.to, opts.subject, 'sent', {
      template: logTemplate,
      body: logBody,
      collection: opts.collection,
      item: opts.item,
      ms: Date.now() - sendStarted,
      ...resend
    })
    // Migration 608: the send record a reply / bounce is matched by (never the mail log).
    await recordSend({
      messageId,
      mailLogId: id,
      recipients: routed.to,
      intended: routed.redirected.length ? [...afterDigest, ...ccActive] : null,
      collection: opts.collection,
      item: opts.item,
      template: logTemplate
    })
    await copyDelivered(smtp, sendTo, message)
    return { status: 'sent', log_id: id, ...caught, message_id: messageId }
  } catch (err) {
    const failedId = await logMail(routed.to, opts.subject, 'failed', {
      template: logTemplate,
      error: err,
      body: logBody,
      collection: opts.collection,
      item: opts.item,
      ms: Date.now() - sendStarted,
      ...resend,
      // Attachments and a text alternative are not stored: a replay would lose them. A masked
      // secret could not be replayed either.
      autoRetry: opts.autoRetry === true && !opts.text && !opts.attachments?.length && !rawSecret
    })
    // A hard bounce marks the address (#1299); the send's error still surfaces.
    await recordBouncesFromError(err, routed.to).catch(() => undefined)
    // The failed attempt's row rides the error, so a caller (mail-log Resend) can point at it.
    if (err && typeof err === 'object') (err as { mailLogId?: number | null }).mailLogId = failedId
    throw err
  }
}
