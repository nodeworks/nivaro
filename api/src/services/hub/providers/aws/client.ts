import { createHash } from 'node:crypto'
import { withHubIdentity } from '../hub-identity.js'
import {
  type ConnectionSpec,
  isRetryableStatus,
  type ProviderContext,
  ProviderError
} from '../types.js'
import { type AwsCredentials, presignAwsUrl, signAwsRequest } from './sigv4.js'
import { AwsXmlError, awsXmlError, parseAwsXml, type XmlObject, xmlChild, xmlText } from './xml.js'

/**
 * The AWS client every `aws` type shares: SigV4-signed `ctx.fetch` calls (no AWS SDK) to the
 * Query APIs (EC2, RDS, ELBv2, STS), the JSON API (ACM), Route 53 (REST XML) and S3 (REST).
 *
 * Credentials: the connection's access key, or — when a role ARN is set — an STS AssumeRole
 * session (external id sent when set) cached in `ctx.tokens` until it expires. There are no
 * instance-metadata / instance-role credentials: the host list holds no metadata address and
 * safeFetch refuses it anyway.
 *
 * Hosts: exact per-region names (`ec2.<region>.amazonaws.com` …) for the connection's allowed
 * regions, plus `route53.amazonaws.com`. `*.amazonaws.com` is deliberately NOT used: the allow
 * list then also names which regions and services the Hub may reach. Commercial partition only.
 */

export const AWS_REGIONS = [
  'us-east-1',
  'us-east-2',
  'us-west-1',
  'us-west-2',
  'ca-central-1',
  'ca-west-1',
  'sa-east-1',
  'eu-west-1',
  'eu-west-2',
  'eu-west-3',
  'eu-central-1',
  'eu-central-2',
  'eu-north-1',
  'eu-south-1',
  'eu-south-2',
  'il-central-1',
  'me-south-1',
  'me-central-1',
  'af-south-1',
  'ap-east-1',
  'ap-south-1',
  'ap-south-2',
  'ap-northeast-1',
  'ap-northeast-2',
  'ap-northeast-3',
  'ap-southeast-1',
  'ap-southeast-2',
  'ap-southeast-3',
  'ap-southeast-4',
  'ap-southeast-5'
]

const REGION_RE = /^[a-z]{2}(-[a-z]+)+-\d$/
const ROLE_RE = /^arn:aws:iam::\d{12}:role\/[\w+=,.@/-]+$/

/** The connection's allowed regions (a list, or a comma-separated text). */
export function regionsOf(config: Record<string, unknown>): string[] {
  const raw = config.regions
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : []
  return [
    ...new Set(list.map((r) => String(r).trim().toLowerCase()).filter((r) => REGION_RE.test(r)))
  ]
}

export type AwsService =
  | 'ec2'
  | 'rds'
  | 'elbv2'
  | 'sts'
  | 'acm'
  | 's3'
  | 'route53'
  | 'pricing'
  | 'monitoring'
  | 'ecr'
  | 'secretsmanager'
  | 'ses'
  | 'iam'
  | 'sns'
  | 'ce'
  | 'budgets'
  | 'route53domains'
  | 'ssm'

const SIGN_NAME: Record<AwsService, string> = {
  ec2: 'ec2',
  rds: 'rds',
  elbv2: 'elasticloadbalancing',
  sts: 'sts',
  acm: 'acm',
  s3: 's3',
  route53: 'route53',
  pricing: 'pricing',
  monitoring: 'monitoring',
  ecr: 'ecr',
  secretsmanager: 'secretsmanager',
  ses: 'ses',
  iam: 'iam',
  sns: 'sns',
  ce: 'ce',
  budgets: 'budgets',
  route53domains: 'route53domains',
  ssm: 'ssm'
}
// Host label before `.<region>.amazonaws.com` (ECR's is `api.ecr`, SES v2's is `email`).
const HOST_PREFIX: Record<AwsService, string> = {
  ...SIGN_NAME,
  ecr: 'api.ecr',
  ses: 'email'
}
const QUERY_VERSION: Record<string, string> = {
  ec2: '2016-11-15',
  rds: '2014-10-31',
  elbv2: '2015-12-01',
  sts: '2011-06-15',
  monitoring: '2010-08-01',
  iam: '2010-05-08',
  sns: '2010-03-31'
}

/**
 * Task 44a: the AWS Price List Query API (GetProducts) answers from us-east-1 only (the Hub never
 * asks its other endpoints); the price book signs it with the connection's own credentials.
 */
