/**
 * Inbound mail — is a delivery report real? (security reviews 2026-12-08, round 1.)
 *
 * Anyone who ever received one of our emails knows its Message-ID, so anyone can send us a fake
 * "Undeliverable" naming it, and any address in it. A report may change an ADDRESS's status
 * (bad, suppressed) only when all of this holds; otherwise it is an UNVERIFIED report — shown on
 * the send, never counted for any address:
 *
 *  1. It is a real RFC 3464 report: the top Content-Type is multipart/report with
 *     report-type=delivery-status, and it has a message/delivery-status part.
 *  2. Its returned headers (the message/rfc822 or text/rfc822-headers part) carry the EXACT
 *     Message-ID of the matched send — not just an In-Reply-To or a body mention.
 *  3. It was sent from the envelope null sender (`Return-Path: <>`, the top one, written by the
 *     server that delivered it) — on EVERY path (round 2, S2: the dry run found it on 400 of 400
 *     reports).
 *  4. It came from a mail server, proven for its sender's domain:
 *       - OUR OWN domain (our Exchange's report): a system From (mailer-daemon / postmaster /
 *         MicrosoftExchange…) at our domain whose TRUSTED Authentication-Results (topmost, from
 *         a receiving service we trust) says dmarc=pass for that domain with compauth not fail,
 *         AND Exchange's own NDR evidence: `X-MS-Exchange-Organization-AuthAs: Internal`,
 *         `…-Organization-AuthSource` present and `…-Organization-MessageDirectionality:
 *         Originating`. `X-MS-Exchange-Message-Is-Ndr` is not used: the counts-only dry run found
 *         it on no message at all, so it cannot be shown to be absent from outside mail; AuthAs
 *         alone never verifies (the same dry run found it on every message); or
 *       - a REMOTE server (its postmaster at a domain of one of the send's recipients that is
 *         not ours): a mailer-daemon / postmaster / MicrosoftExchange… From at that domain (or no
 *         From at all) whose trusted Authentication-Results says spf=pass or dmarc=pass for that
 *         same domain, and compauth is not fail. Never for our OWN domain. The verdict names the
 *         ONE recipient domain that passed, and only failed recipients at that domain (or below
 *         it) are counted (round 2, S1): postmaster@vendor-a can never mark a vendor-b or an
 *         own-domain address bad.
 *  5. Its Reporting-MTA (written by the sender, so never believed on its own) appears in the
 *     Received headers OUR servers added (trustedReceivedHosts), always (round 2, S3). Where the
 *     server names its relays (env INBOUND_MAIL_REPORTING_MTAS, comma list of host names /
 *     suffixes) the Reporting-MTA must ALSO be one of them (or under the passing recipient
 *     domain, for a remote postmaster): the list only narrows. The Received `from` name is the
 *     sender's HELO, so this is a filter, never proof — every path above still needs a trusted
 *     DMARC/SPF pass.
 *
 * And the addresses it counts are ONLY the matched send's own recipients (To + Cc of that mail
 * log row), each at most once; every other Final-Recipient is dropped. The text shown or kept
 * for a failure is a FIXED phrase per status code (statusPhrase), never the report's own words.
 */
import {
  authMethodProperty,
  authMethodResult,
  exchangeAuthAsInternal,
  type MailHeaderLike,
  mailHeaderValues,
  trustedAuthenticationResults
} from '@nivaro/extension-kit'
import { inboundAuthservIds } from './auth-ids.js'
import { ourMessageIds } from './message-id.js'

export const REPORTING_MTAS_ENV = 'INBOUND_MAIL_REPORTING_MTAS'

/** How much of the raw message is read for the report's parts. */
const MAX_MIME_CHARS = 5 * 1024 * 1024
const MAX_PARTS = 20

export interface ReportRecipient {
  address: string
  action: string | null
  status: string | null
  diagnostic: string | null
}

export interface DeliveryReport {
  /** Top Content-Type multipart/report; report-type=delivery-status with a delivery-status part. */
  isReport: boolean
  reportingMta: string | null
  /** Our Message-IDs named by the RETURNED message's own Message-ID header(s). */
  returnedIds: string[]
  recipients: ReportRecipient[]
}

type Part = { headers: Map<string, string[]>; body: string }

function parseHeaderBlock(raw: string): Map<string, string[]> {
  const out = new Map<string, string[]>()
  const unfolded = raw.replace(/\r?\n[ \t]+/g, ' ')
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i <= 0) continue
    const name = line.slice(0, i).trim().toLowerCase()
    if (!/^[\x21-\x39\x3b-\x7e]+$/.test(name)) continue
    const list = out.get(name) ?? []
    list.push(line.slice(i + 1).trim())
    out.set(name, list)
  }
  return out
}

