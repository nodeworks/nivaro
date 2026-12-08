/**
 * Inbound mail — what a person actually wrote in a reply: the reply's plain text (Graph's text
 * rendering) with the quoted history and the "we sent you this because" footer of our own mail
 * removed. Pure; tested on Outlook desktop / web / phone and Gmail-style shapes.
 *
 * Cuts at the FIRST of:
 *   -----Original Message-----            (Outlook desktop, older)
 *   ________________________________      (Outlook web / new Outlook: a rule of underscores)
 *   From: … followed within 4 lines by Sent: / Date: / To: / Subject:   (Outlook header block)
 *   On <date>, <name> wrote:             (Gmail / Apple, may wrap onto two lines)
 *   Get Outlook for iOS / Android        (the phone app's signature line)
 *   our own footer ("This is an automated notification…", "You're getting this because…"): a
 *                                        reply with no separator at all still stops there
 * and drops `>` quoted lines anywhere. The result is trimmed, runs of blank lines folded, and
 * capped at 10,000 characters.
 */
export const MAX_REPLY_CHARS = 10_000

// Every pattern runs on the first MAX_LINE characters of ONE line (trimmed), anchored, with no
// nested repeats: linear on any input (security review 2026-12-08, H2). The kept text is the
// whole line.
const MAX_LINE = 2_000
const CUT_LINE = [
  /^-{2,}[ \t]*original message[ \t]*-{2,}$/i,
  /^_{10,}$/,
  /^get outlook for (ios|android)$/i,
  /^sent from my (iphone|ipad|android|mobile)/i,
  /this is an automated notification\. please do not reply/i,
  /^you(?:'|’|&rsquo;)re getting this because /i
]
const HEADER_START = /^\*?(from|von|de|van)[ \t]*:\*?[ \t]+\S/i
const HEADER_FOLLOW = /^\*?(sent|date|to|subject|cc|gesendet|envoy[ée]|datum)[ \t]*:\*?/i
const WROTE = /^on[ \t].{3,200}\bwrote:$/i
const WROTE_START = /^on[ \t].{3,200}$/i
const WROTE_END = /^.{0,200}\bwrote:$/i

export function stripQuoted(text: string): string {
  const lines = String(text ?? '')
    .slice(0, 400_000)
    .split(/\r\n|\r|\n/)
    .map((l) => l.trimEnd())
  const head = (l: string | undefined) => (l ?? '').trimStart().slice(0, MAX_LINE)
  let cut = lines.length
  for (let i = 0; i < lines.length; i++) {
    const line = head(lines[i])
    if (CUT_LINE.some((re) => re.test(line))) {
      cut = i
      break
    }
    if (HEADER_START.test(line)) {
      const next = lines.slice(i + 1, i + 5)
      if (next.some((l) => HEADER_FOLLOW.test(head(l)))) {
        cut = i
        break
      }
    }
    if (WROTE.test(line) || (WROTE_START.test(line) && WROTE_END.test(head(lines[i + 1])))) {
      cut = i
      break
    }
  }
  const kept = lines.slice(0, cut).filter((l) => !l.trimStart().startsWith('>'))
  const out = kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return out.length > MAX_REPLY_CHARS ? `${out.slice(0, MAX_REPLY_CHARS - 1)}…` : out
}

/** A ≤ 500-character one-line preview (refused replies only, so admins can see what was refused). */
export function previewOf(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 500)
}

/**
 * A reply's text written as a comment or chat message must not page people: every `@` the
 * comment / chat mention reader would take as a handle gets a word joiner after it (the text reads
 * the same). One exception: an explicit `@handle` the reply STARTS with (someone answering
 * "@pat can you look") stays a mention (security review 2026-12-08, L2).
 */
export function quietMailedMentions(text: string): string {
  const lead = /^@[\w.-]{1,64}\b/.exec(text)?.[0].length ?? 0
  return text.replace(/@(?=[\w[])/g, (at: string, i: number) =>
    lead > 0 && i === 0 ? at : '@\u2060'
  )
}
