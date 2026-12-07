import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Partner chat: the partner event stream has no socket, so every place that tells sockets about
// a chat message (`emit('chat:message'`) must also tell the partner streams
// (`announceOutsideChat(`, services/partner/chat-live.ts), or be listed here with why not.

const SRC = join(fileURLToPath(new URL('.', import.meta.url)), '../../..')

/** File (relative to api/src) → why it may emit without announcing. */
const ALLOW: Record<string, string> = {}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) {
      if (name === 'node_modules' || name === 'test') continue
      walk(p, out)
    } else if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('.d.ts')) out.push(p)
  }
  return out
}

describe('outside chat emit guard', () => {
  const sites = walk(SRC)
    .map((p) => ({ rel: relative(SRC, p), text: readFileSync(p, 'utf8') }))
    .filter((f) => f.text.includes("emit('chat:message'"))

  it('finds the known emit sites', () => {
    expect(sites.length).toBeGreaterThanOrEqual(5)
  })

  it('every chat:message emit site also announces to the partner streams', () => {
    const missing = sites
      .filter((f) => !f.text.includes('announceOutsideChat(') && !(f.rel in ALLOW))
      .map((f) => f.rel)
    expect(missing).toEqual([])
  })

  it('no stale ALLOW entry', () => {
    const stale = Object.keys(ALLOW).filter((rel) => {
      const site = sites.find((f) => f.rel === rel)
      return !site || site.text.includes('announceOutsideChat(')
    })
    expect(stale).toEqual([])
  })
})
