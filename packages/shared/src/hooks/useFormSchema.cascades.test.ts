import { describe, expect, it } from 'vitest'
import { fetchSchema } from './useFormSchema'

// Per-form cascade rules in the headless form schema: a form whose placement
// carries overrides.cascade_filters narrows by its own list; another form of
// the same collection keeps the field's (the PO / PUB case).

const FIELD_RULE = {
  parent_field: 'project',
  filter_column: 'project',
  show_all_if_no_parent: false
}
const PUB_RULE = { ...FIELD_RULE, show_all_if_no_parent: true }

type Cmd = { _path?: string }

function fakeClient() {
  const placement = (overrides: unknown) => ({
    field: 'sub_type',
    group_key: null,
    sort: 0,
    overrides
  })
  const assignments: Record<string, unknown[]> = {
    '/collection-layouts/5/assignments': [placement(null)],
    '/collection-layouts/21/assignments': [placement({ cascade_filters: [PUB_RULE] })],
    '/collection-layouts/22/assignments': [placement('{"cascade_filters":[]}')]
  }
  return {
    request: async (cmd: Cmd) => {
      const path = cmd._path ?? ''
      if (path === '/collections/work')
        return {
          data: {
            collection: 'work',
            fields: [
              {
                field: 'sub_type',
                type: 'integer',
                dependency_config: JSON.stringify({ cascade_filters: [FIELD_RULE] })
              }
            ],
            relations: []
          }
        }
      if (path in assignments) return { data: assignments[path] }
      if (path.startsWith('/collection-layouts/')) return { data: { id: 1 } }
      if (path.startsWith('/field-groups/')) return { data: [] }
      throw new Error(`unexpected ${path}`)
    }
  }
}

const rulesOn = async (layoutId: number) =>
  (await fetchSchema(fakeClient() as never, 'work', false, layoutId)).fields.find(
    (f) => f.field === 'sub_type'
  )?.cascadeFilters

describe('form schema cascade rules per form', () => {
  it('a form without its own list keeps the field’s rules', async () => {
    expect(await rulesOn(5)).toEqual([FIELD_RULE])
  })

  it('a form with its own list narrows by it instead', async () => {
    expect(await rulesOn(21)).toEqual([PUB_RULE])
  })

  it('an empty own list = no narrowing on that form', async () => {
    expect(await rulesOn(22)).toEqual([])
  })
})
