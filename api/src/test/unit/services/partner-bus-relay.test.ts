import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  emitPartnerEvent,
  noteRecordChanged,
  onPartnerEvent
} from '../../../services/partner/bus.js'
import type { PartnerBusEvent } from '../../../services/partner/types.js'

// The cross-replica relay: events go out on the app's own channel (tenant in the name), another
// replica's events are heard, a malformed message is dropped, and the subscription ends with the
// last listener.

const cfg = vi.hoisted(() => ({
  present: true,
  fail: false,
  views: new Map<string, Map<string, unknown>>([['ws', new Map([['quotes', {}]])]])
}))
vi.mock('../../../services/partner/config.js', () => ({
  partnerTablesPresent: async () => cfg.present,
  partnerConfig: async () => {
    if (cfg.fail) throw new Error('read failed')
    return { workspaces: new Map(), hosts: [], views: cfg.views }
  }
}))

// currentTenantKey can be made to throw once when the relay start (startRelay) reads it — that
// read must stay inside its try. app-state's own reads (the relay box, listeners) are untouched.
const tk = vi.hoisted(() => ({ throwNext: 0 }))
vi.mock('../../../services/tenant-rooms.js', async (orig) => {
  const real = await orig<typeof import('../../../services/tenant-rooms.js')>()
  return {
    ...real,
    currentTenantKey: () => {
      if (tk.throwNext > 0 && /\bstartRelay\b/.test(new Error().stack ?? '')) {
        tk.throwNext--
        throw new Error('no tenant store')
      }
      return real.currentTenantKey()
    }
  }
})

const r = vi.hoisted(() => {
  const subs = { conn: null as unknown, published: [] as Array<[string, string]> }
  return subs
})
vi.mock('../../../services/io-holder.js', () => ({
  getApp: () => ({
    redis: {
      publish: vi.fn(async (c: string, m: string) => {
        r.published.push([c, m])
        return 1
      }),
      duplicate: () => r.conn
    }
  })
}))

function fakeConn() {
  const c = Object.assign(new EventEmitter(), {
    subscribe: vi.fn(async () => 1),
    quit: vi.fn(async () => 'OK')
  })
  r.conn = c
  return c
}

const ev: PartnerBusEvent = {
  kind: 'record_changed',
  collection: 'quotes',
  item: '7',
  changedFields: ['title']
}
const tick = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

