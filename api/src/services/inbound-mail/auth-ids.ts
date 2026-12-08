import { trustedAuthservIds } from '@nivaro/extension-kit'

/**
 * The authserv-ids whose topmost Authentication-Results inbound mail trusts (kit mail-auth.ts:
 * INBOUND_MAIL_AUTHSERV_IDS, default mx.microsoft.com). Read by name here so the Hub's known-env
 * list (scripts/hub-known-env.mts) carries the variable to app stacks.
 */
export const inboundAuthservIds = (): string[] =>
  trustedAuthservIds({ INBOUND_MAIL_AUTHSERV_IDS: process.env.INBOUND_MAIL_AUTHSERV_IDS })
