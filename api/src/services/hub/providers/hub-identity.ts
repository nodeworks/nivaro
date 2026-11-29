// Hub provider identity (2026-11-29): which Hub made a part at a provider.
//
// The `nivaro-hub:resource=<row id>` tag names a row, and row ids are only unique inside ONE Hub's
// database. Two Hubs on one AWS account (a local Hub and staging, federation peers) both have a
// row #5, so a lookup by that tag alone could find — and delete, or re-use — the other Hub's #5.
// Every AWS part the Hub makes therefore also carries `nivaro-hub:hub=<this Hub's identity>`
// (aws/client.ts hubTags), and anything that would act on a part found by tag requires it.
//
// The identity: the Hub stores no install id of its own, so it is derived from ENCRYPTION_KEY,
// HMAC-SHA256 keyed by the key bytes over a fixed label, first 24 hex characters (the key never
// leaves the process and cannot be recovered from the tag). Why the key and not the OIDC issuer:
// the issuer follows HUB_URL / ADMIN_URL, which an operator may move; the key cannot change
// without the Hub losing every sealed provider credential, so a Hub that can still open its AWS
// connection always has the same identity. No valid key = no identity (null): nothing found by tag
// can then be proven this Hub's, and callers fail closed.

import { createHmac } from 'node:crypto'

/** The tag naming the Hub that made a part. */
export const HUB_IDENTITY_TAG = 'nivaro-hub:hub'

/** This Hub's identity for provider tags, or null when ENCRYPTION_KEY is missing or invalid. */
export function hubIdentity(): string | null {
  const hex = process.env.ENCRYPTION_KEY
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) return null
  return createHmac('sha256', Buffer.from(hex, 'hex'))
    .update('nivaro-hub:provider-identity')
    .digest('hex')
    .slice(0, 24)
}

/** The tag set with this Hub's identity added (unchanged when the Hub has none). */
export function withHubIdentity(tags: Record<string, string>): Record<string, string> {
  const id = hubIdentity()
  return id ? { ...tags, [HUB_IDENTITY_TAG]: id } : tags
}

/** True only when the tags name THIS Hub. */
export function madeByThisHub(tags: Record<string, string> | null | undefined): boolean {
  const id = hubIdentity()
  return !!id && tags?.[HUB_IDENTITY_TAG] === id
}