describe('partner bus relay', () => {
  it('publishes on a tenant-named channel and hears another replica', async () => {
    const conn = fakeConn()
    const heard: PartnerBusEvent[] = []
    const off = onPartnerEvent((e) => heard.push(e))
    await tick()
    expect(conn.subscribe).toHaveBeenCalledTimes(1)
    const channel = (conn.subscribe.mock.calls[0] as unknown as [string])[0]
    expect(channel).toMatch(/nvr:partner-events:/)

    emitPartnerEvent(ev)
    expect(heard).toEqual([ev])
    expect(r.published[0]?.[0]).toBe(channel)
    const own = JSON.parse(r.published[0]?.[1] ?? '{}')

    conn.emit('message', channel, JSON.stringify(own)) // our own echo: ignored
    conn.emit('message', channel, JSON.stringify({ node: 'other', e: ev }))
    conn.emit('message', channel, JSON.stringify({ node: 'other', e: { kind: 'nope' } }))
    conn.emit('message', channel, 'not json')
    await tick()
    expect(heard).toEqual([ev, ev])

    off()
    await tick()
    expect(conn.quit).toHaveBeenCalled()
  })

  it("relays an extension touch (and its workspace) from another replica; a stray flag isn't one", async () => {
    const conn = fakeConn()
    const heard: PartnerBusEvent[] = []
    const off = onPartnerEvent((e) => heard.push(e))
    await tick()
    const channel = (conn.subscribe.mock.calls[0] as unknown as [string])[0]
    const touch: PartnerBusEvent = {
      kind: 'record_changed',
      collection: 'vendor_bids',
      item: '12',
      touch: true,
      workspace: 'aaaaaaaa-1111-4111-8111-111111111111',
      orgId: 'cccccccc-3333-4333-8333-333333333333',
      minMay: 'reply'
    }
    emitPartnerEvent(touch)
    expect(JSON.parse(r.published.at(-1)?.[1] ?? '{}').e).toEqual(touch)
    conn.emit('message', channel, JSON.stringify({ node: 'other', e: touch }))
    conn.emit(
      'message',
      channel,
      JSON.stringify({
        node: 'other',
        e: {
          kind: 'record_changed',
          collection: 'q',
          item: '1',
          touch: 'yes',
          workspace: 'w',
          orgId: 'o',
          minMay: 'edit'
        }
      })
    )
    await tick()
    expect(heard).toEqual([touch, touch, { kind: 'record_changed', collection: 'q', item: '1' }])
    off()
    await tick()
  })

  it('retries the subscription after a failed start', async () => {
    const bad = Object.assign(new EventEmitter(), {
      subscribe: vi.fn(async () => {
        throw new Error('down')
      }),
      quit: vi.fn(),
      disconnect: vi.fn()
    })
    r.conn = bad
    const off1 = onPartnerEvent(() => {})
    await tick()
    expect(bad.disconnect).toHaveBeenCalled()
    const good = fakeConn()
    const off2 = onPartnerEvent(() => {})
    await tick()
    expect(good.subscribe).toHaveBeenCalled()
    off1()
    off2()
  })

  it('never rejects when reading the tenant fails: no relay this time, the next listener retries', async () => {
    const rejections: unknown[] = []
    const onRejection = (err: unknown) => rejections.push(err)
    process.on('unhandledRejection', onRejection)
    try {
      const unused = fakeConn()
      tk.throwNext = 1
      const off1 = onPartnerEvent(() => {})
      await tick()
      await new Promise((resolve) => setImmediate(resolve))
      expect(tk.throwNext).toBe(0)
      expect(rejections).toEqual([])
      expect(unused.subscribe).not.toHaveBeenCalled()
      const good = fakeConn()
      const off2 = onPartnerEvent(() => {})
      await tick()
      expect(good.subscribe).toHaveBeenCalled()
      off1()
      off2()
    } finally {
      process.off('unhandledRejection', onRejection)
    }
  })
})

describe('noteRecordChanged', () => {
  const heardOne = async (fn: () => void) => {
    const heard: PartnerBusEvent[] = []
    const off = onPartnerEvent((e) => heard.push(e))
    fn()
    await tick()
    off()
    return heard
  }
  it('emits with the field names when a workspace has a view, matching case-insensitively', async () => {
    const heard = await heardOne(() => noteRecordChanged('Quotes', 7, ['title', '$state']))
    expect(heard).toEqual([
      {
        kind: 'record_changed',
        collection: 'Quotes',
        item: '7',
        changedFields: ['title', '$state'].filter((f) => !f.startsWith('$'))
      }
    ])
  })
  it('emits a create with no field names, carrying the action', async () => {
    const heard = await heardOne(() => noteRecordChanged('quotes', 3, [], 'create'))
    expect(heard).toEqual([
      {
        kind: 'record_changed',
        collection: 'quotes',
        item: '3',
        changedFields: [],
        action: 'create'
      }
    ])
    expect(await heardOne(() => noteRecordChanged('quotes', 3, [], 'delete'))).toEqual([])
  })
  it('emits nothing without a view, without tables, on a failed read, or for bulk / aspect / no names', async () => {
    expect(await heardOne(() => noteRecordChanged('other', 1, ['title']))).toEqual([])
    cfg.present = false
    expect(await heardOne(() => noteRecordChanged('quotes', 1, ['title']))).toEqual([])
    cfg.present = true
    cfg.fail = true
    expect(await heardOne(() => noteRecordChanged('quotes', 1, ['title']))).toEqual([])
    cfg.fail = false
    expect(await heardOne(() => noteRecordChanged('quotes', '*', ['title']))).toEqual([])
    expect(await heardOne(() => noteRecordChanged('quotes', 1, ['$comments']))).toEqual([])
    expect(await heardOne(() => noteRecordChanged('quotes', 1))).toEqual([])
  })
})
