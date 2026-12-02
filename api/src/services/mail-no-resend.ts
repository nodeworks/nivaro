// What a mail-log Resend would lose (2026-12-02, ctx.mail.send). The log keeps the rendered body
// and one address list, never the attachments, the CC split or the Reply-To. A send that had any
// of them stores its body with a leading marker naming them; the Resend route and the automatic
// retry refuse such a row instead of replaying a copy without the vendor's Excel, with every CC
// promoted to To and replies going to the platform sender. The marker is an HTML comment at the
// very start of the STORED copy only (never in the mail that goes out), so a body cut at the
// stored 200,000 characters keeps it.

export type NoResendPart = 'attachments' | 'cc' | 'reply-to'

const ORDER: NoResendPart[] = ['attachments', 'cc', 'reply-to']
const MARK = /^<!--nvr:no-resend:([a-z,-]+)-->/

/** The stored copy of `html`, marked with what a resend would lose (unchanged when nothing). */
export function markNoResend(html: string, parts: NoResendPart[]): string {
  const list = ORDER.filter((p) => parts.includes(p))
  return list.length ? `<!--nvr:no-resend:${list.join(',')}-->${html}` : html
}

/** What a resend of this stored body would lose ([] = it can be resent). */
export function noResendParts(body: unknown): NoResendPart[] {
  const m = MARK.exec(String(body ?? ''))
  if (!m) return []
  return ORDER.filter((p) => m[1].split(',').includes(p))
}

/** The sentence a refused Resend shows, naming what the original had. */
export function noResendReason(parts: NoResendPart[]): string {
  const words = parts.map((p) =>
    p === 'attachments' ? 'attachments' : p === 'cc' ? 'copies (CC)' : 'a reply-to address'
  )
  const said =
    words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}` : words[0]
  return `This email had ${said}, which the log does not keep. Send it again from where it started.`
}
