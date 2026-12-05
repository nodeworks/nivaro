import { STATUS_HINTS } from '@nivaro/shared'
import { describe, expect, it } from 'vitest'
import { describePartnerError, previewCell, withJsonErrorBody } from './api'
import { groupWarnings } from './CollectionsTab'

const axiosError = (status: number, data: unknown) =>
  Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    response: { status, data, headers: {} }
  })

describe('partner admin errors', () => {
  it('a staff invite without mail says to set up mail, not "busy or restarting"', () => {
    const d = describePartnerError(
      axiosError(503, {
        error: 'Outgoing mail is not set up, so the invite cannot be sent.',
        code: 'PARTNER_MAIL_NOT_CONFIGURED'
      }),
      'Could not send the invite'
    )
    expect(d.title).toBe('Outgoing mail is not set up, so the invite cannot be sent.')
    expect(d.hint).toMatch(/set up outgoing mail/i)
    expect(d.action).toBeUndefined()
  })

  it('the unprefixed mail code still reads the same', () => {
    const d = describePartnerError(
      axiosError(503, { error: 'No mail.', code: 'MAIL_NOT_CONFIGURED' }),
      'Could not send the invite'
    )
    expect(d.hint).toMatch(/set up outgoing mail/i)
  })

  it('a busy workspace says to wait, not "restarting"', () => {
    const d = describePartnerError(
      axiosError(503, { error: 'The workspace is busy.', code: 'PARTNER_BUSY' }),
      'Could not re-enable'
    )
    expect(d.hint).toMatch(/try again/i)
    expect(d.hint).not.toMatch(/restart/i)
  })

  it('a preview the partner role cannot read names the fix', () => {
    const d = describePartnerError(
      axiosError(422, {
        error: 'The partner role cannot read quotes.',
        code: 'PARTNER_ROLE_CANNOT_READ'
      }),
      'Couldn’t load the preview'
    )
    expect(d.title).toBe('The partner role cannot read quotes.')
    expect(d.hint).toMatch(/read access/i)
  })

  it('a server hint that is only the generic 422 one does not hide the specific fix', () => {
    const d = describePartnerError(
      axiosError(422, {
        error: 'The partner role cannot read quotes.',
        code: 'PARTNER_ROLE_CANNOT_READ',
        hint: STATUS_HINTS[422]
      }),
      'Couldn’t load the preview'
    )
    expect(d.hint).toMatch(/read access/i)
    expect(d.hint).not.toMatch(/highlighted/i)
  })

  it('a coded 409 drops the generic "someone else changed it" reload', () => {
    const d = describePartnerError(
      axiosError(409, {
        error: 'That hostname is already a partner host.',
        code: 'PARTNER_HOST_EXISTS'
      }),
      'Could not add the host'
    )
    expect(d.title).toBe('That hostname is already a partner host.')
    expect(d.hint).not.toMatch(/changed while you were working/i)
    expect(d.action).toBeUndefined()
  })

  it('reads a blob error body back so the code survives a CSV export', async () => {
    const err = axiosError(
      400,
      new Blob([JSON.stringify({ error: 'Organisation is required.', code: 'PARTNER_INVALID' })])
    )
    const d = describePartnerError(await withJsonErrorBody(err), 'Could not export the activity')
    expect(d.title).toBe('Organisation is required.')
    expect(d.code).toBe('PARTNER_INVALID')
  })
})

describe('groupWarnings', () => {
  it('folds the per-field policy warnings into one line per verb', () => {
    expect(
      groupWarnings([
        `The partner role's policy cannot read "id".`,
        `The partner role's policy cannot read "title".`,
        `The partner role's policy cannot update "title".`,
        'This workspace has no partner role: partners read nothing until one is set.'
      ])
    ).toEqual([
      `The partner role's policy cannot read: id, title.`,
      `The partner role's policy cannot update: title.`,
      'This workspace has no partner role: partners read nothing until one is set.'
    ])
  })
})

describe('previewCell', () => {
  it('keeps a date-only value on its calendar day and leaves text alone', () => {
    expect(previewCell('2026-12-20T00:00:00.000Z')).toBe('Dec 20, 2026')
    expect(previewCell('2026-12-20')).toBe('Dec 20, 2026')
    expect(previewCell('open')).toBe('open')
    expect(previewCell(null)).toBe('')
    expect(previewCell(4200)).toBe('4200')
  })
})
