import { beforeEach, describe, expect, it, vi } from 'vitest'

const create = vi.fn()
let clientNull = false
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

import { cleanCompleteInput, EXT_AI_MAX_TOKENS, extensionAiComplete } from './extension-ai.js'

describe('ctx.ai.complete', () => {
  beforeEach(() => {
    create.mockReset()
    clientNull = false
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
      cleanCompleteInput({ system: '', prompt: 'p', feature: 'efp-bid-reply-summary' }).feature
    ).toBe('efp-bid-reply-summary')
  })

  it('calls the configured model with no tools and names the feature for the log', async () => {
    create.mockResolvedValue({
      model: 'm-summarize',
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 4 },
      content: [{ type: 'text', text: ' hello ' }]
    })
    const out = await extensionAiComplete({ system: 'sys', prompt: 'hi', feature: 'efp-x' })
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
    expect(seenMeta[0]).toEqual({ feature: 'efp-x' })
  })

  it('answers null when AI is not configured', async () => {
    clientNull = true
    expect(await extensionAiComplete({ system: '', prompt: 'p', model: 'chat' })).toBeNull()
    expect(create).not.toHaveBeenCalled()
  })
})
