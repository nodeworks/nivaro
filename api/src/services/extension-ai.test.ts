import { beforeEach, describe, expect, it, vi } from 'vitest'

const create = vi.fn()
let clientNull = false
let caller: string | null = 'u-1'
const seenMeta: Array<unknown> = []

vi.mock('./ai-client.js', () => ({
  getAiModelSettings: async () => ({
    model: 'm-default',
    chatModel: 'm-chat',
    extractModel: 'm-extract',
    generateModel: 'm-generate',
    summarizeModel: 'm-summarize'
  }),
  getAiClient: async () => {
    const { currentAiCallMeta } = await import('./ai-call-meta.js')
    seenMeta.push(currentAiCallMeta())
    return clientNull ? null : { messages: { create } }
  }
}))
vi.mock('./ai-user-limits.js', () => ({ currentAiUser: () => caller }))

import { withAiCallMeta } from './ai-call-meta.js'
import { featureFromRoute, logFeature } from './ai-log.js'
import {
  cleanCompleteInput,
  EXT_AI_MAX_TOKENS,
  extensionAiComplete,
  extensionFeature
} from './extension-ai.js'

describe('ctx.ai.complete', () => {
  beforeEach(() => {
    create.mockReset()
    clientNull = false
    caller = 'u-1'
    seenMeta.length = 0
  })

  it('cleans the input: prompt required, tokens capped, unknown model / bad feature dropped', () => {
    expect(() => cleanCompleteInput({ system: 's', prompt: '  ' })).toThrow(/prompt/)
    const c = cleanCompleteInput({
      system: 's',
      prompt: 'p',
      max_tokens: 99999,
      model: 'nope' as never,
      feature: 'Bad Name!'
    })
    expect(c).toMatchObject({ max_tokens: EXT_AI_MAX_TOKENS, model: 'summarize', feature: null })
    expect(
      cleanCompleteInput({ system: '', prompt: 'p', feature: 'bid-reply-summary' }).feature
    ).toBe('bid-reply-summary')
  })

  it('names every call after its extension, so it can never pass as a core feature', () => {
    expect(extensionFeature('efp-ops', 'chat')).toBe('efp-ops:chat')
    expect(extensionFeature('Weird Ext!', null)).toBe('weird-ext-:complete')
    expect(extensionFeature('x'.repeat(80), 'y'.repeat(40)).length).toBeLessThanOrEqual(60)
  })

  it('calls the configured model with no tools and names the feature for the log', async () => {
    create.mockResolvedValue({
      model: 'm-summarize',
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 4 },
      content: [{ type: 'text', text: ' hello ' }]
    })
    const out = await extensionAiComplete({ system: 'sys', prompt: 'hi', feature: 'x' }, 'efp-ops')
    expect(out).toEqual({
      text: 'hello',
      model: 'm-summarize',
      stop_reason: 'end_turn',
      input_tokens: 10,
      output_tokens: 4
    })
    const params = create.mock.calls[0][0]
    expect(params.model).toBe('m-summarize')
    expect(params.tools).toBeUndefined()
    expect(params.system).toBe('sys')
    expect(seenMeta[0]).toEqual({ feature: 'efp-ops:x' })
  })

  it('refuses with no signed-in caller (cron, flow, detached work) — nothing runs', async () => {
    caller = null
    await expect(extensionAiComplete({ system: '', prompt: 'p' }, 'efp-ops')).rejects.toMatchObject(
      { statusCode: 403, code: 'AI_NO_CALLER' }
    )
    expect(create).not.toHaveBeenCalled()
    expect(seenMeta).toHaveLength(0)
  })

  it('answers null when AI is not configured', async () => {
    clientNull = true
    expect(await extensionAiComplete({ system: '', prompt: 'p', model: 'chat' }, 'e')).toBeNull()
    expect(create).not.toHaveBeenCalled()
  })

  it('the call log and budgets read the extension feature over the route', () => {
    expect(logFeature('/api/efp/bids/1/reply-summary')).toBe(
      featureFromRoute('/api/efp/bids/1/reply-summary')
    )
    expect(withAiCallMeta({ feature: 'efp-ops:x' }, () => logFeature('/api/efp/bids/1'))).toBe(
      'efp-ops:x'
    )
  })
})
