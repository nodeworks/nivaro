import { describe, expect, it } from 'vitest'
import {
  CHAT_KEY_SCOPE,
  keyChatAccess,
  MCP_INNER_HEADER,
  markMcpInnerRequest,
  mcpAppLabel,
  mcpChatAccess,
  mcpInnerHeaderValue,
  normalizedPath,
  oauthAudienceRefusal,
  oauthScopeRefusal
} from '../../../services/mcp-config.js'

type Req = Parameters<typeof oauthAudienceRefusal>[0]
const req = (method: string, url: string, inner = false) =>
  ({ method, url, mcpInner: inner }) as unknown as Req

describe('OAuth token audience', () => {
  it('works on /api/mcp and on its in-process tool calls only', () => {
    expect(oauthAudienceRefusal(req('POST', '/api/mcp'))).toBeNull()
    expect(oauthAudienceRefusal(req('GET', '/api/items/workflows', true))).toBeNull()
    expect(oauthAudienceRefusal(req('PATCH', '/api/items/workflows/5', true))).toBeNull()
    expect(oauthAudienceRefusal(req('GET', '/api/items/workflows'))).toMatch(/MCP endpoint/)
  })

  it('never writes to sign-in, credential, connection or system-table routes', () => {
    for (const [m, u] of [
      ['POST', '/api/api-keys'],
      ['POST', '/api/auth/masquerade'],
      ['POST', '/api/users/U1/token'],
      // Signed-in phones: a connected app never signs a person's phones out.
      ['DELETE', '/api/users/U1/devices/x'],
      ['DELETE', '/api/auth/devices/x'],
      ['DELETE', '/api/oauth/connections/x'],
      // #2466 / #2498 — an agent never revokes, re-limits or undoes through its own token.
      ['DELETE', '/api/mcp-connections/mine/k1'],
      ['POST', '/api/mcp-connections/mine/activity/7/undo'],
      ['PATCH', '/api/items/nivaro_users/U1'],
      ['POST', '/api/graphql'],
      // Special permissions: a connected app never grants or makes one.
      ['PUT', '/api/special-permissions/efp.x/users/U1'],
      ['PUT', '/api/special-permissions/efp.x/roles/R1'],
      ['POST', '/api/special-permissions'],
      ['DELETE', '/api/Special-Permissions/custom.x']
    ])
      expect(oauthAudienceRefusal(req(m, u, true))).toMatch(/cannot use/)
    expect(oauthAudienceRefusal(req('GET', '/api/auth/me', true))).toBeNull()
    expect(oauthAudienceRefusal(req('GET', '/api/special-permissions', true))).toBeNull()
  })

  it('judges encoded, mixed-case and doubled-slash spellings like the plain one', () => {
    for (const [m, u] of [
      ['PATCH', '/api/items/%6Eivaro_users/U1'],
      ['PATCH', '/api/items/%256Eivaro_users/U1'],
      ['PATCH', '/api/items/NIVARO_users/U1'],
      ['POST', '/api/Items/Directus_users'],
      ['POST', '//api//api-keys'],
      ['POST', '/api/API-KEYS'],
      ['POST', '/api/users/U1/%74oken'],
      ['DELETE', '/api/OAuth/connections/x']
    ])
      expect(oauthAudienceRefusal(req(m, u, true)), u).toMatch(/cannot use/)
    expect(normalizedPath('/api/%4Dcp?x=%2F')).toBe('/api/mcp')
    expect(oauthAudienceRefusal(req('POST', '/api/%6Dcp'))).toBeNull()
  })

  it('turns the inner marker into a flag and removes it from the headers', async () => {
    const good = { headers: { [MCP_INNER_HEADER]: mcpInnerHeaderValue() } } as unknown as Req & {
      headers: Record<string, string>
    }
    await markMcpInnerRequest(good)
    expect(good.mcpInner).toBe(true)
    expect(good.headers[MCP_INNER_HEADER]).toBeUndefined()

    const forged = { headers: { [MCP_INNER_HEADER]: 'guess' } } as unknown as Req & {
      headers: Record<string, string>
    }
    await markMcpInnerRequest(forged)
    expect(forged.mcpInner).toBeUndefined()
    expect(forged.headers[MCP_INNER_HEADER]).toBeUndefined()
  })
})