export const AWS_PRICING_REGION = 'us-east-1'
export const AWS_PRICING_HOST = `api.pricing.${AWS_PRICING_REGION}.amazonaws.com`

/**
 * Task 40: services that answer from ONE fixed place whatever the connection's regions: Cost
 * Explorer and Route 53 Domains (us-east-1 only), AWS Budgets (a global host). Signed for
 * us-east-1.
 */
export const AWS_FIXED_REGION = 'us-east-1'
export const AWS_FIXED_HOSTS = [
  `ce.${AWS_FIXED_REGION}.amazonaws.com`,
  `route53domains.${AWS_FIXED_REGION}.amazonaws.com`,
  'budgets.amazonaws.com'
]
const FIXED_SERVICES = new Set<AwsService>(['ce', 'budgets', 'route53domains'])

export function awsHost(service: AwsService, region: string): string {
  if (service === 'pricing') return AWS_PRICING_HOST
  if (service === 'budgets') return 'budgets.amazonaws.com'
  if (FIXED_SERVICES.has(service))
    return `${HOST_PREFIX[service]}.${AWS_FIXED_REGION}.amazonaws.com`
  // Route 53 and IAM are global: one host, signed for us-east-1.
  if (service === 'route53' || service === 'iam') return `${HOST_PREFIX[service]}.amazonaws.com`
  return `${HOST_PREFIX[service]}.${region}.amazonaws.com`
}

export const awsConnection: ConnectionSpec = {
  fields: [
    {
      key: 'account_id',
      label: 'Account id',
      kind: 'string',
      help: 'The 12-digit AWS account number (shown in the connection list).'
    },
    {
      key: 'regions',
      label: 'Allowed regions',
      kind: 'list',
      required: true,
      options: AWS_REGIONS.map((r) => ({ value: r, label: r })),
      help: 'Every call is made in one of these regions; the first is the default.'
    },
    { key: 'access_key_id', label: 'Access key id', kind: 'string', required: true },
    {
      key: 'secret_access_key',
      label: 'Secret access key',
      kind: 'string',
      secret: true,
      required: true
    },
    {
      key: 'session_token',
      label: 'Session token',
      kind: 'string',
      secret: true,
      help: 'Only for temporary base credentials.'
    },
    {
      key: 'role_arn',
      label: 'Role to assume',
      kind: 'string',
      placeholder: 'arn:aws:iam::123456789012:role/nivaro-hub',
      help: 'Recommended: the key only assumes this role; the role carries the permissions.'
    },
    {
      key: 'external_id',
      label: 'External id',
      kind: 'string',
      secret: true,
      help: 'Sent with the role assumption when the role requires one.'
    },
    {
      key: 'sms_countries',
      label: 'Countries the Hub may text',
      kind: 'string',
      default: 'US,CA',
      placeholder: 'US,CA',
      help: 'Two-letter country codes, comma separated. A Hub notification number in any other country is refused (COUNTRY_NOT_ALLOWED): texts to foreign or premium numbers are how a stolen login costs money.'
    }
  ],
  hosts(config) {
    // iam.amazonaws.com: only the SES SMTP user type calls it, and only for users under the
    // /nivaro-hub/ path (the adapter checks path + tag on every call).
    const out = new Set<string>([
      'route53.amazonaws.com',
      'iam.amazonaws.com',
      AWS_PRICING_HOST,
      ...AWS_FIXED_HOSTS
    ])
    for (const r of regionsOf(config))
      for (const s of [
        'ec2',
        'rds',
        'elbv2',
        'sts',
        'acm',
        's3',
        'monitoring',
        'ecr',
        'secretsmanager',
        'ses',
        'sns',
        // The location build reads the latest Amazon Linux image from the public SSM parameters.
        'ssm'
      ] as AwsService[])
        out.add(awsHost(s, r))
    return [...out]
  },
  describe(config) {
    const acct = String(config.account_id ?? '').trim()
    return `AWS${acct ? ` ${acct}` : ''} · ${regionsOf(config).join(', ') || 'no regions'}`
  },
  validate(config, secrets) {
    const problems: string[] = []
    if (!regionsOf(config).length) problems.push('Pick at least one region.')
    if (!/^[A-Z0-9]{16,128}$/.test(String(config.access_key_id ?? '').trim()))
      problems.push('The access key id looks wrong.')
    if (!secrets.secret_access_key) problems.push('The secret access key is required.')
    const role = String(config.role_arn ?? '').trim()
    if (role && !ROLE_RE.test(role)) problems.push('The role must be an IAM role ARN.')
    const acct = String(config.account_id ?? '').trim()
    if (acct && !/^\d{12}$/.test(acct)) problems.push('The account id is 12 digits.')
    return problems
  }
}

