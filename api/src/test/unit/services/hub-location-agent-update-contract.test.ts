import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  agentUpdateBody,
  TARGET_AGENT_IMAGE,
  TARGET_TRAEFIK_IMAGE
} from '../../../services/hub/location/agent-update.js'
import {
  LOCATION_AGENT_IMAGE,
  LOCATION_SELF_IMAGES,
  LOCATION_TRAEFIK_IMAGE
} from '../../../services/hub/location/images.js'

// Add an AWS deploy location: the agent update's contract. The Hub's unit tests mock the agent and
// the agent's tests never see the Hub's pins, so this feeds the body the Hub really sends, built
// from this release's LOCATION_AGENT_IMAGE / LOCATION_TRAEFIK_IMAGE, through the agent's OWN
// validateSelfUpdate under the self-update settings the location's user data gives it. The agent
// files are loaded by a computed path so the API's tsc (rootDir src) never compiles the agent
// package; a missing file fails the test.

type AgentConfig = Record<string, unknown>
type ConfigModule = {
  loadAgentConfig: (env: Record<string, string>, readFile: (p: string) => string) => AgentConfig
}
type SelfUpdateModule = {
  validateSelfUpdate: (cfg: AgentConfig, body: unknown) => Record<string, string>
}
type ImageRefModule = {
  imageRepo: (ref: unknown) => string | null
  parsePinned: (ref: unknown) => { repo: string; tag: string | null; canonical: string } | null
}

const AGENT_SRC = resolve(import.meta.dirname, '../../../../../packages/hub-agent/src')
const load = async <T>(file: string) =>
  (await import(/* @vite-ignore */ pathToFileURL(resolve(AGENT_SRC, file)).href)) as T
const { loadAgentConfig } = await load<ConfigModule>('config.ts')
const { validateSelfUpdate } = await load<SelfUpdateModule>('self-update.ts')
const { imageRepo, parsePinned } = await load<ImageRefModule>('image-ref.ts')

// The self-update part of the agent's environment in user-data.ts.
const cfg = loadAgentConfig(
  {
    HUB_AGENT_TOKEN_FILE: '/state/token',
    HUB_AGENT_EDGE_NETWORK: 'edge',
    HUB_AGENT_HOST_SUFFIXES: '.apps.example.com',
    HUB_AGENT_SELF_UPDATE: '1',
    HUB_AGENT_SELF_IMAGES: LOCATION_SELF_IMAGES.join(','),
    HUB_AGENT_SELF_SERVICE: 'nivaro-hub-agent_agent',
    HUB_AGENT_TRAEFIK_SERVICE: 'nivaro-hub-agent_traefik'
  },
  () => 'Agent-Token-0123456789-abcdefghij-XYZ'
)

describe("the Hub's agent update passes the agent's own checks", () => {
  it('the body built from this release pins is accepted as sent', () => {
    const body = agentUpdateBody({ agent: '0.0.1', traefik: null })
    expect(body).toEqual({ agent_image: TARGET_AGENT_IMAGE, traefik_image: TARGET_TRAEFIK_IMAGE })
    expect(validateSelfUpdate(cfg, body)).toEqual({
      agent: TARGET_AGENT_IMAGE,
      traefik: TARGET_TRAEFIK_IMAGE
    })
  })

  it('the tagged pins themselves would be refused (why the Hub sends the canonical form)', () => {
    expect(() => validateSelfUpdate(cfg, { agent_image: LOCATION_AGENT_IMAGE })).toThrow(
      expect.objectContaining({ code: 'IMAGE_NOT_PINNED' })
    )
    expect(() => validateSelfUpdate(cfg, { traefik_image: LOCATION_TRAEFIK_IMAGE })).toThrow(
      expect.objectContaining({ code: 'IMAGE_NOT_PINNED' })
    )
  })

  it("a box booted with the tagged pins accepts the target as its own service's repo", () => {
    // The agent holds a new image to the repo its service runs now (self-update.ts found()).
    expect(imageRepo(LOCATION_AGENT_IMAGE)).toBe(parsePinned(TARGET_AGENT_IMAGE)?.repo)
    expect(imageRepo(LOCATION_TRAEFIK_IMAGE)).toBe(parsePinned(TARGET_TRAEFIK_IMAGE)?.repo)
    // And the agent reads the same canonical form the Hub computes.
    expect(parsePinned(LOCATION_AGENT_IMAGE)?.canonical).toBe(TARGET_AGENT_IMAGE)
    expect(parsePinned(LOCATION_TRAEFIK_IMAGE)?.canonical).toBe(TARGET_TRAEFIK_IMAGE)
  })
})
