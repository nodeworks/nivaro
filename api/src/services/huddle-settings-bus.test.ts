import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// Security review of M-3: a huddle settings change reaches every replica at once. The process that
// saved announces it (app, process, fingerprint of the replaced outside server — never anything
// secret); every other process drops that app's cached settings and, when its copy named the
// replaced outside server, retires it for the window.

const h = vi.hoisted(() => ({ heard: [] as unknown[][] }))
vi.mock('./huddle-settings.js', () => ({
  heardHuddleSettingsChange: (...a: unknown[]) => h.heard.push(a)
}))

const {
  announceHuddleSettingsChange,
  huddleSettingsChannel,
  parseHuddleSettingsChange,
  startHuddleSettingsBus
} = await import('./huddle-settings-bus.js')

/** One fake Redis: publish reaches every subscribed duplicate. */
function fakeRedis() {
  const subs: EventEmitter[] = []
  const channels = new Map<EventEmitter, Set<string>>()
  const published: Array<[string, string]> = []
  const redis = {
    published,
    publish: async (c: string, m: string) => {
      published.push([c, m])
      for (const s of subs) if (channels.get(s)?.has(c)) s.emit('message', c, m)
      return 1
    },
    duplicate: () => {
      const e = new EventEmitter() as EventEmitter & Record<string, unknown>
      e.subscribe = async (c: string) => {
        channels.set(e, new Set([...(channels.get(e) ?? []), c]))
      }
      e.quit = async () => {
        subs.splice(subs.indexOf(e), 1)
      }
      e.disconnect = () => {}
      subs.push(e)
      return e
    }
  }
  return redis
}

beforeEach(() => {
  h.heard.length = 0
})

describe('huddle settings bus', () => {
  it('other processes hear a change (app, old server) at once; the announcer does not', async () => {
    const redis = fakeRedis()
    const stopA = await startHuddleSettingsBus({
      redis: redis as never,
      instance: 'A',
      windowMs: 9
    })
    const stopB = await startHuddleSettingsBus({
      redis: redis as never,
      instance: 'B',
      windowMs: 9
    })
    announceHuddleSettingsChange(redis as never, { t: 'APP-1', i: 'A', o: '0123456789abcdef' })
    await vi.waitFor(() => expect(h.heard).toEqual([['APP-1', '0123456789abcdef', 9]]))
    expect(redis.published[0][0]).toBe(huddleSettingsChannel())
    stopA?.()
    stopB?.()
  })

  it('a message carries no address, key or secret; malformed ones are ignored', () => {
    expect(parseHuddleSettingsChange('{"t":"","i":"x","o":"wss://old.example"}')).toEqual({
      t: '',
      i: 'x',
      o: null
    })
    expect(parseHuddleSettingsChange('nope')).toBeNull()
    expect(parseHuddleSettingsChange('{"t":1,"i":"x"}')).toBeNull()
  })

  it('without Redis nothing is announced or heard, and nothing throws', async () => {
    expect(await startHuddleSettingsBus({ redis: null, instance: 'A', windowMs: 1 })).toBeNull()
    expect(() => announceHuddleSettingsChange(null, { t: '', i: 'A', o: null })).not.toThrow()
    const broken = {
      publish: () => {
        throw new Error('down')
      }
    }
    expect(() =>
      announceHuddleSettingsChange(broken as never, { t: '', i: 'A', o: null })
    ).not.toThrow()
  })
})
