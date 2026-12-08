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
 * and drops `>` quoted lines anywhere. The result is trimmed, runs of blank lines folded, and
 * capped at 10,000 characters.
 */
export const MAX_REPLY_CHARS = 10_000

const CUT_LINE = [
  /^\s*-{2,}\s*original message\s*-{2,}\s*$/i,
  /^\s*_{10,}\s*$/,
  /^\s*get outlook for (ios|android)\s*$/i,
  /^\s*sent from my (iphone|ipad|android|mobile)/i
]
const HEADER_START = /^\s*\*?(from|von|de|van)\s*:\*?\s+\S/i
const HEADER_FOLLOW = /^\s*\*?(sent|date|to|subject|cc|gesendet|envoy[ée]|datum)\s*:\*?/i
const WROTE = /^\s*on\s.{3,200}\bwrote:\s*$/i
const WROTE_START = /^\s*on\s.{3,200}$/i
const WROTE_END = /^.{0,200}\bwrote:\s*$/i

export function stripQuoted(text: string): string {
  const lines = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .slice(0, 400_000)
    .split('\n')
  let cut = lines.length
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (CUT_LINE.some((re) => re.test(line))) {
      cut = i
      break
    }
    if (HEADER_START.test(line)) {
      const next = lines.slice(i + 1, i + 5)
      if (next.some((l) => HEADER_FOLLOW.test(l))) {
        cut = i
        break
      }
    }
    if (WROTE.test(line) || (WROTE_START.test(line) && WROTE_END.test(lines[i + 1] ?? ''))) {
      cut = i
      break
    }
  }
  const kept = lines.slice(0, cut).filter((l) => !/^\s*>/.test(l))
  const out = kept
    .join('\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return out.length > MAX_REPLY_CHARS ? `${out.slice(0, MAX_REPLY_CHARS - 1)}…` : out
}

/** A ≤ 500-character one-line preview (refused replies only, so admins can see what was refused). */
export function previewOf(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 500)
}
