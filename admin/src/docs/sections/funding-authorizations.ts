import type { DocSection } from '../types.js'

/** Funding Authorizations (EFP): a pre-approved slice of a PUB that PO requests draw down.
 *
 * NOT in navSections (index.ts): Funding Authorizations are an EFP extension feature, off on EFP
 * production (EFP_FA), and this guide still describes the automatic FAs that were dropped on
 * 2026-12-17. Kept as the source for an extension-side guide; do not list it in core docs. */
export const fundingAuthorizationsGuide: DocSection = {
  id: 'funding-authorizations',
  label: 'Funding Authorizations',
  audience: 'admin',
  content: [
    { type: 'h1', id: 'funding-authorizations', text: 'Funding Authorizations' },
    {
      type: 'p',
      text: 'A Funding Authorization (FA) is a pre-approved amount of a project’s money for one piece of work, for example "Cambridge Site Collapse, $1.2M of a $25M PUB". PO requests under it draw the amount down, like a check cashed bit by bit. Approvers approve the large piece of work once, and the POs under it can take a shorter approval path while they stay within the money.'
    },
    {
      type: 'note',
      text: 'Funding Authorizations are off until an administrator turns on the efp-ops setting `fa_enabled`. While it is off nothing in this guide happens, budget figures do not change, and any FA data stays as it is.'
    },
    { type: 'h2', id: 'funding-authorizations-kinds', text: 'Three kinds of FA' },
    {
      type: 'table',
      head: ['Kind', 'What it is', 'Approval'],
      rows: [
        [
          'Request',
          'An FA somebody asks for: a name, a project, an amount (optionally split per funding year), planned vendors and a forecast. It has its own approval pipeline, "Funding Authorization Approval".',
          'Full approvals, then it holds its amount against the PUB.'
        ],
        [
          'Automatic',
          'Made for you. Every PO request belongs to an FA, so a PO created without one joins the automatic FA of its project and funding year. Its amount is simply the sum of its POs.',
          'None. It holds no money of its own; its POs count exactly as POs always did.'
        ],
        [
          'General',
          'Closed history. At launch, finished POs are grouped into one closed general FA per project and funding year so that every PO has an FA.',
          'None. It is closed from the start.'
        ]
      ]
    },
    {
      type: 'p',
      text: 'A PO can only be linked to an FA of the same project. A person who changes the project of a PO on a request FA is refused (the PO would no longer fit); a change made by an integration moves the PO to the right automatic FA instead. Clearing the project unlinks the PO.'
    },
    { type: 'h2', id: 'funding-authorizations-request', text: 'Requesting an FA' },
    {
      type: 'ul',
      items: [
        'Open Funding Authorizations, choose New, and fill in the name, project, requester, owner and amount. If you split the amount per funding year, the years must add up to the amount. Planned vendors are informational: they never block a PO.',
        'Enter the **plan forecast**: the dollars not yet assigned to any PO, by month. POs carry their own forecast; the FA plan only holds what is left over, so no dollar is counted twice in a project forecast.',
        'Submit it. It walks the approval levels set up in the owner matrix. A rejected FA goes back to draft; a request can be canceled while it is not approved.',
        'Sending an FA back to draft or canceling it moves its open POs to their project’s automatic FA. Approving it again later does not bring them back: re-link them with the PO’s FA field.',
        'An automatic FA can be turned into a request with **Request funding**: the move flips it to a request FA, its base amount freezes at the PO total at that moment, and the requester adds an increase on top before submitting it like any other.'
      ]
    },
    { type: 'h2', id: 'funding-authorizations-pos', text: 'POs under an FA' },
    {
      type: 'p',
      text: 'Pick the FA on the PO form (the picker lists only FAs of the PO’s project); to move a PO to another FA, change that field. Money rules once the FA is approved:'
    },
    {
      type: 'ul',
      items: [
        '**Within the FA.** If the PO’s amount fits in what is still available when it is submitted, the levels that allow it are skipped (the streamlined path), exactly like the existing amount-based skip rules.',
        '**Over the FA.** A PO that does not fit takes the full approvals. When it finally gets approved, the FA grows by the overage, so the ceiling always covers what was approved.',
        '**Two POs at once.** When two POs are submitted together and only one fits, the one submitted first is within and the other takes the full path.',
        '**Addendums.** An approved PO addendum that goes past the FA also grows it by the overage. When the addendum is approved with the approval panel button rather than moved through the pipeline, the overage is booked by the nightly heal, not instantly.',
        '**Cancelled POs** give their forecast dollars back to the FA plan (closed months roll to the next open month).'
      ]
    },
    {
      type: 'h2',
      id: 'funding-authorizations-reconcile',
      text: 'Reconcile the forecast before you submit'
    },
    {
      type: 'p',
      text: 'A PO submitted against an approved FA must have its forecast reconciled with the FA first. Reconciling subtracts the PO’s months from the FA plan, and any shortfall comes out of the following months. A PO that is not reconciled is refused at submit with a **Reconcile with Funding Authorization** button.'
    },
    {
      type: 'ul',
      items: [
        'The reconcile screen shows the current FA plan beside a proposal. You can change the proposal, but the dollars you post in total must equal the default proposal: you may redistribute between months, not add or remove money.',
        'Closed months (months already past in Eastern time) cannot be changed. Dollars the plan still holds in a closed month can be moved to the next open month with **Roll forward** on the FA (its requester, owner, creator and administrators).',
        'Editing the PO forecast after you reconcile makes the PO unreconciled again. A lower forecast gives the difference back to the FA plan.',
        'Planners can reconcile many POs at once with the **Reconcile with Funding Authorization** list action, which applies the default proposal to each.'
      ]
    },
    {
      type: 'note',
      text: 'If someone else changed the FA plan while your screen was open, the save answers "stale" and shows the new plan. Reload and review it before posting again.'
    },
    {
      type: 'h2',
      id: 'funding-authorizations-release',
      text: 'Allocation deadline and releasing money'
    },
    {
      type: 'p',
      text: 'An approved FA has an allocation deadline (180 days after approval unless an administrator changed `fa_allocation_days`). The owner and requester get reminders before it (30 and 7 days by default, `fa_reminder_days`). When the deadline passes, the money not used by POs is **released back to the PUB** automatically.'
    },
    {
      type: 'ul',
      items: [
        'To release early, use **Release unallocated now** on an approved FA. The requester, the owner, the creator and administrators can do it.',
        'Release is refused while a linked PO is in approval, because its outcome is not known yet.',
        'The amount released is what was available at that moment and is remembered on the FA; the FA then ends as Released and holds nothing.'
      ]
    },
    { type: 'h2', id: 'funding-authorizations-budget', text: 'Held in FAs on the budget pages' },
    {
      type: 'p',
      text: 'An FA that is approved, or still in approval, holds its full amount against the PUB. That money shows as its own figure, **Held in FAs**, as a part of EFP Committed on the Budget page and on Project 360. Its linked POs that are still in approval stop being counted on their own, so nothing is counted twice. In the Budget page’s EFP Committed tab an FA row opens the Funding Authorization.'
    },
    {
      type: 'ul',
      items: [
        'Held for an FA = the larger of its unused amount and what its linked POs have reserved, so a PO over the FA is still covered.',
        'A linked PO that is waiting on project approval counts as neither reserved nor committed, but its money stays held inside the FA.',
        'Automatic and general FAs hold nothing. Before any FA is approved, every budget figure is identical to what it was before FAs existed.'
      ]
    },
    { type: 'h2', id: 'funding-authorizations-limits', text: 'Good to know' },
    {
      type: 'ul',
      items: [
        'When a PO skip-advances into a level, the amount-based skip rule is judged just before the within-FA mark is set, so in rare cases one extra approval may be asked.',
        'Figures on an FA are kept current when POs change and are re-checked every night; if a figure looks stale, it corrects itself overnight.',
        'The FA form and the PO form are layouts: administrators arrange the FA record, its tabs and its panels (Planned vendors figures, plan forecast, linked POs) in the layout editor like any other form.'
      ]
    }
  ]
}
