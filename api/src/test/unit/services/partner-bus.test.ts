import { describe, expect, it } from 'vitest'
import { runWithTenantDb } from '../../../db/tenant-context.js'
import { emitPartnerEvent, onPartnerEvent } from '../../../services/partner/bus.js'
import type { PartnerBusEvent } from '../../../services/partner/types.js'

// The in-process partner bus: listeners per app, a throwing listener never stops the others.

function inApp(id: string, fn: () => void): void {
  runWithTenantDb({} as never, id.toLowerCase(), fn, id)
}

const ev: PartnerBusEvent = { kind: 'record_changed', collection: 'quotes', item: '7' }

describe('partner bus', () => {
  it('tells every listener, past one that throws, and stops after unsubscribe', () => {
    const heard: string[] = []
    const offA = onPartnerEvent(() => {
      throw new Error('listener broke')
    })
    const offB = onPartnerEvent((e) => heard.push(e.kind))
    expect(() => emitPartnerEvent(ev)).not.toThrow()
    expect(heard).toEqual(['record_changed'])
    offA()
    offB()
    emitPartnerEvent(ev)
    expect(heard).toEqual(['record_changed'])
  })

  it("never hands one app's event to another app's listener", () => {
    const heard: string[] = []
    let offA = () => {}
    let offB = () => {}
    inApp('A', () => {
      offA = onPartnerEvent(() => heard.push('A'))
    })
    inApp('B', () => {
      offB = onPartnerEvent(() => heard.push('B'))
    })
    inApp('A', () => emitPartnerEvent(ev))
    expect(heard).toEqual(['A'])
    inApp('B', () => emitPartnerEvent(ev))
    expect(heard).toEqual(['A', 'B'])
    offA()
    offB()
  })
})
