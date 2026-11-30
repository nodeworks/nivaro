import { describe, expect, it } from 'vitest'
import { awsProvider } from '../../../services/hub/providers/aws/adapter.js'
import type { PlannedOp } from '../../../services/hub/providers/types.js'
import { desired, harness, observedOf } from './hub-aws-harness.js'

// Full domains (2026-11-29): aws.listener_certificate — one more ACM certificate on a deploy
// location's HTTPS listener (AddListenerCertificates / DescribeListenerCertificates /
// RemoveListenerCertificates), against recorded (fixture) answers. Never a live AWS call.

const LS =
  'arn:aws:elasticloadbalancing:us-east-1:123456789012:listener/app/shop-lb/50dc6c495c0c9188/f2f7dc8efc522ab2'
const DEFAULT_CERT = 'arn:aws:acm:us-east-1:123456789012:certificate/0123fake'
const CERT = 'arn:aws:acm:us-east-1:123456789012:certificate/4567fake'
const ID = `${LS}|${CERT}`
const TYPE = 'aws.listener_certificate'

const deleteOp = (): PlannedOp =>
  awsProvider.plan(
    harness({}).ctx,
    null,
    observedOf({
      type: TYPE,
      externalId: ID,
      fields: { region: 'us-east-1', listener: LS, certificate: CERT },
      status: 'active'
    })
  )[0]

describe('aws.listener_certificate', () => {
  it('is a shared (or app) part with no update and no tags', () => {
    const t = awsProvider.types.find((x) => x.key === TYPE)
    expect(t?.scopes).toEqual(['app', 'shared'])
    expect(t?.capabilities).toMatchObject({ create: true, update: false, delete: true, tag: false })
    expect(t?.refs.map((r) => r.type)).toEqual(['aws.listener', 'aws.acm_certificate'])
  })

  it('observes an extra certificate on the listener (never the default one)', async () => {
    const h = harness({ 'elbv2:DescribeListenerCertificates': 'elb-describe-listener-certs.xml' })
    const o = await awsProvider.observe(h.ctx, TYPE, ID)
    expect(o).toMatchObject({
      type: TYPE,
      externalId: ID,
      status: 'active',
      fields: { region: 'us-east-1', listener: LS, certificate: CERT }
    })
    expect(h.of('DescribeListenerCertificates')[0].params).toMatchObject({ ListenerArn: LS })
    expect(await awsProvider.observe(h.ctx, TYPE, `${LS}|${DEFAULT_CERT}`)).toBeNull()
  })

  it('a listener that is gone answers null', async () => {
    const h = harness({
      'elbv2:DescribeListenerCertificates': { status: 400, file: 'elb-error-listener-notfound.xml' }
    })
    expect(await awsProvider.observe(h.ctx, TYPE, ID)).toBeNull()
  })

  it('create adds the certificate to the listener; the id names both', async () => {
    const h = harness({
      'elbv2:DescribeListenerCertificates': [
        'elb-describe-listener-certs-default.xml',
        'elb-describe-listener-certs.xml'
      ],
      'elbv2:AddListenerCertificates': 'elb-add-listener-certs.xml'
    })
    const d = desired(TYPE, {}, { refs: { listener: LS, certificate: CERT } })
    const [op] = awsProvider.plan(h.ctx, d, null)
    expect(op.kind).toBe('create')
    const res = await awsProvider.apply(h.ctx, op, d)
    expect(res.externalId).toBe(ID)
    expect(h.of('AddListenerCertificates')[0].params).toMatchObject({
      ListenerArn: LS,
      'Certificates.member.1.CertificateArn': CERT
    })
  })

  it('another certificate is a replace guarded by the engine key $status', () => {
    const o = observedOf({
      type: TYPE,
      externalId: ID,
      fields: { region: 'us-east-1', listener: LS, certificate: CERT },
      status: 'active'
    })
    const d = desired(TYPE, {}, { refs: { listener: LS, certificate: DEFAULT_CERT } })
    const ops = awsProvider.plan(harness({}).ctx, d, o)
    expect(ops.map((x) => x.kind)).toEqual(['replace'])
    expect(ops[0].preconditions).toMatchObject({ $status: 'active' })
  })

  it('delete removes it from the listener (the engine key $exists)', async () => {
    const op = deleteOp()
    expect(op.kind).toBe('delete')
    expect(op.preconditions).toEqual({ $exists: true })
    const h = harness({
      'elbv2:DescribeListenerCertificates': 'elb-describe-listener-certs.xml',
      'elbv2:RemoveListenerCertificates': 'elb-remove-listener-certs.xml'
    })
    await awsProvider.apply(h.ctx, op, null)
    expect(h.of('RemoveListenerCertificates')[0].params).toMatchObject({
      ListenerArn: LS,
      'Certificates.member.1.CertificateArn': CERT
    })
  })

  it('a delete after the listener went is done', async () => {
    const h = harness({
      'elbv2:DescribeListenerCertificates': 'elb-describe-listener-certs.xml',
      'elbv2:RemoveListenerCertificates': { status: 400, file: 'elb-error-listener-notfound.xml' }
    })
    await expect(awsProvider.apply(h.ctx, deleteOp(), null)).resolves.toBeTruthy()
  })
})
