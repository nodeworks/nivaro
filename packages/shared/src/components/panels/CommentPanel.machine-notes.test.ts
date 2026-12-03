import { describe, expect, it } from 'vitest'
import { readableRelatedNotes } from './CommentPanel'

// Bids walk I1: a log row's JSON comment ({"recipients":1,…}, {"file":…,"kind":"open"}) showed
// raw in the Notes thread and as its collapsed preview. The thread never shows JSON raw.
const n = (source: string, text: string, label = 'Change reason') => ({
  id: `${source}:${text.length}`,
  source,
  label,
  text,
  context: null,
  user_name: 'Robert Lee',
  created_at: '2026-12-02T16:00:00Z'
})

describe('readableRelatedNotes', () => {
  it('drops a change reason whose text is a JSON object or array', () => {
    const out = readableRelatedNotes([
      n('change_reason', '{"recipients":1,"status":"sent"}'),
      n('change_reason', 'Vendor quote went up'),
      n('change_reason', '{braces} in words')
    ] as never)
    expect(out.map((x) => x.text)).toEqual(['Vendor quote went up', '{braces} in words'])
  })
  it('never touches what people type: line comments, notes, transition comments (review M1)', () => {
    const typed = [n('note', '[1,2]', 'Line comment'), n('transition', '{"a":1}', 'State change')]
    expect(readableRelatedNotes(typed as never)).toEqual(typed)
  })
  it('keeps a machine entry by its label, without the raw JSON', () => {
    const out = readableRelatedNotes([n('external', '{"a":1}', 'Shipment')] as never)
    expect(out).toHaveLength(1)
    expect(out[0].label).toBe('Shipment')
    expect(out[0].text).toBe('')
  })
})