/** The region a call uses: the hint, else the context's, else the first allowed one. */
export function resolveRegion(ctx: ProviderContext, hint?: unknown): string {
  const allowed = regionsOf(ctx.config)
  const r = (typeof hint === 'string' && hint) || ctx.region || allowed[0]
  if (!r || !allowed.includes(r))
    throw new ProviderError(
      'REGION_NOT_ALLOWED',
      `Region ${r ?? '(none)'} is not allowed for this connection.`
    )
  return r
}

// ── Transport ──

const FORM = 'application/x-www-form-urlencoded; charset=utf-8'

interface RawRequest {
  service: AwsService
  region: string
  method: string
  path: string
  query?: Record<string, string>
  headers?: Record<string, string>
  body?: string | null
}

export interface AwsAnswer {
  status: number
  text: string
  headers: Headers
}

async function rawSend(
  ctx: ProviderContext,
  creds: AwsCredentials,
  req: RawRequest
): Promise<AwsAnswer> {
  const host = awsHost(req.service, req.region)
  const qs = req.query
    ? Object.entries(req.query)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&')
    : ''
  const url = `https://${host}${req.path}${qs ? `?${qs}` : ''}`
  const signRegion =
    req.service === 'route53' || req.service === 'iam' || FIXED_SERVICES.has(req.service)
      ? 'us-east-1'
      : req.region
  const headers = signAwsRequest(
    {
      method: req.method,
      url,
      headers: req.headers,
      body: req.body,
      service: SIGN_NAME[req.service],
      region: signRegion
    },
    creds,
    ctx.now()
  )
  try {
    const res = await ctx.fetch(url, { method: req.method, headers, body: req.body ?? null })
    return { status: res.status, text: await res.text(), headers: res.headers }
  } catch (err) {
    const e = err as { code?: string; retryable?: boolean; message?: string }
    throw new ProviderError(
      e.code ?? 'NETWORK',
      ctx.scrub(String(e.message ?? 'The call to AWS failed.')),
      { retryable: e.retryable ?? false }
    )
  }
}

const THROTTLE = new Set([
  'Throttling',
  'ThrottlingException',
  'RequestLimitExceeded',
  'RequestThrottled',
  'RequestThrottledException',
  'TooManyRequestsException',
  'ServiceUnavailable',
  'SlowDown',
  'PriorRequestNotComplete',
  'InternalError',
  'Unavailable'
])

/**
 * AWS codes that mean the connection's keys themselves do not work (wrong, expired, badly
 * signed) — not a missing permission (AccessDenied / UnauthorizedOperation keep their code).
 * They become AUTH_FAILED, never retryable: waiting does not fix a bad key.
 */
export const AWS_AUTH_CODES = new Set([
  'AuthFailure',
  'InvalidClientTokenId',
  'SignatureDoesNotMatch',
  'UnrecognizedClientException',
  'ExpiredToken',
  'ExpiredTokenException',
  'InvalidAccessKeyId',
  'IncompleteSignature',
  'MissingAuthenticationToken'
])

/** The ProviderError for a non-2xx answer (code + scrubbed message; retryable on 429 / 5xx). */
export function errorFromAnswer(ctx: ProviderContext, res: AwsAnswer): ProviderError {
  let code = ''
  let message = ''
  try {
    const e = awsXmlError(parseAwsXml(res.text))
    if (e) ({ code, message } = e)
  } catch {
    try {
      const j = JSON.parse(res.text) as { __type?: string; message?: string; Message?: string }
      code = String(j.__type ?? '')
        .split('#')
        .pop() as string
      message = String(j.message ?? j.Message ?? '')
    } catch {
      // neither XML nor JSON: the status text below is all there is
    }
  }
  // REST JSON services (SES v2) name the error in a header and have no `__type` in the body.
  if (!code) code = (res.headers.get('x-amzn-errortype') ?? '').split(':')[0].split('#').pop() ?? ''
  if (!code)
    code =
      res.status === 404 ? 'NotFound' : res.status === 403 ? 'AccessDenied' : `HTTP_${res.status}`
  if (AWS_AUTH_CODES.has(code) || res.status === 401) {
    const said = ctx.scrub(message || `AWS answered ${res.status}.`).slice(0, 360)
    return new ProviderError(
      'AUTH_FAILED',
      `AWS refused the connection’s keys (${code.slice(0, 40)}): ${said}`,
      { retryable: false, status: res.status }
    )
  }
  return new ProviderError(
    code,
    ctx.scrub(message || `AWS answered ${res.status}.`).slice(0, 400),
    {
      retryable: isRetryableStatus(res.status) || THROTTLE.has(code),
      status: res.status
    }
  )
}

