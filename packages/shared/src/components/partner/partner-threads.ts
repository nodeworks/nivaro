/**
 * Partner threads on a record's comments: every comment with a `partner_org_id` belongs to that
 * organisation's thread (the people there read and write it on their partner site); the rest is
 * the internal thread. Texts in a partner thread are shown as plain text, never as markup — a
 * partner wrote them, and the partner API stores them as escaped paragraphs.
 */

export interface PartnerThreadComment {
  partner_org_id?: string | null
  partner_org_name?: string | null
  /** 'partner' when someone at the organisation wrote it (server, when it sends it). */
  origin?: string | null
  created_at?: string
}

/**
 * Who wrote a comment in an organisation's thread, ONLY as the server says it (`origin`):
 * 'partner' = someone at the organisation, any other origin = staff, no origin = unknown (null,
 * so no label at all). Authorship is never inferred from the text: comment text is
 * user-controlled, and staff rich text starts with `<p>` just as a partner's stored form does.
 */
export function partnerAuthorship(c: PartnerThreadComment): 'partner' | 'staff' | null {
  if (!c.partner_org_id || !c.origin) return null
  return c.origin === 'partner' ? 'partner' : 'staff'
}

export interface PartnerThread {
  orgId: string
  name: string
  count: number
}

/** The organisation threads in these comments, by name (a stable order while someone reads). */
export function partnerThreadsOf(comments: PartnerThreadComment[]): PartnerThread[] {
  const by = new Map<string, PartnerThread>()
  for (const c of comments) {
    const id = c.partner_org_id ? String(c.partner_org_id) : ''
    if (!id) continue
    const key = id.toLowerCase()
    const t = by.get(key)
    if (t) {
      t.count++
      if (!t.name && c.partner_org_name) t.name = c.partner_org_name
    } else by.set(key, { orgId: id, name: c.partner_org_name?.trim() || '', count: 1 })
  }
  return [...by.values()]
    .map((t) => ({ ...t, name: t.name || 'Partner organisation' }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.orgId.localeCompare(b.orgId))
}

/** Whether a comment belongs to the thread (`null` = the internal thread). */
export function inPartnerThread(c: PartnerThreadComment, orgId: string | null): boolean {
  const own = c.partner_org_id ? String(c.partner_org_id).toLowerCase() : null
  return orgId === null ? own === null : own === orgId.toLowerCase()
}

const BLOCKS = 'p,div,li,tr,blockquote,pre,h1,h2,h3,h4,h5,h6'

/**
 * The words of a stored comment as plain text, paragraphs kept as line breaks. A sibling of
 * `htmlToText()` (lib/sanitize-html.ts), which collapses every break to a space: change the two
 * together (same inert-DOMParser rule). Parsed into an
 * INERT document (DOMParser: nothing loads, no handler runs) and read back as text: the result
 * is rendered as a text node, so no markup a partner typed ever becomes markup on this page.
 */
export function partnerPlainText(stored: string): string {
  const raw = String(stored ?? '')
  if (typeof DOMParser !== 'undefined') {
    const doc = new DOMParser().parseFromString(raw, 'text/html')
    for (const el of doc.body.querySelectorAll('script,style,template,noscript')) el.remove()
    for (const el of doc.body.querySelectorAll('br')) el.replaceWith(doc.createTextNode('\n'))
    for (const el of doc.body.querySelectorAll(BLOCKS)) {
      el.prepend(doc.createTextNode('\n'))
      el.append(doc.createTextNode('\n'))
    }
    return tidy(doc.body.textContent ?? '')
  }
  return tidy(
    raw
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/?(p|div|li|tr|blockquote|pre|h[1-6])\b[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
  )
}

function tidy(text: string): string {
  return text
    .replace(/[ \t\f\v\r]+\n/g, '\n')
    .replace(/\n[ \t\f\v\r]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
