import type { DocSection } from '../types.js'

export const specialPermissionsDocs: DocSection = {
  id: 'special-permissions',
  label: 'Special Permissions',
  content: [
    { type: 'h1', id: 'special-permissions', text: 'Special Permissions' },
    {
      type: 'p',
      text: 'A special permission is a named ability, such as "Create PUB Request", that an admin switches on for whole roles and switches on or off for individual people, all managed in one place. Use one when a single ability needs a different set of people than any role gives: "these two roles plus these two people, but not that one".'
    },
    {
      type: 'note',
      text: 'A special permission unlocks an ability. It never widens which records or fields a person can read or write; collection policies, User Scopes and row filters still apply.'
    },
    { type: 'h2', id: 'sp-sources', text: 'Where permissions come from' },
    {
      type: 'ul',
      items: [
        'Built-in: defined in code by Nivaro or an extension, with a key, a name, a description and what it unlocks. Code checks them. They appear on their own and cannot be deleted. A built-in whose code no longer registers it is marked retired: its grants are kept, but it unlocks nothing for anyone except admins.',
        'Custom: made by an admin in the UI with a name and description. Use them wherever a role list is accepted. A custom permission cannot be deleted while a role list names it; the refusal says where.'
      ]
    },
    { type: 'h2', id: 'sp-granting', text: 'Granting a permission' },
    {
      type: 'ul',
      items: [
        'To a role: everyone with that role holds the permission.',
        'To a person: Added gives it to them, Removed takes it away. The person beats the role, so someone in a role that holds the permission can still be Removed.',
        'A person-level grant can carry an end date. After it passes the grant is ignored (no job needed); the row stays for history.',
        'Admins always hold every permission (even a retired or unknown key) and cannot be switched off.',
        'Every role (default_all_roles): some built-ins are open to everyone by default — what everyone could do before the permission existed. Such a key is held by every person who may sign in (a role with app access, no role, or a machine account), now and for roles made later, unless the person is Removed. An admin can switch "every role" off on the permission (then only the roles it is granted to hold it) and back on; a later boot never turns it back on.',
        'Sensitive: built-ins marked Sensitive (purge records, connect AI apps, personal API keys and similar) open something to give with care. The page marks them, and while the permission tables cannot be read a sensitive key is never assumed held.',
        'Grants are global across workspaces. Nobody is notified when a permission is given or removed.',
        'Every grant change is written to the activity log: who changed what, and when.'
      ]
    },
    { type: 'h2', id: 'sp-not-in-release', text: 'Left out of this release' },
    {
      type: 'p',
      text: 'Editing pipelines (`core.pipelines.edit`, field rules included), editing forms and layouts (`core.layouts.edit`), editing email templates (`core.mail.edit_templates`) and editing the owner matrix (`core.pipelines.edit_owner_matrix`) are not offered as permissions: each could reach further than the person holding it. Those screens stay administrators’ only, whatever grants exist. Keys starting with `core.` belong to Nivaro itself; an extension cannot declare one.'
    },
    { type: 'h2', id: 'sp-manage', text: 'Where to manage them' },
    {
      type: 'ul',
      items: [
        'The Special permissions page: the list of permissions grouped by purpose (Records & data, Workflow & approvals, AI, Communication, Reports & dashboards, Integrations, People & access, Operations; one group per extension, then Custom and Other), with how many roles and people hold each ("Every role" for an every-role key). Groups fold and stay folded on that browser; a search looks across every group. Open one to see its roles, its people (Added / Removed, end date, note), Who has it (everyone, with From role / Added / Removed) and Used by (the role lists that name it).',
        'Every role on the page: an every-role key shows "Every role that can sign in holds this" with an Every role switch. Turning it off asks first, because only the roles listed then hold it, and offers to list every role that can sign in before it turns off so nobody loses it. With it off, "Give to every role" turns it back on.',
        "A person's profile, Access tab: every permission with the person's state (From role, Added, Removed, none), why, and an on / off / clear control with an end date. People viewing their own profile see the same list read-only.",
        'Roles page: each role shows its special permissions.'
      ]
    },
    { type: 'h2', id: 'sp-role-lists', text: 'Using one in a role list' },
    {
      type: 'p',
      text: 'Anywhere a setting takes a list of roles (layout conditions, transition roles, start-state roles, bulk actions, addendum approvers, lock takeover, help-video authors, tracker create roles, feature flags, page access and similar), the role picker has a second group, "Special permissions". Pick one and the list stores `perm:<key>`, meaning anyone who holds that permission. Existing lists keep working unchanged. A role named directly in a list is judged on the role alone: a person-level Removed applies to permissions, never to a role picked by name.'
    },
    { type: 'h2', id: 'sp-environments', text: 'Between environments' },
    {
      type: 'p',
      text: 'The permission list (custom permissions) and role grants are configuration and promote with the rest. Person-level grants stay on the environment where they were made, because people differ between environments. An environment refresh copies the catalog and role grants from the source and keeps the target’s own person-level grants. A cloud tenant’s catalog is written each time its migrations run.'
    },
    { type: 'h2', id: 'sp-api', text: 'API' },
    {
      type: 'pre',
      code: `GET    /api/special-permissions                        # admin: list, with role/person counts
GET    /api/special-permissions/:key                   # admin: detail, head count, used by (used_by_failed when the scan failed)
GET    /api/special-permissions/:key/holders           # admin: who has it, paged (?q, ?state=role|added|removed, ?offset, ?limit)
POST   /api/special-permissions                        # admin: create a custom permission
PATCH  /api/special-permissions/:key                   # admin: { default_all_roles } on any key; label/description/unlocks on a custom one
DELETE /api/special-permissions/:key                   # admin: delete a custom permission (409 while in use)
PUT    /api/special-permissions/:key/roles/:roleId     # grant to a role
DELETE /api/special-permissions/:key/roles/:roleId     # take it from a role
PUT    /api/special-permissions/:key/users/:userId     # { effect: 'allow'|'deny', expires_at?, note? }
DELETE /api/special-permissions/:key/users/:userId     # clear the person's exception
GET    /api/special-permissions/users/:id              # admin: one person's permissions and why`
    },
    {
      type: 'p',
      text: 'Everyone signed in gets their own effective list from `GET /api/auth/me` as `permissions` (an array of keys; admins get every key). The browser uses it to show or hide buttons; the server is always the judge. When a grant changes, affected people receive a `permissions:changed` event and refetch.'
    },
    {
      type: 'note',
      text: 'API keys, OAuth tokens and MCP calls are judged as the person who owns them. View-as checks as the person being viewed.'
    },
    { type: 'h2', id: 'sp-extensions', text: 'For extension authors' },
    {
      type: 'p',
      text: "Register a permission in `register()` and check it with `ctx.permissions.has`. `defaultRoles` are role names, resolved to ids and seeded as role grants the first time the key is registered, never again, so an admin's later change sticks. A name that matches no role is skipped with a warning."
    },
    {
      type: 'pre',
      code: `async register(ctx) {
  ctx.permissions.register({
    key: 'my_ext.approve_refunds',
    label: 'Approve refunds',
    description: 'May approve a refund over the limit.',
    unlocks: 'The Approve button on a refund request',
    defaultRoles: ['Finance Lead']
  })

  ctx.app.post('/api/my-ext/refunds/:id/approve', async (req, reply) => {
    if (!(await ctx.permissions.has(req.user, 'my_ext.approve_refunds'))) {
      return reply.code(403).send({ error: 'FORBIDDEN' })
    }
    // ...
  })
}`
    },
    {
      type: 'p',
      text: "A record button (`ctx.itemActions.register`) may name a permission with `permission: 'my_ext.push_orders'`: administrators and holders of that key get the button and may run it (choices, preflight, execute and the bulk run all judge it on the server); everyone else gets no button and a 403 `ADMIN_ONLY`. A holder never becomes an administrator, so every record gate still judges them. Keep `admin_only: true` beside it, so an API older than special permissions, which ignores `permission`, still offers the button to administrators only."
    },
    {
      type: 'warn',
      text: 'Register only keys that something actually checks. A switch that looks on but that no code reads misleads admins.'
    }
  ]
}
