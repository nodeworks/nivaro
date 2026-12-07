import { describe, expect, it } from 'vitest'
import { removedPartnerHooks } from '../../../extensions/loader.js'

// An extension built for an older kit that still calls a removed partner account hook must fail
// to load loudly (fail closed), never run on with accounts core no longer judges.
describe('removed ctx.partnerHosts account hooks', () => {
  it('each throws with the extension id and the fix', () => {
    const hooks = removedPartnerHooks('old-ext')
    for (const name of [
      'registerAccountCheck',
      'registerSecondFactor',
      'registerAccountLister',
      'startSetupSession',
      'setPassword'
    ]) {
      expect(() => hooks[name]()).toThrow(/old-ext.*partnerHosts\.\w+.*removed.*Partner workspaces/)
    }
  })
})
