import type { AppChannel } from '../data/app-calls.js'
import type { CopyDeps } from '../data/copy-switch.js'
import type { HubDbConnection } from '../db/connection.js'
import type { AgentHealth, StackSpec } from '../docker/agent-types.js'
import type { DockerDriverRow } from '../drivers.js'
import type { HubResourceRow } from '../providers/store.js'
import type { PlanDeps } from './plan.js'

/**
 * hubx failover: what the runs reach outside the Hub's own rows, all replaceable in tests — the
 * Hub agents (Docker), the app's hub link, the change engine (through CopyDeps.carried), the Apply
 * now, the replica lag reader and the smoke suite. Nothing here holds a secret.
 */

export interface FailoverAgentOps {
  agentHealth(driver: DockerDriverRow, opts?: { timeoutMs?: number }): Promise<AgentHealth>
  agentStack(
    driver: DockerDriverRow,
    name: string,
    expect?: string
  ): Promise<{ state?: string; image?: string } | null>
  agentApply(
    driver: DockerDriverRow,
    name: string,
    spec: StackSpec,
    opts?: { pullAuth?: string | null }
  ): Promise<{ spec_hash?: string } | null>
  agentRemove(
    driver: DockerDriverRow,
    name: string,
    opts: { removeVolumes: boolean; owner: { app: string; environment: string } }
  ): Promise<unknown>
}

/** The environment's stack rendered for one placement (secrets inside: send, never store). */
export type PrepareStack = (
  envId: number,
  want: {
    name: string
    driverId: number
    version: string
    image: string
    extensions: Record<string, string>
  },
  opts: { placementId: number }
) => Promise<{ driver: DockerDriverRow; spec: StackSpec; pullAuth: string | null }>

export interface FailoverDeps extends CopyDeps, PlanDeps {
  channel?: (envId: number) => Promise<AppChannel>
  agent?: Partial<FailoverAgentOps>
  prepare?: PrepareStack
  /** What the environment's stack runs now (version, image, extension pins). */
  deployed?: (
    envId: number,
    stack: string
  ) => Promise<{ version: string; image: string; extensions: Record<string, string> } | null>
  /** The replica's lag in seconds now (null = no figure). */
  lag?: (row: HubResourceRow) => Promise<number | null>
  /** Runs the environment's smoke suite; `none` = it has none (the run checks the app answers). */
  smoke?: (envId: number, runId: number) => Promise<'passed' | 'failed' | 'unverified' | 'none'>
  now?: () => number
  /** Opens a database record's connection (default db/databases.ts openDatabaseConnection). */
  openRecord?: (recordId: number) => Promise<HubDbConnection>
}

export async function agentOps(deps: FailoverDeps): Promise<FailoverAgentOps> {
  const real = await import('../docker/agent-client.js')
  return {
    agentHealth: (d, o) => real.agentHealth(d, o),
    agentStack: (d, n, e) =>
      real.agentStack(d, n, e) as Promise<{ state?: string; image?: string } | null>,
    agentApply: (d, n, s, o) =>
      real.agentApply(d, n, s, o?.pullAuth ? { pullAuth: o.pullAuth } : {}),
    agentRemove: (d, n, o) => real.agentRemove(d, n, o),
    ...deps.agent
  }
}

export async function prepareOf(deps: FailoverDeps): Promise<PrepareStack> {
  if (deps.prepare) return deps.prepare
  const { prepareStackSpec } = await import('../docker/run-step.js')
  return async (envId, want, opts) => {
    const p = await prepareStackSpec(envId, want, { placementId: opts.placementId })
    return { driver: p.driver, spec: p.spec, pullAuth: p.pullAuth ?? null }
  }
}

export async function deployedOf(deps: FailoverDeps) {
  if (deps.deployed) return deps.deployed
  const { deployedStack } = await import('../docker/stack-guards.js')
  return async (envId: number, stack: string) => {
    const d = await deployedStack(envId, stack)
    return d.state === 'ok'
      ? { version: d.version, image: d.image, extensions: d.extensions }
      : null
  }
}

export async function channelOf(deps: FailoverDeps) {
  if (deps.channel) return deps.channel
  return (await import('../data/app-calls.js')).appChannelFor
}

export const sleepOf = (deps: FailoverDeps) =>
  deps.sleep ??
  ((ms: number) =>
    new Promise<void>((r) => {
      const t = setTimeout(r, ms)
      t.unref?.()
    }))

export const nowOf = (deps: FailoverDeps) => deps.now ?? Date.now