function okAnswer(ctx: ProviderContext, res: AwsAnswer): AwsAnswer {
  if (res.status >= 200 && res.status < 300) return res
  throw errorFromAnswer(ctx, res)
}

function parseOk(ctx: ProviderContext, text: string): XmlObject {
  try {
    return parseAwsXml(text)
  } catch (err) {
    if (err instanceof AwsXmlError)
      throw new ProviderError(
        'AWS_BAD_ANSWER',
        ctx.scrub(`AWS sent an unreadable answer: ${err.message}`),
        { retryable: true }
      )
    throw err
  }
}

/** The one root element's value, then its `<Action>Result` child when there is one. */
function unwrap(doc: XmlObject, action: string): XmlObject {
  const root = Object.values(doc)[0]
  const obj = root && typeof root === 'object' && !Array.isArray(root) ? (root as XmlObject) : {}
  const inner = action ? obj[`${action}Result`] : undefined
  return inner && typeof inner === 'object' && !Array.isArray(inner) ? (inner as XmlObject) : obj
}

// ── Credentials ──

const CRED_KEYS = ['ak', 'sk', 'st'] as const

async function credentials(ctx: ProviderContext): Promise<AwsCredentials> {
  const base: AwsCredentials = {
    accessKeyId: String(ctx.config.access_key_id ?? '').trim(),
    secretAccessKey: ctx.secrets.secret_access_key ?? '',
    sessionToken: ctx.secrets.session_token || undefined
  }
  const role = String(ctx.config.role_arn ?? '').trim()
  if (!role) return base
  const tk = (k: string) => `aws-role:${role}:${k}`
  const [ak, sk, st] = CRED_KEYS.map((k) => ctx.tokens.get(tk(k)))
  if (ak && sk && st) return { accessKeyId: ak, secretAccessKey: sk, sessionToken: st }

  const params: Record<string, unknown> = {
    RoleArn: role,
    RoleSessionName: 'nivaro-hub',
    DurationSeconds: 3600,
    ExternalId: ctx.secrets.external_id || undefined
  }
  const res = okAnswer(
    ctx,
    await rawSend(ctx, base, {
      service: 'sts',
      region: regionsOf(ctx.config)[0],
      method: 'POST',
      path: '/',
      headers: { 'content-type': FORM },
      body: encodeQuery('AssumeRole', params, true, QUERY_VERSION.sts)
    })
  )
  const c = xmlChild(unwrap(parseOk(ctx, res.text), 'AssumeRole'), 'Credentials')
  const got = {
    ak: xmlText(xmlChild(c, 'AccessKeyId')),
    sk: xmlText(xmlChild(c, 'SecretAccessKey')),
    st: xmlText(xmlChild(c, 'SessionToken'))
  }
  if (!got.ak || !got.sk || !got.st)
    throw new ProviderError('AWS_BAD_ANSWER', 'AWS did not return role credentials.')
  const expires = new Date(xmlText(xmlChild(c, 'Expiration')))
  const until = Number.isFinite(expires.getTime())
    ? expires
    : new Date(ctx.now().getTime() + 3_600_000)
  for (const k of CRED_KEYS) ctx.tokens.set(tk(k), got[k], until)
  return { accessKeyId: got.ak, secretAccessKey: got.sk, sessionToken: got.st }
}

// ── Query APIs (EC2, RDS, ELBv2, STS) ──

/**
 * AWS Query parameters from a nested value. Lists: EC2 numbers them `Name.1`, `Name.2`; RDS,
 * ELBv2 and STS use `Name.member.1`. Objects nest with dots; `undefined` / `null` are skipped.
 */
