import knex, { type Knex } from 'knex'
import { up } from '../../../db/migrations/603_partner_workspaces.js'
import { sqliteAfterCreate, sqliteCompat } from '../../../db/sqlite.js'

/** A migrated in-memory app database for the partner share / file / audit / notify tests: one
 *  partner workspace (organisation collection "suppliers", two organisations), a "quotes"
 *  collection with a view, files, users and members. Not a test file. */

export const WS = 'aaaaaaaa-1111-4111-8111-111111111111'
export const ORG_A = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
export const ORG_B = '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
export const USER_A = 'a0000000-0000-4000-8000-00000000000a'
export const USER_A2 = 'a0000000-0000-4000-8000-0000000000a2'
export const USER_B = 'b0000000-0000-4000-8000-00000000000b'
export const STAFF = 'c0000000-0000-4000-8000-0000000000ff'
export const FILE_FIELD = 'f1000000-0000-4000-8000-000000000001'
export const FILE_SHARED = 'f2000000-0000-4000-8000-000000000002'
export const FILE_ORGB = 'f3000000-0000-4000-8000-000000000003'
export const FILE_UPLOAD_A = 'f4000000-0000-4000-8000-000000000004'
export const FILE_HIDDEN = 'f5000000-0000-4000-8000-000000000005'

sqliteCompat()

export async function fixtureDb(): Promise<Knex> {
  const d = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: { min: 1, max: 1, afterCreate: sqliteAfterCreate }
  })
  await d.schema.createTable('nivaro_workspaces', (t) => {
    t.uuid('id').primary()
    t.string('name', 200)
  })
  await up(d)
  await d.schema.createTable('nivaro_users', (t) => {
    t.uuid('id').primary()
    t.string('first_name')
    t.string('last_name')
    t.string('email')
  })
  await d.schema.createTable('nivaro_files', (t) => {
    t.uuid('id').primary()
    t.string('filename_download')
    t.string('type')
    t.integer('filesize')
    t.dateTime('uploaded_on')
  })
  await d.schema.createTable('quotes', (t) => {
    t.string('id').primary()
    t.string('title')
    t.string('name')
    t.string('secret')
    t.uuid('attachment')
    t.uuid('hidden_attachment')
    t.string('supplier')
  })
  await d('nivaro_workspaces').insert({ id: WS, name: 'Suppliers', kind: 'partner' })
  await d('nivaro_partner_workspaces').insert({ workspace_id: WS, org_collection: 'suppliers' })
  await d('nivaro_partner_hosts').insert({
    workspace_id: WS,
    hostname: 'portal.example.com',
    origin: 'https://portal.example.com/',
    status: 'active'
  })
  await d('nivaro_partner_collections').insert({
    workspace_id: WS,
    collection: 'quotes',
    readable_fields: JSON.stringify(['title', 'attachment']),
    writable_fields: JSON.stringify([]),
    filterable_fields: JSON.stringify([]),
    share_field: 'supplier'
  })
  await d('nivaro_partner_orgs').insert([
    { id: ORG_A, workspace_id: WS, linked_item: 's1', name: 'Acme', status: 'active' },
    { id: ORG_B, workspace_id: WS, linked_item: 's2', name: 'Bolt', status: 'active' }
  ])
  await d('nivaro_partner_members').insert([
    { user_id: USER_A, org_id: ORG_A, status: 'active', is_org_admin: true },
    { user_id: USER_A2, org_id: ORG_A, status: 'disabled', is_org_admin: false },
    { user_id: USER_B, org_id: ORG_B, status: 'active', is_org_admin: false }
  ])
  await d('nivaro_users').insert([
    { id: USER_A, first_name: 'Ann', last_name: 'Acme', email: 'ann@acme.test' },
    { id: USER_B, first_name: 'Bob', last_name: 'Bolt', email: 'bob@bolt.test' },
    { id: STAFF, first_name: 'Sam', last_name: 'Staff', email: 'sam@us.test' }
  ])
  await d('nivaro_files').insert(
    [FILE_FIELD, FILE_SHARED, FILE_ORGB, FILE_UPLOAD_A, FILE_HIDDEN].map((id) => ({
      id,
      filename_download: `${id.slice(0, 2)}.pdf`,
      type: 'application/pdf',
      filesize: 10,
      uploaded_on: new Date()
    }))
  )
  await d('quotes').insert([
    {
      id: '1',
      title: 'Roofing',
      name: 'Ignore',
      secret: 'margin 40%',
      attachment: FILE_FIELD,
      hidden_attachment: FILE_HIDDEN,
      supplier: 's1'
    },
    { id: '2', title: 'Paving', secret: 'x', supplier: 's2' }
  ])
  return d
}