function splitHead(raw: string): { head: string; body: string } {
  const m = /\r?\n\r?\n/.exec(raw)
  return m
    ? { head: raw.slice(0, m.index), body: raw.slice(m.index + m[0].length) }
    : { head: raw, body: '' }
}

function param(value: string, name: string): string | null {
  const m = new RegExp(`(?:^|;)[ \\t]*${name}[ \\t]*=[ \\t]*(?:"([^"]*)"|([^;\\s]+))`, 'i').exec(
    value.slice(0, 2_000)
  )
  return m ? (m[1] ?? m[2] ?? null) : null
}

function decode(body: string, cte: string): string {
  const enc = cte.trim().toLowerCase()
  if (enc === 'base64')
    return Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64').toString('latin1')
  if (enc === 'quoted-printable')
    return body
      .replace(/=\r?\n/g, '')
      .replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(Number.parseInt(h, 16)))
  return body
}

function partsOf(body: string, boundary: string): Part[] {
  const out: Part[] = []
  const sep = `--${boundary}`
  const pieces = body.split(sep)
  // pieces[0] = preamble; a piece starting "--" is the closing delimiter.
  for (const piece of pieces.slice(1)) {
    if (out.length >= MAX_PARTS) break
    if (piece.startsWith('--')) break
    const { head, body: partBody } = splitHead(piece.replace(/^\r?\n/, ''))
    const headers = parseHeaderBlock(head)
    const cte = headers.get('content-transfer-encoding')?.[0] ?? ''
    out.push({ headers, body: decode(partBody.replace(/\r?\n$/, ''), cte) })
  }
  return out
}

function fieldBlocks(text: string): Array<Map<string, string[]>> {
  // Line by line (no pattern over the whole part): a blank line ends a block.
  const blocks: string[][] = [[]]
  for (const line of text.slice(0, 200_000).split(/\r\n|\r|\n/)) {
    if (line.trim() === '') {
      if (blocks[blocks.length - 1].length) blocks.push([])
      continue
    }
    blocks[blocks.length - 1].push(line)
  }
  return blocks
    .filter((b) => b.length)
    .slice(0, 200)
    .map((b) => parseHeaderBlock(b.join('\n')))
}

const addressIn = (v: string | undefined): string | null => {
  // The value after the last `;` (rfc822; <a@b>), ≤ 320 characters: no pattern runs on more.
  const tail = String(v ?? '')
    .slice(0, 1_000)
    .split(';')
    .pop()
    ?.trim()
    .replace(/^<|>$/g, '')
    .slice(0, 320)
  return tail && /^[^\s<>;@]+@[^\s<>;@]+$/.test(tail) ? tail.toLowerCase() : null
}

/** Read the parts of a raw report. Null = no MIME to read (too large, not fetched). */
export function readDeliveryReport(mime: Buffer | null | undefined): DeliveryReport | null {
  if (!mime || mime.length === 0) return null
  const raw = mime.subarray(0, MAX_MIME_CHARS).toString('latin1')
  const { head, body } = splitHead(raw)
  const top = parseHeaderBlock(head)
  const ct = top.get('content-type')?.[0] ?? ''
  const out: DeliveryReport = {
    isReport: false,
    reportingMta: null,
    returnedIds: [],
    recipients: []
  }
  const boundary = param(ct, 'boundary')
  if (!/^\s*multipart\/report\b/i.test(ct) || !boundary) return out
  if ((param(ct, 'report-type') ?? '').toLowerCase() !== 'delivery-status') return out
  let sawStatus = false
  for (const part of partsOf(body, boundary)) {
    const pct = (part.headers.get('content-type')?.[0] ?? 'text/plain').toLowerCase()
    if (/^message\/(?:global-)?delivery-status\b/.test(pct)) {
      sawStatus = true
      const [perMessage, ...perRecipient] = fieldBlocks(part.body)
      const mta = perMessage?.get('reporting-mta')?.[0] ?? null
      out.reportingMta = mta
        ? mta
            .replace(/^\s*dns\s*;\s*/i, '')
            .trim()
            .toLowerCase()
            .slice(0, 255)
        : null
      // Some writers put the first recipient's fields in the same block as the per-message ones.
      for (const block of perMessage?.has('final-recipient')
        ? [perMessage, ...perRecipient]
        : perRecipient) {
        const address =
          addressIn(block.get('final-recipient')?.[0]) ??
          addressIn(block.get('original-recipient')?.[0])
        if (!address) continue
        out.recipients.push({
          address,
          action: (block.get('action')?.[0] ?? '').trim().toLowerCase() || null,
          status: /([245]\.\d{1,3}\.\d{1,3})/.exec(block.get('status')?.[0] ?? '')?.[1] ?? null,
          diagnostic:
            (block.get('diagnostic-code')?.[0] ?? '')
              .replace(/^\s*smtp\s*;\s*/i, '')
              .slice(0, 300) || null
        })
      }
    } else if (
      /^(?:message\/(?:rfc822|global)|text\/rfc822-headers|message\/global-headers)\b/.test(pct)
    ) {
      const returned = parseHeaderBlock(splitHead(part.body).head)
      out.returnedIds.push(...ourMessageIds(...(returned.get('message-id') ?? [])))
    }
  }
  out.isReport = sawStatus
  out.returnedIds = [...new Set(out.returnedIds)]
  return out
}