export function flattenQuery(
  value: unknown,
  member: boolean,
  prefix = '',
  out: Array<[string, string]> = []
): Array<[string, string]> {
  if (value === undefined || value === null) return out
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++)
      flattenQuery(value[i], member, `${prefix}${member ? '.member' : ''}.${i + 1}`, out)
  } else if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>))
      flattenQuery(v, member, prefix ? `${prefix}.${k}` : k, out)
  } else out.push([prefix, String(value)])
  return out
}

function encodeQuery(
  action: string,
  params: Record<string, unknown>,
  member: boolean,
  version: string
): string {
  const pairs: Array<[string, string]> = [
    ['Action', action],
    ['Version', version]
  ]
  flattenQuery(params, member, '', pairs)
  return pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
}

export interface QueryOptions {
  region?: string
}

/** One Query API action; answers the action's result object. */
export async function awsQuery(
  ctx: ProviderContext,
  service: 'ec2' | 'rds' | 'elbv2' | 'sts' | 'monitoring' | 'iam' | 'sns',
  action: string,
  params: Record<string, unknown> = {},
  opts: QueryOptions = {}
): Promise<XmlObject> {
  const region = resolveRegion(ctx, opts.region)
  const creds = await credentials(ctx)
  const res = okAnswer(
    ctx,
    await rawSend(ctx, creds, {
      service,
      region,
      method: 'POST',
      path: '/',
      headers: { 'content-type': FORM },
      body: encodeQuery(action, params, service !== 'ec2', QUERY_VERSION[service])
    })
  )
  return unwrap(parseOk(ctx, res.text), action)
}

/**
 * hubx failover: one Query API action as a presigned GET URL for `region` (RDS's `PreSignedUrl`
 * for an encrypted cross-region read replica). Nothing is sent; the URL holds a signature, never
 * the secret key, and is never logged or stored.
 */
export async function awsPresignedQuery(
  ctx: ProviderContext,
  service: 'rds',
  action: string,
  params: Record<string, unknown>,
  region: string
): Promise<string> {
  const creds = await credentials(ctx)
  const query = encodeQuery(action, params, true, QUERY_VERSION[service])
  return presignAwsUrl(
    { url: `https://${awsHost(service, region)}/?${query}`, service, region },
    creds,
    ctx.now()
  )
}

// ── JSON 1.1 services (ACM, ECR, Secrets Manager) ──

const JSON_TARGET: Record<'acm' | 'ecr' | 'secretsmanager' | 'ssm', string> = {
  acm: 'CertificateManager',
  ecr: 'AmazonEC2ContainerRegistry_V20150921',
  secretsmanager: 'secretsmanager',
  ssm: 'AmazonSSM'
}

export async function awsJsonFor(
  ctx: ProviderContext,
  service: 'acm' | 'ecr' | 'secretsmanager' | 'ssm',
  target: string,
  body: Record<string, unknown>,
  opts: QueryOptions = {}
): Promise<Record<string, any>> {
  const region = resolveRegion(ctx, opts.region)
  const creds = await credentials(ctx)
  const res = okAnswer(
    ctx,
    await rawSend(ctx, creds, {
      service,
      region,
      method: 'POST',
      path: '/',
      headers: {
        'content-type': 'application/x-amz-json-1.1',
        'x-amz-target': `${JSON_TARGET[service]}.${target}`
      },
      body: JSON.stringify(body)
    })
  )
  try {
    return res.text ? (JSON.parse(res.text) as Record<string, unknown>) : {}
  } catch {
    throw new ProviderError('AWS_BAD_ANSWER', 'AWS sent an unreadable answer.', { retryable: true })
  }
}

export const awsJson = (
  ctx: ProviderContext,
  target: string,
  body: Record<string, unknown>,
  opts: QueryOptions = {}
) => awsJsonFor(ctx, 'acm', target, body, opts)

// ── Price List Query API (JSON 1.1, Task 44a) ──

/** One AWSPriceListService call (GetProducts), signed for `pricing` in us-east-1. */
export async function awsPriceList(
  ctx: ProviderContext,
  target: 'GetProducts',
  body: Record<string, unknown>
): Promise<Record<string, any>> {
  const creds = await credentials(ctx)
  const res = okAnswer(
    ctx,
    await rawSend(ctx, creds, {
      service: 'pricing',
      region: AWS_PRICING_REGION,
      method: 'POST',
      path: '/',
      headers: {
        'content-type': 'application/x-amz-json-1.1',
        'x-amz-target': `AWSPriceListService.${target}`
      },
      body: JSON.stringify(body)
    })
  )
  try {
    return res.text ? (JSON.parse(res.text) as Record<string, unknown>) : {}
  } catch {
    throw new ProviderError('AWS_BAD_ANSWER', 'AWS sent an unreadable answer.', { retryable: true })
  }
}

