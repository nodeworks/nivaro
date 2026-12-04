/**
 * The partner API's only error answers: a fixed code, status and text. Never driver text, a stack,
 * or a field name outside the caller's view; a walled record and a missing one answer the same
 * NOT_FOUND.
 */

export type PartnerErrorCode = 'NOT_FOUND' | 'NOT_ALLOWED' | 'INVALID' | 'RATE_LIMITED' | 'BUSY'

export const PARTNER_ERROR_STATUS: Record<PartnerErrorCode, number> = {
  NOT_FOUND: 404,
  NOT_ALLOWED: 403,
  INVALID: 400,
  RATE_LIMITED: 429,
  BUSY: 503
}

export const PARTNER_ERROR_MESSAGE: Record<PartnerErrorCode, string> = {
  NOT_FOUND: 'Not found.',
  NOT_ALLOWED: 'Not allowed.',
  INVALID: 'That request is not valid.',
  RATE_LIMITED: 'Too many requests. Try again shortly.',
  BUSY: 'Busy. Try again shortly.'
}

/** A refusal the partner API answers with its fixed envelope (routes/partner/guard.ts). */
export class PartnerRefusal extends Error {
  readonly code: PartnerErrorCode
  readonly statusCode: number
  constructor(code: PartnerErrorCode) {
    super(PARTNER_ERROR_MESSAGE[code])
    this.name = 'PartnerRefusal'
    this.code = code
    this.statusCode = PARTNER_ERROR_STATUS[code]
  }
}

/** `{ error: { code, message } }` with the fixed text for `code`. */
export function partnerErrorBody(code: PartnerErrorCode): {
  error: { code: PartnerErrorCode; message: string }
} {
  return { error: { code, message: PARTNER_ERROR_MESSAGE[code] } }
}
