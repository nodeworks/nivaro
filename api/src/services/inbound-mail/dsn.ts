/**
 * Inbound mail — is a delivery report real? (security review 2026-12-08.)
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
 *  3. It came from a mail server, proven by our own Exchange:
 *       - `X-MS-Exchange-Organization-AuthAs: Internal` (stripped at the edge, stamped by our
 *         Exchange) — AND a system sender of OUR domain (mailer-daemon / postmaster /
 *         MicrosoftExchange…, or the null sender) AND Microsoft's own NDR marks
 *         (X-MS-Exchange-Message-Is-Ndr, or the MicrosoftExchange… sender with Exchange's SCL +
 *         AuthSource stamps): our own relay's non-delivery report. A person's mail is internal
 *         too, so AuthAs alone never verifies; or
 *       - a mailer-daemon / postmaster / MicrosoftExchange… sender (or the null sender) whose
 *         TRUSTED Authentication-Results (kit trustedAuthenticationResults: topmost, from a
 *         receiving service we trust) says spf=pass or dmarc=pass for the domain of one of the
 *         send's recipients (the remote server that refused it) — the From domain, when there is
 *         one, at that same recipient domain — and compauth is not fail.
 *         Never for our OWN domain that way: SPF for a Microsoft 365 domain passes from any
 *         tenant's shared servers, so a report about our own domain counts only with AuthAs
 *         Internal.
 *  4. Where the server names its relays (env INBOUND_MAIL_REPORTING_MTAS, comma list of host
 *     names / suffixes), the report's Reporting-MTA is one of them (our Exchange's report), or
 *     one of them or under a non-own recipient domain (a remote postmaster's). Always recorded.
 *
 * And the addresses it counts are ONLY the matched send's own recipients (To + Cc of that mail
 * log row); every other Final-Recipient is dropped.
 */
import {
  authMethodProperty,
  authMethodResult,
  exchangeAuthAsInternal,
  type MailHeaderLike,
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
  const m = new RegExp(`(?:^|;)\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i').exec(value)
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
  return text
    .split(/\r?\n\s*\r?\n/)
    .map((b) => b.trim())
    .filter(Boolean)
    .map(parseHeaderBlock)
}

const addressIn = (v: string | undefined): string | null => {
  const m = /(?:^|;)\s*<?([^\s<>;]+@[^\s<>;]+)>?\s*$/.exec(String(v ?? '').trim())
  return m ? m[1].toLowerCase() : null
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
  | { verified: true; via: 'internal' | 'postmaster'; reportingMta: string | null }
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

const EXCHANGE_SENDER = /^microsoftexchange[0-9a-f]*$/i

/** One header present (any value). */
const has = (headers: MailHeaderLike[], name: string) =>
  headers.some((h) => h.name.toLowerCase() === name)

/**
 * Judge one delivery report against the send it names (see the file comment).
 */
export function judgeDeliveryReport(o: {
  report: DeliveryReport | null
  headers: MailHeaderLike[]
  /** The From address (lower-case), null = the null sender / none. */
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
  const own = o.ownDomains.map((d) => d.toLowerCase()).filter(Boolean)
  const isOwn = (d: string) => own.some((x) => under(d, x))
  const relays = o.relays ?? reportingMtaList()
  const local = o.from ? o.from.slice(0, o.from.lastIndexOf('@')) : ''
  const fromDomain = o.from ? domainOf(o.from) : null

  // ── Our own Exchange's report. AuthAs Internal alone is not enough (any employee's mail is
  // internal): a SYSTEM sender of our own domain (or the null sender) and Microsoft's own NDR
  // marks — X-MS-Exchange-Message-Is-Ndr, or the MicrosoftExchange… sender with Exchange's
  // SCL + AuthSource stamps. Recipient domains (which a forger writes) never count here; where
  // the relays are named, only they do.
  if (exchangeAuthAsInternal(o.headers)) {
    const systemSender =
      o.from === null || (DAEMON.test(local) && !!fromDomain && isOwn(fromDomain))
    if (!systemSender) return no('An internal report must come from our mail system, not a person')
    const marked =
      has(o.headers, 'x-ms-exchange-message-is-ndr') ||
      (EXCHANGE_SENDER.test(local) &&
        has(o.headers, 'x-ms-exchange-organization-scl') &&
        has(o.headers, 'x-ms-exchange-organization-authsource'))
    if (!marked) return no('No Microsoft non-delivery mark on the report')
    if (relays.length && !(mta && relays.some((r) => under(mta, r))))
      return no('The report did not come from a listed relay (Reporting-MTA)')
    return { verified: true, via: 'internal', reportingMta: mta }
  }

  // ── A remote server's report: its postmaster, at a RECIPIENT's domain that is not ours, with
  // a trusted SPF/DMARC pass for that same domain.
  if (o.from && !DAEMON.test(local))
    return no('Not sent by a mail server (mailer-daemon / postmaster)')
  const allowed = [...new Set(o.sendTo.map(domainOf))].filter((d) => !isOwn(d))
  if (fromDomain && isOwn(fromDomain))
    return no('A report from our own domain counts only through our Exchange')
  const target = fromDomain ? allowed.find((a) => under(fromDomain, a)) : undefined
  if (o.from && !target) return no('The report’s sender is not at a recipient’s domain')
  if (relays.length) {
    const host = mta ?? ''
    const ok = host && (relays.some((r) => under(host, r)) || allowed.some((d) => under(host, d)))
    if (!ok) return no('The report did not come from a listed relay (Reporting-MTA)')
  }
  const ar = trustedAuthenticationResults(o.headers, o.trusted ?? inboundAuthservIds())
  if (!ar) return no('No trusted Authentication-Results on the report')
  if (authMethodResult(ar.value, 'compauth') === 'fail')
    return no('Our mail system marked the report as spoofed (compauth=fail)')
  // The domain that passed must be the sender's own recipient domain (null sender: any
  // non-own recipient domain).
  const domains = target ? [target] : allowed
  const passFor = (method: 'spf' | 'dmarc', props: string[]) => {
    if (authMethodResult(ar.value, method) !== 'pass') return false
    return props.some((p) => {
      const v = authMethodProperty(ar.value, method, p)
      const d = v ? domainOf(v.includes('@') ? v : `x@${v}`) : null
      return !!d && !isOwn(d) && domains.some((a) => under(d, a))
    })
  }
  if (passFor('dmarc', ['header.from']) || passFor('spf', ['smtp.mailfrom', 'smtp.helo']))
    return { verified: true, via: 'postmaster', reportingMta: mta }
  return no('The report’s sender did not pass SPF/DMARC for the recipient’s domain')
}

/** The failed recipients a verified report may count: its failed Final-Recipients that are the
 *  send's own recipients. */
export function countableFailures(report: DeliveryReport, sendTo: string[]): ReportRecipient[] {
  const mine = new Set(sendTo.map((a) => a.toLowerCase()))
  return report.recipients.filter(
    (r) => mine.has(r.address) && (r.action === 'failed' || !r.action)
  )
}
