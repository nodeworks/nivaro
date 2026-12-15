import { describe, expect, it } from 'vitest'
import { resolveRowDrill } from './PageRenderer'

const drill = {
  collection: 'workflows',
  id_field: 'workflow',
  by_kind: {
    field: 'kind',
    map: { fa: { collection: 'funding_authorizations', id_field: 'workflow_id' } }
  }
}

describe('resolveRowDrill', () => {
  it('a funding authorization row opens the FA record by its workflow_id', () => {
    expect(resolveRowDrill(drill, { kind: 'fa', workflow: null, workflow_id: '123' })).toEqual({
      collection: 'funding_authorizations',
      itemId: '123'
    })
  })
  it('a workflow row opens the workflow by row.workflow', () => {
    expect(resolveRowDrill(drill, { kind: 'workflow', workflow: 77, workflow_id: 'W-1' })).toEqual({
      collection: 'workflows',
      itemId: '77'
    })
  })
  it('a row with no id to open resolves to null', () => {
    expect(resolveRowDrill(drill, { kind: 'workflow', workflow: null })).toBeNull()
    expect(resolveRowDrill(drill, { kind: 'fa', workflow_id: '' })).toBeNull()
  })
  it('a legacy drill without id_field keeps using row.id', () => {
    expect(resolveRowDrill({ collection: 'projects' }, { id: 5 })).toEqual({
      collection: 'projects',
      itemId: '5'
    })
    expect(resolveRowDrill({ collection: 'projects' }, {})).toBeNull()
  })
})