export type DsnVerdict =
  | {
      verified: true
      via: 'internal' | 'postmaster'
      reportingMta: string | null
      /** postmaster: the one recipient domain that passed SPF/DMARC — only failed recipients at
       *  it (or below it) count. internal: null (our own Exchange reports any recipient). */
      countDomain: string | null
    }
  | { verified: false; why: string; reportingMta: string | null }

const DAEMON = /^(?:mailer-daemon|postmaster|microsoftexchange[0-9a-f]*)$/i

export function reportingMtaList(env: Record<string, string | undefined> = process.env): string[] {
  return String(env.INBOUND_MAIL_REPORTING_MTAS ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase().replace(/^\.+/, ''))
    .filter((h) => /^[a-z0-9][a-z0-9.-]*$/.test(h))
}

const under = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`)
const domainOf = (a: string) => a.slice(a.lastIndexOf('@') + 1).toLowerCase()

/** Microsoft 365's own servers (the `by` host of every hop Exchange Online adds). */
const MICROSOFT_HOSTS = ['outlook.com', 'office365.com']

/** The envelope null sender: `Return-Path: <>` (the top one, which the delivering server wrote). */
export function nullEnvelopeSender(headers: MailHeaderLike[]): boolean {
  const rp = mailHeaderValues(headers, 'return-path')[0]
  return rp != null && /^\s*<\s*>\s*$/.test(rp.slice(0, 100))
}

const one = (headers: MailHeaderLike[], name: string) =>
  String(mailHeaderValues(headers, name)[0] ?? '')
    .trim()
    .toLowerCase()

/** Hosts named after `from` / `by` in one Received header (lower-case, ≤ 2,000 characters read). */
function receivedHosts(value: string): { from: string | null; by: string | null } {
  const v = value.slice(0, 2_000)
  const host = (word: string) =>
    new RegExp(`(?:^|[ \\t(])${word}[ \\t]+([a-z0-9][a-z0-9.-]{0,252})`, 'i')
      .exec(v)?.[1]
      ?.toLowerCase() ?? null
  return { from: host('from'), by: host('by') }
}

/** Where Exchange Online takes mail in from outside our tenant (EOP's inbound edge). */
const EDGE = 'protection.outlook.com'
/** Another tenant's outbound edge: every Microsoft 365 tenant sends through it. */
const OTHER_TENANT_OUT = 'outbound.protection.outlook.com'

/**
 * The hosts in the Received headers OUR servers added: from the top, while each header's `by`
 * host is Microsoft 365's, a listed relay or under one of our domains, up to and including the
 * first hop our server took FROM a host that is not ours (that host is named; nothing below it is
 * read — anything can be written there).
 *
 * Microsoft's host names are shared by every Microsoft 365 tenant (round 2, S4), so the walk also
 * stops at the hop where mail ENTERED our tenant: a hop received by EOP's inbound edge
 * (*.protection.outlook.com) continues only when it came from one of OUR hosts (our domain or a
 * listed relay, e.g. an on-premises server); a hop from another tenant's outbound edge
 * (*.outbound.protection.outlook.com) always ends it. The `from` name is the sender's HELO: a
 * filter, never proof.
 */
export function trustedReceivedHosts(
  headers: MailHeaderLike[],
  ours: { relays: string[]; ownDomains: string[] }
): string[] {
  const out: string[] = []
  const microsoft = (h: string) => MICROSOFT_HOSTS.some((d) => under(h, d))
  const ownHost = (h: string) =>
    ours.relays.some((r) => under(h, r)) || ours.ownDomains.some((d) => under(h, d))
  for (const value of mailHeaderValues(headers, 'received').slice(0, 30)) {
    const { from, by } = receivedHosts(value)
    if (!by || !(microsoft(by) || ownHost(by))) break
    out.push(by)
    if (!from) break
    out.push(from)
    // Our server took it from somebody else: every header below was written before it reached
    // us, so none of it is read.
    if (!(microsoft(from) || ownHost(from))) break
    // Another tenant's outbound edge, or our inbound edge taking it from anyone but our own
    // hosts: the hops below belong to someone else's tenant.
    if (under(from, OTHER_TENANT_OUT)) break
    if (under(by, EDGE) && !ownHost(from)) break
  }
  return out
}

/**
 * Judge one delivery report against the send it names (see the file comment).
 */
export function judgeDeliveryReport(o: {
  report: DeliveryReport | null
  headers: MailHeaderLike[]
  /** The From address (lower-case), null = none / not an address (never the null sender). */
  from: string | null
  sendMessageId: string
  /** The matched send's recipients (To + Cc, lower-case). */
  sendTo: string[]
  /** OUR domains: the sending address's and the mailbox's (their subdomains count too). */
  ownDomains: string[]
  trusted?: readonly string[]
  relays?: string[]
}): DsnVerdict {
  const mta = o.report?.reportingMta ?? null
  const no = (why: string): DsnVerdict => ({ verified: false, why, reportingMta: mta })
  if (!o.report) return no('The raw report could not be read')
  if (!o.report.isReport) return no('Not a delivery report (no multipart/report delivery status)')
  if (!o.report.returnedIds.includes(o.sendMessageId.toLowerCase()))
    return no("The report's returned headers do not carry the email's Message-ID")
  // Every report comes from the envelope null sender (round 2, S2).
  if (!nullEnvelopeSender(o.headers))
    return no('The report was not sent from the null sender (Return-Path <>)')
  const own = o.ownDomains.map((d) => d.toLowerCase()).filter(Boolean)
  const isOwn = (d: string) => own.some((x) => under(d, x))
  const relays = o.relays ?? reportingMtaList()
  const local = o.from ? o.from.slice(0, o.from.lastIndexOf('@')) : ''
  const fromDomain = o.from ? domainOf(o.from) : null
  // The Reporting-MTA must be in the Received run our servers added, always (round 2, S3).
  const chain = trustedReceivedHosts(o.headers, { relays, ownDomains: own })
  if (!mta) return no('The report names no Reporting-MTA')
  if (!chain.includes(mta))
    return no('The reporting server is not in the Received headers our servers added')
  const ar = trustedAuthenticationResults(o.headers, o.trusted ?? inboundAuthservIds())
  const compauthFail = !!ar && authMethodResult(ar.value, 'compauth') === 'fail'

  // ── Our own Exchange's report: a system From at our domain with a trusted DMARC pass for it,
  // plus Exchange's NDR evidence (AuthAs Internal, AuthSource, an Originating message).
  // Recipient domains (which a forger writes) never count here.
  if (fromDomain && isOwn(fromDomain)) {
    if (!DAEMON.test(local))
      return no('An internal report must come from our mail system, not a person')
    if (
      !exchangeAuthAsInternal(o.headers) ||
      !one(o.headers, 'x-ms-exchange-organization-authsource') ||
      one(o.headers, 'x-ms-exchange-organization-messagedirectionality') !== 'originating'
    )
      return no('No Exchange non-delivery evidence on the report')
    if (!ar) return no('No trusted Authentication-Results on the report')
    if (compauthFail) return no('Our mail system marked the report as spoofed (compauth=fail)')
    if (
      authMethodResult(ar.value, 'dmarc') !== 'pass' ||
      authMethodProperty(ar.value, 'dmarc', 'header.from') !== fromDomain
    )
      return no('The report did not pass DMARC for our own domain')
    if (relays.length && !relays.some((r) => under(mta, r)))
      return no('The report did not come from a listed relay (Reporting-MTA)')
    return { verified: true, via: 'internal', reportingMta: mta, countDomain: null }
  }

  // ── A remote server's report: its postmaster, at a RECIPIENT's domain that is not ours, with
  // a trusted SPF/DMARC pass for that same domain.
  if (o.from && !DAEMON.test(local))
    return no('Not sent by a mail server (mailer-daemon / postmaster)')
  const allowed = [...new Set(o.sendTo.map(domainOf))].filter((d) => !isOwn(d))
  const target = fromDomain ? allowed.find((a) => under(fromDomain, a)) : undefined
  if (o.from && !target) return no('The report’s sender is not at a recipient’s domain')
  if (!ar) return no('No trusted Authentication-Results on the report')
  if (compauthFail) return no('Our mail system marked the report as spoofed (compauth=fail)')
  // The domain that passed must be the sender's own recipient domain (no From: the one non-own
  // recipient domain that actually passed). Only that domain's recipients are counted (S1).
  const domains = target ? [target] : allowed
  const passedDomain = (method: 'spf' | 'dmarc', props: string[]): string | null => {
    if (authMethodResult(ar.value, method) !== 'pass') return null
    for (const p of props) {
      const v = authMethodProperty(ar.value, method, p)
      const d = v ? domainOf(v.includes('@') ? v : `x@${v}`) : null
      if (!d || isOwn(d)) continue
      // The most specific recipient domain the passing domain sits under.
      const hit = domains.filter((a) => under(d, a)).sort((x, y) => y.length - x.length)[0]
      if (hit) return hit
    }
    return null
  }
  const passed =
    passedDomain('dmarc', ['header.from']) ?? passedDomain('spf', ['smtp.mailfrom', 'smtp.helo'])
  if (!passed) return no('The report’s sender did not pass SPF/DMARC for the recipient’s domain')
  if (relays.length && !(relays.some((r) => under(mta, r)) || under(mta, passed)))
    return no('The report did not come from a listed relay (Reporting-MTA)')
  return { verified: true, via: 'postmaster', reportingMta: mta, countDomain: passed }
}

/**
 * The failed recipients a verified report may count: its failed Final-Recipients that are the
 * send's own recipients, each address once. A postmaster's report (countDomain set) counts only
 * recipients at that domain or below it, never one at our own domains (round 2, S1).
 */
export function countableFailures(
  report: DeliveryReport,
  sendTo: string[],
  scope?: { countDomain: string | null; ownDomains: string[] }
): ReportRecipient[] {
  const mine = new Set(sendTo.map((a) => a.toLowerCase()))
  const own = (scope?.ownDomains ?? []).map((d) => d.toLowerCase()).filter(Boolean)
  const seen = new Set<string>()
  const out: ReportRecipient[] = []
  for (const r of report.recipients) {
    if (!mine.has(r.address) || seen.has(r.address)) continue
    if (!(r.action === 'failed' || !r.action)) continue
    if (scope?.countDomain) {
      const d = domainOf(r.address)
      if (!under(d, scope.countDomain) || own.some((x) => under(d, x))) continue
    }
    seen.add(r.address)
    out.push(r)
  }
  return out
}

/** What the report's delivery-status part says overall: failed when any recipient failed,
 *  delayed when every action it gives is delayed, else null (the classifier's guess stands). */
export function reportKind(report: DeliveryReport | null): 'failed' | 'delayed' | null {
  const actions = (report?.recipients ?? []).map((r) => r.action).filter(Boolean)
  if (actions.includes('failed')) return 'failed'
  if (actions.length && actions.every((a) => a === 'delayed')) return 'delayed'
  return null
}

/**
 * The words kept and shown for a failure: a FIXED phrase per enhanced status code (security
 * review L5). The report's own Diagnostic-Code is written by whoever sent the report, so it never
 * reaches a notice, the address list or the mail log.
 */
export function statusPhrase(status: string | null): string {
  const s = /^([245])\.(\d{1,3})\.(\d{1,3})$/.exec(String(status ?? '').trim())
  if (!s) return 'Not delivered'
  const [, cls, subj, det] = s
  const code = `${cls}.${subj}.${det}`
  const named: Record<string, string> = {
    '5.1.1': 'The mailbox does not exist',
    '5.1.10': 'The recipient was not found',
    '5.1.0': 'The address was refused',
    '5.1.2': 'The domain does not exist',
    '5.2.1': 'The mailbox is disabled',
    '5.2.2': 'The mailbox is full',
    '5.3.4': 'The message was too large',
    '5.4.1': 'The recipient refused the message',
    '5.4.7': 'Delivery took too long',
    '5.7.1': 'The message was refused',
    '4.2.2': 'The mailbox is full (still trying)',
    '4.4.7': 'Delivery is taking longer than usual'
  }
  if (named[code]) return `${named[code]} (${code})`
  if (cls === '4') return `Delivery is delayed (${code})`
  if (subj === '1') return `The address is not valid (${code})`
  if (subj === '7') return `The message was refused (${code})`
  return `Not delivered (${code})`
}