describe('chat consent (#2492)', () => {
  const r = (o: Record<string, unknown>) => o as unknown as Req

  it('a key gets chat only from an explicit $chat scope, never from *', () => {
    expect(keyChatAccess([{ collection: '*', actions: ['*'] }])).toBe('none')
    expect(keyChatAccess([{ collection: CHAT_KEY_SCOPE, actions: ['read'] }])).toBe('read')
    expect(keyChatAccess([{ collection: CHAT_KEY_SCOPE, actions: ['read', 'create'] }])).toBe(
      'post'
    )
    expect(keyChatAccess(undefined)).toBe('none')
  })

  it('an OAuth connection needs the chat scope; static tokens and sessions get none', () => {
    expect(mcpChatAccess(r({ authMethod: 'oauth', oauthScopes: ['nivaro', 'chat'] }))).toBe('post')
    expect(mcpChatAccess(r({ authMethod: 'oauth', oauthScopes: ['nivaro'] }))).toBe('none')
    expect(
      mcpChatAccess(
        r({ authMethod: 'api_key', apiKeyScopes: [{ collection: '$chat', actions: ['read'] }] })
      )
    ).toBe('read')
    expect(mcpChatAccess(r({ authMethod: 'token' }))).toBe('none')
    expect(mcpChatAccess(r({ authMethod: 'session' }))).toBe('none')
  })

  it('refuses every chat route to a connection without the chat scope', () => {
    for (const u of ['/api/chat/rooms', '/api/chat/messages?room=global', '/api/Chat/messages'])
      expect(oauthScopeRefusal(r({ url: u }), ['nivaro']), u).toMatch(/not allowed to use chat/)
    expect(oauthScopeRefusal(r({ url: '/api/chat/rooms' }), ['nivaro', 'chat'])).toBeNull()
    expect(oauthScopeRefusal(r({ url: '/api/chatter' }), ['nivaro'])).toBeNull()
    expect(oauthScopeRefusal(r({ url: '/api/items/workflows' }), ['nivaro'])).toBeNull()
  })

  it('labels every OAuth / API-key post from server-known facts, never from headers', () => {
    const h = (app?: string) => (app ? { 'x-nivaro-app': app } : {})
    expect(
      mcpAppLabel(
        r({ headers: h(), authMethod: 'oauth', oauthClientId: 'nvc_1', oauthClientName: 'ChatGPT' })
      )
    ).toEqual({ name: 'ChatGPT', ref: 'oauth client nvc_1' })
    // A key holder cannot drop the label by leaving the MCP header off — or spoofing another.
    for (const app of [undefined, 'mcp', 'admin'])
      expect(
        mcpAppLabel(r({ headers: h(app), authMethod: 'api_key', apiKeyId: 12, apiKeyName: 'ERP' }))
      ).toEqual({ name: 'ERP', ref: 'api key 12' })
    // A self-registered name is cleaned and capped; it stays app text.
    const long = mcpAppLabel(
      r({
        headers: h(),
        authMethod: 'oauth',
        oauthClientId: 'nvc_2',
        oauthClientName: `Rob\u0000 Lee${' x'.repeat(80)}`
      })
    )
    expect(long?.name.startsWith('Rob Lee')).toBe(true)
    expect(long?.name.length).toBe(60)
    expect(
      mcpAppLabel(r({ headers: h(), authMethod: 'oauth', oauthClientId: 'nvc_3' }))?.name
    ).toBe('Connected app')
    // The person themselves: never labelled, header or not.
    expect(mcpAppLabel(r({ headers: h('mcp'), authMethod: 'session' }))).toBeNull()
    expect(mcpAppLabel(r({ headers: h('mcp'), authMethod: 'token' }))).toBeNull()
    // An OAuth flag without a client id is not trusted.
    expect(mcpAppLabel(r({ headers: h(), authMethod: 'oauth' }))).toBeNull()
  })
})
