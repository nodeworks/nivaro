import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { emitPartnerEvent, onPartnerEvent } from '../../../services/partner/bus.js'
import type { PartnerBusEvent } from '../../../services/partner/types.js'

// The cross-replica relay: events go out on the app's own channel (tenant in the name), another
// replica's events are heard, a malformed message is dropped, and the subscription ends with the
// last listener.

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

const ev: PartnerBusEvent = { kind: 'record_changed', collection: 'quotes', item: '7' }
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
})
