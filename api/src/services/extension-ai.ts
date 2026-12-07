import { withAiCallMeta } from './ai-call-meta.js'
import { getAiClient, getAiModelSettings } from './ai-client.js'
import { currentAiUser } from './ai-user-limits.js'

/**
 * `ctx.ai.complete` — one model call an extension makes for the person behind the current
 * request. It goes through getAiClient (provider, gateway, budgets, fallback model, per-person
 * limits, allowance) and the AI call log like every core AI feature; the log row and the budget
 * subject carry `<extension id>:<feature>` (an extension can never log as a core feature). The
 * model gets no tools. Null = AI is not configured.
 *
 * A PERSON is required: called with no signed-in request user (a cron, a flow, a hook
 * continuation, a detached promise) it refuses with 403 AI_NO_CALLER, so no call ever runs
 * uncharged to anyone. A system use would need an explicit opt-in, which does not exist (yet).
 */
// The shapes of @nivaro/extension-kit's ExtensionAiCompleteInput / ExtensionAiCompletion, kept
// here too so the API builds against a kit dist built before them.
export interface ExtensionAiCompleteInput {
  system: string
  prompt: string
  max_tokens?: number
  model?: 'summarize' | 'generate' | 'chat' | 'extract'
  feature?: string
}

export interface ExtensionAiCompletion {
  text: string
  model: string
  stop_reason: string | null
  input_tokens: number | null
  output_tokens: number | null
}

export const EXT_AI_MAX_TOKENS = 8000
const FEATURE = /^[a-z0-9][a-z0-9-]{0,39}$/
const MODELS = ['summarize', 'generate', 'chat', 'extract'] as const

export class ExtensionAiInputError extends Error {
  statusCode = 400
  code = 'AI_BAD_INPUT'
}

export class ExtensionAiNoCallerError extends Error {
  statusCode = 403
  code = 'AI_NO_CALLER'
  constructor() {
    super(
      'ctx.ai.complete runs only for a signed-in person (inside their request); there is none here.'
    )
  }
}

/** The log/budget name of an extension's calls: `<extension id>:<feature>` (≤ 60, the column). */
export function extensionFeature(extId: string, feature: string | null): string {
  const id = String(extId || 'extension')
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '-')
    .slice(0, 19)
  return `${id}:${feature ?? 'complete'}`.slice(0, 60)
}

export function cleanCompleteInput(i: ExtensionAiCompleteInput): {
  system: string
  prompt: string
  max_tokens: number
  model: (typeof MODELS)[number]
  feature: string | null
} {
  const system = typeof i?.system === 'string' ? i.system : ''
  const prompt = typeof i?.prompt === 'string' ? i.prompt : ''
  if (!prompt.trim()) throw new ExtensionAiInputError('ctx.ai.complete needs a prompt')
  const raw = Number(i.max_tokens ?? 1024)
  const max_tokens = Number.isFinite(raw)
    ? Math.min(EXT_AI_MAX_TOKENS, Math.max(16, Math.floor(raw)))
    : 1024
  const model = (MODELS as readonly string[]).includes(String(i.model ?? 'summarize'))
    ? ((i.model ?? 'summarize') as (typeof MODELS)[number])
    : 'summarize'
  const feature = typeof i.feature === 'string' && FEATURE.test(i.feature) ? i.feature : null
  return { system, prompt, max_tokens, model, feature }
}

export async function extensionAiComplete(
  input: ExtensionAiCompleteInput,
  extId: string
): Promise<ExtensionAiCompletion | null> {
  const c = cleanCompleteInput(input)
  if (!currentAiUser()) throw new ExtensionAiNoCallerError()
  return withAiCallMeta({ feature: extensionFeature(extId, c.feature) }, async () => {
    const s = await getAiModelSettings()
    const model =
      c.model === 'chat'
        ? s.chatModel
        : c.model === 'extract'
          ? s.extractModel
          : c.model === 'generate'
            ? s.generateModel
            : s.summarizeModel
    const client = await getAiClient({ model })
    if (!client) return null
    const msg = await client.messages.create({
      model,
      max_tokens: c.max_tokens,
      ...(c.system ? { system: c.system } : {}),
      messages: [{ role: 'user', content: c.prompt }]
    })
    const text = (msg.content ?? [])
      .filter((p) => p.type === 'text')
      .map((p) => ('text' in p ? p.text : ''))
      .join('')
      .trim()
    return {
      text,
      model: String(msg.model ?? model),
      stop_reason: msg.stop_reason ?? null,
      input_tokens: msg.usage?.input_tokens ?? null,
      output_tokens: msg.usage?.output_tokens ?? null
    }
  })
}
