import { describe, expect, it } from 'vitest'
import { ec2InstanceDef } from '../../../services/hub/providers/aws/compute.js'
import { desired, harness, observedOf } from './hub-aws-harness.js'

// loccost: a retried instance-type change always ends with the box started. A resize asks for
// `running: true`, so a retry that finds the box stopped (the first try's stop timed out, or its
// start failed) still starts it. Recorded answers only.

const ok = (action: string) => ({
  body: `<${action}Response xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><requestId>r-1</requestId><return>true</return></${action}Response>`
})

const h = () =>
  harness({
    'ec2:StopInstances': ok('StopInstances'),
    'ec2:StartInstances': ok('StartInstances'),
    'ec2:ModifyInstanceAttribute': ok('ModifyInstanceAttribute')
  })

const box = (status: string, type: string) =>
  observedOf({
    type: 'aws.ec2_instance',
    externalId: 'i-1',
    status,
    fields: { region: 'us-east-1', instance_type: type, running: status === 'running' }
  })

describe('a retried type change ends with the box started', () => {
  it('the retry after a stop that timed out modifies and starts the stopped box', async () => {
    const x = h()
    await ec2InstanceDef.update?.(
      x.ctx,
      'i-1',
      'us-east-1',
      desired('aws.ec2_instance', { instance_type: 't3.small', running: true }),
      box('stopped', 't3.medium'),
      new Set(['instance_type', 'running']),
      {} as never
    )
    expect(x.calls.map((c) => c.action)).toEqual(['ModifyInstanceAttribute', 'StartInstances'])
  })

  it('the retry after a start that failed (type already changed) starts it', async () => {
    const x = h()
    await ec2InstanceDef.update?.(
      x.ctx,
      'i-1',
      'us-east-1',
      desired('aws.ec2_instance', { instance_type: 't3.small', running: true }),
      box('stopped', 't3.small'),
      new Set(['running']),
      {} as never
    )
    expect(x.calls.map((c) => c.action)).toEqual(['StartInstances'])
  })

  it('without running, a box that was stopped by hand stays stopped (the old behaviour)', async () => {
    const x = h()
    await ec2InstanceDef.update?.(
      x.ctx,
      'i-1',
      'us-east-1',
      desired('aws.ec2_instance', { instance_type: 't3.small' }),
      box('stopped', 't3.medium'),
      new Set(['instance_type']),
      {} as never
    )
    expect(x.calls.map((c) => c.action)).toEqual(['ModifyInstanceAttribute'])
  })

  it('a spot instance refuses a type change at plan', () => {
    expect(() =>
      ec2InstanceDef.checkPlan?.(
        desired('aws.ec2_instance', { instance_type: 't3.small' }),
        observedOf({
          type: 'aws.ec2_instance',
          externalId: 'i-1',
          fields: { instance_type: 't3.medium', market: 'spot' }
        }),
        h().ctx
      )
    ).toThrow(/spot/)
  })
})