// ── Fixed-place JSON services: Cost Explorer, Budgets, Route 53 Domains (Task 40) ──

const FIXED_TARGET: Record<'ce' | 'budgets' | 'route53domains', string> = {
  ce: 'AWSInsightsIndexService',
  budgets: 'AWSBudgetServiceGateway',
  route53domains: 'Route53Domains_v20140515'
}

/**
 * One JSON 1.1 call to a service that has a single endpoint (never the connection's regions): Cost
 * Explorer (billed per request by AWS), AWS Budgets, Route 53 Domains. Signed for us-east-1.
 */
export async function awsFixedJson(
  ctx: ProviderContext,
  service: 'ce' | 'budgets' | 'route53domains',
  target: string,
  body: Record<string, unknown>
): Promise<Record<string, any>> {
  const creds = await credentials(ctx)
  const res = okAnswer(
    ctx,
    await rawSend(ctx, creds, {
      service,
      region: AWS_FIXED_REGION,
      method: 'POST',
      path: '/',
      headers: {
        'content-type': 'application/x-amz-json-1.1',
        'x-amz-target': `${FIXED_TARGET[service]}.${target}`
      },
      body: JSON.stringify(body)
    })
  )
  try {
    return res.text ? (JSON.parse(res.text) as Record<string, unknown>) : {}
  } catch {
    throw new ProviderError('AWS_BAD_ANSWER', 'AWS sent an unreadable answer.', { retryable: true })
  }
}

// ── Route 53 and S3 (REST) ──

export interface RestOptions {
  region?: string
  query?: Record<string, string>
  headers?: Record<string, string>
  body?: string | null
  /** Statuses the caller handles itself (answered, not thrown). */
  allow?: number[]
}

export async function awsRest(
  ctx: ProviderContext,
  service: 'route53' | 's3' | 'ses',
  method: string,
  path: string,
  opts: RestOptions = {}
): Promise<AwsAnswer> {
  const region = service === 'route53' ? 'us-east-1' : resolveRegion(ctx, opts.region)
  const creds = await credentials(ctx)
  const res = await rawSend(ctx, creds, {
    service,
    region,
    method,
    path,
    query: opts.query,
    headers: opts.headers,
    body: opts.body ?? null
  })
  if (opts.allow?.includes(res.status)) return res
  return okAnswer(ctx, res)
}

/** One SES v2 REST call (JSON in, JSON out); `allow` statuses answer `{status: n}`. */
export async function awsSesJson(
  ctx: ProviderContext,
  method: string,
  path: string,
  region: string,
  body?: Record<string, unknown>,
  query?: Record<string, string>
): Promise<Record<string, any>> {
  const res = await awsRest(ctx, 'ses', method, path, {
    region,
    query,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : null
  })
  if (!res.text) return {}
  try {
    return JSON.parse(res.text) as Record<string, unknown>
  } catch {
    throw new ProviderError('AWS_BAD_ANSWER', 'AWS sent an unreadable answer.', { retryable: true })
  }
}

/** A REST answer's XML, root unwrapped. */
export function restXml(ctx: ProviderContext, res: AwsAnswer): XmlObject {
  return unwrap(parseOk(ctx, res.text), '')
}

export const md5Base64 = (data: string) => createHash('md5').update(data).digest('base64')

// ── Small helpers every type uses ──

/** True for an AWS "that thing does not exist" error. */
export function isNotFound(err: unknown): boolean {
  if (!(err instanceof ProviderError)) return false
  return (
    /(NotFound|NotFoundException|NoSuchEntity|NoSuchBucket|NoSuchHostedZone|NoSuchTagSet)$/.test(
      err.code
    ) ||
    /^(DBInstanceNotFound|DBSubnetGroupNotFound|DBParameterGroupNotFound|LoadBalancerNotFound|TargetGroupNotFound|ListenerNotFound)/.test(
      err.code
    ) ||
    err.code === 'NotFound' ||
    err.code === 'NoSuchHostedZone'
  )
}

/**
 * One id or name that goes into a URL path: refuses empty, `.`, `..`, `/`, `\\` and control
 * characters (BAD_ID), then percent-encodes it.
 */
