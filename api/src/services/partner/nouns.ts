import { partnerConfig } from './config.js'

/**
 * What a partner workspace calls its people, from its branding (`member_noun` /
 * `member_noun_plural`, e.g. "Vendor" / "vendors"); default "Partner" / "partners". Without a
 * workspace id, the only configured partner workspace's nouns (more than one = the default).
 * Never throws: a failed read answers the default (the nouns are words, never access).
 */
export const DEFAULT_PARTNER_NOUNS = Object.freeze({ one: 'Partner', many: 'partners' })

const word = (v: unknown, max = 40): string | null => {
  if (typeof v !== 'string') return null
  const s = v.replace(/\s+/g, ' ').trim()
  return s && s.length <= max ? s : null
}

export async function partnerNouns(workspaceId?: string): Promise<{ one: string; many: string }> {
  try {
    const cfg = await partnerConfig()
    const ws = workspaceId
      ? cfg.workspaces.get(String(workspaceId).toLowerCase())
      : cfg.workspaces.size === 1
        ? [...cfg.workspaces.values()][0]
        : undefined
    const b = ws?.branding ?? {}
    return {
      one: word(b.member_noun) ?? DEFAULT_PARTNER_NOUNS.one,
      many: word(b.member_noun_plural) ?? DEFAULT_PARTNER_NOUNS.many
    }
  } catch {
    return { ...DEFAULT_PARTNER_NOUNS }
  }
}