export function awsSegment(value: unknown): string {
  const v = typeof value === 'string' ? value : ''
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
  if (!v || v === '.' || v === '..' || /[/\\\u0000-\u001f\u007f]/.test(v))
    throw new ProviderError('BAD_ID', 'That id or name cannot be used in a request.')
  return encodeURIComponent(v)
}

/**
 * The 12-digit account the connection is pinned to: its `account_id` when set, else the caller
 * identity. Anything an id names outside it is refused (AWS_OUT_OF_ACCOUNT).
 */
export async function connectionAccount(ctx: ProviderContext): Promise<string> {
  const pinned = String(ctx.config.account_id ?? '').trim()
  if (/^\d{12}$/.test(pinned)) return pinned
  const r = await awsQuery(ctx, 'sts', 'GetCallerIdentity')
  const acct = xmlText(xmlChild(r, 'Account'))
  if (!/^\d{12}$/.test(acct))
    throw new ProviderError('AWS_BAD_ANSWER', 'AWS did not say which account the keys belong to.')
  return acct
}

/** An ARN id must belong to the connection's account (a bare name is the account's own). */
export async function assertArnInAccount(ctx: ProviderContext, id: string): Promise<void> {
  if (!id.startsWith('arn:')) return
  const m = /^arn:aws:[a-z0-9-]+:[a-z0-9-]*:(\d{12}|):.+$/.exec(id)
  if (!m || m[1] !== (await connectionAccount(ctx)))
    throw new ProviderError(
      'AWS_OUT_OF_ACCOUNT',
      'That resource belongs to a different AWS account than this connection.'
    )
}

/** Runs `fn`; a not-found error answers null. */
export async function orNull<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn()
  } catch (err) {
    if (isNotFound(err)) return null
    throw err
  }
}

/**
 * How long after a create EC2 may still answer "not found" for the new id. EC2 is eventually
 * consistent: a Describe right after RunInstances / CreateVolume can answer
 * InvalidInstanceID.NotFound (or InvalidVolume.NotFound) although the resource exists and bills.
 */
export const CREATE_VISIBLE_MS = 2 * 60_000

/**
 * What a create's wait does when the id it was just given is not listed: inside the window it is
 * "not yet" (null: keep polling); after it, a RETRYABLE failure. Never a plain NOT_FOUND: that
 * failed the change for good before the engine had recorded the id, and a change planned again
 * gets a new resource row, so a new tag and a new client token: a second resource while the
 * first keeps billing. A resume keeps the row, so its token (and its tag lookup) find this one.
 */
export function notListedYet(ctx: ProviderContext, madeAt: number, what: string): null {
  if (ctx.now().getTime() - madeAt < CREATE_VISIBLE_MS) return null
  throw new ProviderError(
    'NOT_FOUND',
    `AWS made ${what} but still does not list it; resume the change to pick it up.`,
    { retryable: true }
  )
}

/** Polls `probe` until it answers a value; null after `tries` (sleeps only when not ready). */
export async function waitFor<T>(
  ctx: ProviderContext,
  probe: () => Promise<T | null>,
  opts: { tries?: number; delayMs?: number } = {}
): Promise<T | null> {
  const tries = opts.tries ?? 20
  const delay = opts.delayMs ?? 3000
  for (let i = 0; i < tries; i++) {
    const v = await probe()
    if (v !== null) return v
    if (i === tries - 1) break
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, delay)
      ctx.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(t)
          reject(new ProviderError('ABORTED', 'The call was cancelled.'))
        },
        { once: true }
      )
    })
  }
  return null
}

/**
 * The tags the Hub puts on everything: the managed marker, this Hub's identity (hub-identity.ts:
 * a row id alone is not unique across Hubs on one account) + the engine's app/env/resource tags.
 */
export function hubTags(tags: Record<string, string>, name?: unknown): Record<string, string> {
  const out: Record<string, string> = withHubIdentity({ ...tags, 'nivaro-hub:managed': 'true' })
  if (typeof name === 'string' && name) out.Name = name
  return out
}

export const keyValueTags = (tags: Record<string, string>) =>
  Object.entries(tags).map(([Key, Value]) => ({ Key, Value }))

/** EC2 `TagSpecification.N` for one resource type. */
export const ec2TagSpec = (resourceType: string, tags: Record<string, string>) => [
  { ResourceType: resourceType, Tag: keyValueTags(tags) }
]
