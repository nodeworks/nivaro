import type { FastifyInstance } from 'fastify'
import { db } from '../db/index.js'
import { bustPortalLinkCache } from '../services/app-links.js'
import { noteReadDuration } from '../services/background-runs.js'
import { installBreakGlassWriteGuard } from '../services/break-glass-guard.js'
import { clearMetadataCache } from '../services/collections.js'
import { announceConfigChanged, collectionHint, isConfigWrite } from '../services/config-live.js'
import { configWatchOnResponse, configWatchPreHandler } from '../services/config-watch.js'
import { bustDefinitionCache } from '../services/definition-cache.js'
import { isMultiTenant, isNivaroCloud } from '../services/deployment-mode.js'
import { installHubCredentialGate } from '../services/hub/api/gate.js'
import { bustLayoutReferences } from '../services/layout-references.js'
import { announcePermissionChange, permissionTarget } from '../services/permission-live.js'
import { clearPickerRuleCache } from '../services/picker-rules.js'
import { clearRelationLimitCache } from '../services/relation-limits.js'
import { clearRowRuleCache } from '../services/row-rules-autofill.js'
import { bustSectionLockCache } from '../services/section-locks.js'
import { CHANNEL_ROOM_PREFIXES, requestAccessRecheck } from '../services/socket-access.js'
import { accessAuditsRoutes } from './access-audits.js'
import { accessExplainRoutes } from './access-explain.js'
import { accessInsightRoutes } from './access-insights.js'
import { accessRequestRoutes } from './access-requests.js'
import { accessSummaryRoutes } from './access-summary.js'
import { activityRoutes } from './activity.js'
import { activityInsightRoutes } from './activity-insights.js'
import { activityTableRoutes } from './activity-table.js'
import { activityTrailRoutes } from './activity-trail.js'
import { activityViewRoutes } from './activity-views.js'
import { addendumsRoutes } from './addendums.js'
import { adminPartnerRoutes } from './admin-partner.js'
import { adminPartnerInsightsRoutes } from './admin-partner-insights.js'
import { agentQuestionRoutes } from './agent-questions.js'
import { agentTriggerRoutes } from './agent-triggers.js'
import { aiRoutes } from './ai.js'
import { aiAskContextRoutes } from './ai-ask-context.js'
import { aiCallLogRoutes } from './ai-call-log.js'
import { aiConversationRoutes } from './ai-conversations.js'
import { aiDesignRoutes } from './ai-design.js'
import { aiDesignTextRoutes } from './ai-design-text.js'
import { aiExplainRoutes } from './ai-explain.js'
import { aiFeatureRoutes } from './ai-features.js'
import { aiFieldFillRoutes } from './ai-field-fill.js'
import { aiKnowledgeRoutes } from './ai-knowledge.js'
import { aiMemoryAdminRoutes, aiMemoryRoutes } from './ai-memory.js'
import { aiPlanRoutes } from './ai-plans.js'
import { aiQualityRoutes } from './ai-quality.js'
import { aiSettingsRoutes } from './ai-settings.js'
import { aiTaskDoRoutes } from './ai-task-do.js'
import { aiWatchRoutes } from './ai-watches.js'
import { alertsRoutes } from './alerts.js'
import { analyticsRoutes } from './analytics.js'
import { announcementRoutes } from './announcements.js'
import { apiAnalyticsRoutes } from './api-analytics.js'
import { apiKeyUsageRoutes } from './api-key-usage.js'
import { apiKeysRoutes } from './api-keys.js'
import { appInfoRoutes } from './app-info.js'
import { approvalChangeRoutes } from './approval-changes.js'
import { approvalsRoutes } from './approvals.js'
import { atRiskRoutes } from './at-risk.js'
import { attributesRoutes } from './attributes.js'
import { audiencePreviewRoutes } from './audience-preview.js'
import { authRoutes } from './auth.js'
import { automationTestRoutes } from './automation-tests.js'
import { backgroundRunsRoutes } from './background-runs.js'
import { backupsRoutes } from './backups.js'
import { batchGetRoutes } from './batch-get.js'
import { blackoutDatesRoutes } from './blackout-dates.js'
import { blueprintsRoutes } from './blueprints.js'
import { bulkActionsRoutes } from './bulk-actions.js'
import { bulkPreflightRoutes } from './bulk-preflight.js'
import { bulkRecipeRoutes } from './bulk-recipes.js'
import { cacheConfigRoutes } from './cache-config.js'
import { catalogRelatedRoutes } from './catalog-related.js'
import { cellLockRoutes } from './cell-locks.js'
import { changeProposalRoutes } from './change-proposals.js'
import { changeSetsRoutes } from './change-sets.js'
import { changesRoutes } from './changes.js'
import { chaosRoutes } from './chaos.js'
import { chaosFredisRoutes } from './chaos-fredis.js'
import { chaosGamedayRoutes } from './chaos-gameday.js'
import { chaosOpsRoutes } from './chaos-ops.js'
import { chaosPresetRoutes } from './chaos-presets.js'
import { chaosReportRoutes } from './chaos-report.js'
import { chaosWhatIfRoutes } from './chaos-what-if.js'
import { chatPushReplyRoutes, chatRoutes } from './chat.js'
import { chatAdminRoutes } from './chat-admin.js'
import { chatHuddleRoutes } from './chat-huddle.js'
import { chatHuddleCallRoutes } from './chat-huddle-calls.js'
import { chatHuddleSfuRoutes } from './chat-huddle-sfu.js'
import { collectionDesignerRoutes } from './collection-designer.js'
import { collectionLayoutsRoutes } from './collection-layouts.js'
import { collectionPinRoutes } from './collection-pins.js'
import { collectionPresetsRoutes } from './collection-presets.js'
import { collectionSnapshotRoutes } from './collection-snapshots.js'
import { collectionsRoutes } from './collections.js'
import { commandCenterRoutes } from './command-center.js'
import { commandCenterPlaceRoutes } from './command-center-place.js'
import { commandCenterShellRoutes } from './command-center-shell.js'
import { commandCenterTimeRoutes } from './command-center-time.js'
import { commandCenterWorkRoutes } from './command-center-work.js'
import { commentsRoutes } from './comments.js'
import { configConformanceRecordRoutes, configConformanceRoutes } from './config-conformance.js'
import { configDiffRoutes } from './config-diff.js'
import { configDriftRoutes } from './config-drift.js'
import { configHealthRoutes } from './config-health.js'
import { configReachRoutes } from './config-reach.js'
import { configReviewRoutes } from './config-review.js'
import { configSearchRoutes } from './config-search.js'
import { configPlainSearchRoutes } from './config-search-plain.js'
import { configSeedRoutes } from './config-seeds.js'
import { connectionReportRoutes } from './connection-reports.js'
import { contentExportRoutes } from './content-export.js'
import { copyRulesRoutes } from './copy-rules.js'
import { coverageGapsRoutes } from './coverage-gaps.js'
import { cronRoutes } from './cron.js'
import { cronTimelineRoutes } from './cron-timeline.js'
import { crossTriggersRoutes } from './cross-triggers.js'
import { customActionRoutes } from './custom-actions.js'
import { customQueriesRoutes } from './custom-queries.js'
import { dashboardFeedRoutes } from './dashboard-feed.js'
import { dashboardLinkRoutes } from './dashboard-links.js'
import { dashboardsRoutes } from './dashboards.js'
import { dataModelReadRoutes, dataModelRoutes } from './data-model.js'
import { dataQualityRoutes } from './data-quality.js'
import { dbTuningRoutes } from './db-tuning.js'
import { deadLettersRoutes } from './dead-letters.js'
import { delegationRoutes } from './delegation.js'
import { deliveryAnalyticsRoutes } from './delivery-analytics.js'
import { devToolsRoutes } from './dev-tools.js'
import { deviceRoutes } from './devices.js'
import { directoryRoutes } from './directory.js'
import { dossierRoutes } from './dossier.js'
import { draftPublishRoutes } from './draft-publish.js'
import { draftsRoutes } from './drafts.js'
import { duplicateRoutes } from './duplicates.js'
import { envPresenceRoutes } from './env-presence.js'
import { envRefreshRoutes } from './env-refresh.js'
import { environmentNoticeRoutes } from './environment-notice.js'
import { environmentRoutes } from './environments.js'
import { erpSubmissionsRoutes } from './erp-submissions.js'
import { eventsStreamRoutes } from './events-stream.js'
import { exportLimitsRoutes } from './export-limits.js'
import { exportPresetRoutes } from './export-presets.js'
import { exportRunsRoutes } from './export-runs.js'
import { extensionEventRoutes } from './extension-events.js'
import { extensionRegistryRoutes } from './extension-registry.js'
import { extensionsRoutes } from './extensions.js'
import { externalApiObservabilityRoutes } from './external-api-observability.js'
import { externalApisRoutes } from './external-apis.js'
import { featureFlagRoutes } from './feature-flags.js'
import { fieldConfigRoutes } from './field-config.js'
import { fieldDefaultsRoutes } from './field-defaults.js'
import { fieldGroupsRoutes } from './field-groups.js'
import { fieldHistoryRoutes } from './field-history.js'
import { fieldRulesRoutes } from './field-rules.js'
import { fieldTranslationsRoutes } from './field-translations.js'
import { fieldWatchesRoutes } from './field-watches.js'
import { fileDownloadsRoutes } from './file-downloads.js'
import { filesRoutes } from './files.js'
import { findReplaceRoutes } from './find-replace.js'
import { flowRegistryRoutes } from './flow-registry.js'
import { flowsRoutes, webhookFlowRoute } from './flows.js'
import { formToolsRoutes } from './form-tools.js'
import { geocodeRoutes } from './geocode.js'
import { geocodeBackfillRoutes } from './geocode-backfill.js'
import { geocodeSuggestRoutes } from './geocode-suggest.js'
import { globalSearchRoutes } from './global-search.js'
import { globalSearchWhyRoutes } from './global-search-why.js'
import { healthRoutes } from './health.js'
import { helpVideoAdminRoutes } from './help-video-admin.js'
import { helpVideoMediaRoutes, helpVideosRoutes } from './help-videos.js'
import { hierarchyRoutes } from './hierarchy.js'
import { hubRoutes } from './hub.js'
import { hubAppLinkRoutes } from './hub-app-link.js'
import { hubDeploymentUsageRoutes, hubLinkUsageRoutes } from './hub-capacity-link.js'
import { hubCodeRoutes } from './hub-code.js'
import { hubConfigDeploymentRoutes, hubConfigLinkRoutes } from './hub-config-link.js'
import { hubDeploymentLinkRoutes } from './hub-deployment-link.js'
import { hubFleetRoutes } from './hub-fleet.js'
import { hubIncidentRoutes } from './hub-incidents.js'
import { hubInsightRoutes } from './hub-insight.js'
import { hubInsightDeploymentRoutes, hubInsightLinkRoutes } from './hub-insight-link.js'
import { hubJourneyConsentRoutes } from './hub-journey-consent.js'
import { hubLifecycleRoutes } from './hub-lifecycle.js'
import { hubLinkRoutes } from './hub-link.js'
import { hubDeploymentBannerRoutes, hubLinkBannerRoutes } from './hub-link-banner.js'
import { hubDeploymentCacheRoutes, hubLinkCacheRoutes } from './hub-link-caches.js'
import { hubDeploymentCloneRoutes, hubLinkCloneRoutes } from './hub-link-clone.js'
import { hubOidcRoutes } from './hub-oidc.js'
import { hubOpsRoutes } from './hub-ops.js'
import { hubOpsDeploymentRoutes, hubOpsLinkRoutes } from './hub-ops-link.js'
import { hubProviderOutputRoutes } from './hub-provider-outputs.js'
import { hubProviderRoutes } from './hub-providers.js'
import { hubRunbookRoutes } from './hub-runbooks.js'
import { hubSigninAdminRoutes } from './hub-signin-admin.js'
import { hubStatusPublicRoutes } from './hub-status-public.js'
import { hubStripRoutes } from './hub-strip.js'
import { hubSwitcherRoutes } from './hub-switcher.js'
import { hubTemplateRoutes } from './hub-templates.js'
import { hubTransferRoutes } from './hub-transfer.js'
import { hubVerifyRoutes } from './hub-verify.js'
import { hubVerifyJourneyRoutes } from './hub-verify-journeys.js'
import { hubVerifyDeploymentRoutes, hubVerifyLinkRoutes } from './hub-verify-link.js'
import { ideasRoutes } from './ideas.js'
import { importTemplatesRoutes } from './import-templates.js'
import { importsRoutes } from './imports.js'
import { inactiveUserLinkRoutes } from './inactive-user-links.js'
import { inboundMailRoutes } from './inbound-mail.js'
import { inboundMappingsRoutes, inboundRoutes } from './inbound-mappings.js'
import { indexAdvisorRoutes } from './index-advisor.js'
import { infrastructureRoutes } from './infrastructure.js'
import { integrationContractRoutes } from './integration-contracts.js'
import { integrationEventsRoutes } from './integration-events.js'
import { integrationHealthRoutes } from './integration-health.js'
import { integrationObligationsRoutes } from './integration-obligations.js'
import { integrationPartnersRoutes } from './integration-partners.js'
import { integrationSignalsRoutes } from './integration-signals.js'
import { internalFileSourceRoutes } from './internal-file-source.js'
import { internalRenderRoutes } from './internal-render.js'
import { issuesRoutes } from './issues.js'
import { itemActionsRoutes } from './item-actions.js'
import { itemLocksRoutes } from './item-locks.js'
import { itemsRoutes } from './items.js'
import { jobRunRoutes } from './job-runs.js'
import { journeyRoutes } from './journeys.js'
import { lastTouchRoutes } from './last-touch.js'
import { layoutAbRoutes } from './layout-ab.js'
import { layoutChangeRequestRoutes } from './layout-change-requests.js'
import { formPreviewPublicRoutes, layoutCollabRoutes } from './layout-collab.js'
import { layoutDependencyRoutes } from './layout-dependencies.js'
import { layoutInspectRoutes } from './layout-inspect.js'
import { layoutPromoteRoutes } from './layout-promote.js'
import { layoutTestingRoutes } from './layout-testing.js'
import { layoutUsageRoutes } from './layout-usage.js'
import { layoutWhyRoutes } from './layout-why.js'
import { legalHoldRoutes } from './legal-holds.js'
import { lineageRoutes } from './lineage.js'
import { livePreferenceRoutes } from './live-preference.js'
import { mailRoutes } from './mail.js'
import { mailLogReadRoutes, mailLogRoutes } from './mail-log.js'
import { mailSuppressionRoutes } from './mail-suppressions.js'
import { mailTemplateRoutes } from './mail-templates.js'
import { mailTypeRoutes } from './mail-types.js'
import { mailboxRoutes } from './mailboxes.js'
import { mcpRoutes } from './mcp.js'
import { mcpConnectionRoutes } from './mcp-connections.js'
import { mcpConsoleRoutes } from './mcp-console.js'
import { mcpContractTestRoutes } from './mcp-contract-tests.js'
import { mcpRollbackRoutes } from './mcp-rollback.js'
import { mcpScopeRoutes } from './mcp-scopes.js'
import { mcpSuggestionRoutes } from './mcp-suggestions.js'
import { mcpToolRoutes } from './mcp-tools.js'
import { meNotificationRoutes } from './me-notifications.js'
import { mergeRoutes } from './merge.js'
import { messageActionsRoutes } from './message-actions.js'
import { metricAlertsRoutes } from './metric-alerts.js'
import { monitorRoutes } from './monitors.js'
import { myJobsRoutes } from './my-jobs.js'
import { myWorkRoutes } from './my-work.js'
import { navLayoutRoutes } from './nav-layout.js'
import { notificationBenchRoutes } from './notification-bench.js'
import { notificationRoleDefaultsRoutes } from './notification-role-defaults.js'
import { notificationSelfRoutes } from './notification-self.js'
import { notificationSubscriptionsRoutes } from './notification-subscriptions.js'
import { notificationTemplateRoutes } from './notification-templates.js'
import { notificationsRoutes } from './notifications.js'
import { oauthConnectionRoutes } from './oauth.js'
import { offboardingRoutes } from './offboarding.js'
import { opsAssistantRoutes } from './ops-assistant.js'
import { opsCalendarRoutes } from './ops-calendar.js'
import { opsDbRoutes } from './ops-db.js'
import { opsLogsRoutes } from './ops-logs.js'
import { opsReadableRoutes } from './ops-readable.js'
import { opsRedisRoutes } from './ops-redis.js'
import { opsReportRoutes } from './ops-reports.js'
import { opsRuntimeRoutes } from './ops-runtime.js'
import { opsTaskRoutes } from './ops-tasks.js'
import { orphanRoutes } from './orphans.js'
import { overviewRoutes } from './overview.js'
import { overviewPageRoutes } from './overview-page.js'
import { overviewTodayRoutes } from './overview-today.js'
import { ownerSeatRoutes } from './owner-seats.js'
import { pagesRoutes } from './pages.js'
import { partnerApiRoutes } from './partner/index.js'
import { partnerAuthRoutes } from './partner-auth.js'
import { partnerDependencyRoutes } from './partner-dependencies.js'
import { partnerNeedsRoutes } from './partner-needs.js'
import { partnerVisibilityRoutes } from './partner-visibility.js'
import { payloadTemplateRoutes } from './payload-templates.js'
import { pdfTemplatesRoutes } from './pdf-templates.js'
import { persistedQueriesRoutes } from './persisted-queries.js'
import { personSummaryRoutes } from './person-summary.js'
import { pickerBadgeRoutes } from './picker-badges.js'
import { pickerExclusionRoutes } from './picker-exclusions.js'
import { pickerMissRoutes } from './picker-misses.js'
import { pickerNarrowingRoutes } from './picker-narrowing.js'
import { pinnedRoutes } from './pinned.js'
import { pipelinesRoutes } from './pipelines.js'
import { poolHoldersRoutes } from './pool-holders.js'
import { preflightRoutes } from './preflight.js'
import {
  buildScript,
  presenceAdminRoutes,
  presenceIdentityChange,
  presenceOnlineRoutes,
  schedulePresenceIdentityRefresh
} from './presence.js'
import { presetsRoutes } from './presets.js'
import { procedureRoutes } from './procedures.js'
import { profileFieldsRoutes } from './profile-fields.js'
import { promotionRoutes } from './promotion.js'
import { provenanceTraceRoutes } from './provenance-trace.js'
import { pushRoutes } from './push.js'
import { qualityCheckRoutes } from './quality-checks.js'
import { queuesRoutes } from './queues.js'
import { readinessRoutes } from './readiness.js'
import { readyToSendRoutes } from './ready-to-send.js'
import { realtimeBuildRoutes, realtimeRoutes, recordViewersRoutes } from './realtime.js'
import { realtimeOutsideWritesRoutes } from './realtime-outside-writes.js'
import { realtimeTrustRoutes } from './realtime-trust.js'
import { realtimeVerifyRoutes } from './realtime-verify.js'
import { realtimeWorkerRoutes } from './realtime-worker.js'
import { recordGlanceRoutes } from './record-glance.js'
import { recordGraphRoutes } from './record-graph.js'
import { recordIntegrationsRoutes } from './record-integrations.js'
import { recordLinkRoutes } from './record-links.js'
import { recordMergeRoutes } from './record-merge.js'
import { recordMetaRoutes } from './record-meta.js'
import { recordPromotionRoutes } from './record-promotion.js'
import { recordSplitRoutes } from './record-split.js'
import { recordTemplatesRoutes } from './record-templates.js'
import { recordViewRoutes } from './record-views.js'
import { referencedByRoutes } from './referenced-by.js'
import { releaseRunsRoutes } from './release-runs.js'
import { remindersRoutes } from './reminders.js'
import { reportStudioRoutes } from './report-studio.js'
import { reportsRoutes } from './reports.js'
import { retentionRoutes } from './retention.js'
import { revisionColumnSetRoutes } from './revision-column-sets.js'
import { revisionsRoutes } from './revisions.js'
import { roleChecklistRoutes } from './role-checklists.js'
import { rolesRoutes } from './roles.js'
import { rulesRoutes } from './rules.js'
import { rumRoutes } from './rum.js'
import { runbookRoutes } from './runbooks.js'
import { savedViewsRoutes } from './saved-views.js'
import { scheduledChangesRoutes } from './scheduled-changes.js'
import { scheduledReportsRoutes } from './scheduled-reports.js'
import { schemaRoutes } from './schema.js'
import { schemaProposalRoutes } from './schema-proposals.js'
import { schemaSnapshotRoutes } from './schema-snapshot.js'
import { scimRoutes } from './scim.js'
import { searchRoutes } from './search.js'
import { searchAnalyticsRoutes } from './search-analytics.js'
import { securityRoutes, securitySelfRoutes } from './security.js'
import { semanticSearchRoutes } from './semantic-search.js'
import { sendViewRoutes } from './send-view.js'
import { sequenceRoutes } from './sequences.js'
import { sessionRecordingRoutes } from './session-recordings.js'
import { sessionReplayClipRoutes } from './session-replay-clips.js'
import { sessionReplayExportRoutes } from './session-replay-export.js'
import { sessionReplayInsightRoutes } from './session-replay-insights.js'
import { sessionReplayNotesRoutes } from './session-replay-notes.js'
import { sessionReplaySearchRoutes } from './session-replay-search.js'
import { sessionReplayShareRoutes } from './session-replay-shares.js'
import { sessionReplaySpecRoutes } from './session-replay-spec.js'
import { settingsRoutes } from './settings.js'
import { setupRoutes } from './setup.js'
import { shareLinksRoutes } from './share-links.js'
import { signInTroubleshooterRoutes } from './sign-in-troubleshooter.js'
import { slaRoutes } from './sla.js'
import { slowScreensRoutes } from './slow-screens.js'
import { specialPermissionRoutes } from './special-permissions.js'
import { sqlChecksRoutes } from './sql-checks.js'
import { sqlScratchpadRoutes } from './sql-scratchpad.js'
import { ssoProviderRoutes } from './sso-providers.js'
import { stagedImportRoutes } from './staged-imports.js'
import { streamRoutes } from './stream.js'
import { subRowsRoutes } from './sub-rows.js'
import { submissionFormsRoutes } from './submission-forms.js'
import { supportRoutes } from './support.js'
import { syncJobsRoutes } from './sync-jobs.js'
import { tasksRoutes } from './tasks.js'
import { teamMiscRoutes, teamUserRoutes } from './team.js'
import { teamBoardRoutes } from './team-board.js'
import { teamsBotRoutes } from './teams-bot.js'
import { telemetryRoutes } from './telemetry.js'
import { testDataRoutes } from './test-data.js'
import { throughputRoutes } from './throughput.js'
import { timelineRoutes } from './timeline.js'
import { traceRoutes } from './traces.js'
import { trackerHookRoutes } from './tracker-hooks.js'
import { trackerFeaturePublicRoutes, trackerRoutes, trackerSourceRoutes } from './trackers.js'
import { trafficMapRoutes } from './traffic-map.js'
import { trashRoutes } from './trash.js'
import { treeRoutes } from './tree.js'
import { treePermissionsRoutes } from './tree-permissions.js'
import { twoFactorRoutes } from './two-factor.js'
import { usageLiveRoutes } from './usage-live.js'
import { userActivityRoutes } from './user-activity.js'
import { userGroupsRoutes } from './user-groups.js'
import { userScopesRoutes } from './user-scopes.js'
import { usersRoutes } from './users.js'
import { usersExportRoutes } from './users-export.js'
import { viewStreamRoutes } from './view-stream.js'
import { viewSubscriptionsRoutes } from './view-subscriptions.js'
import { virtualCollectionsRoutes } from './virtual-collections.js'
import { watchListRoutes } from './watch-list.js'
import { webhooksRoutes } from './webhooks.js'
import { buildWidgetScript, widgetRoutes } from './widget.js'
import { widgetsInternalRoutes } from './widgets-internal.js'
import { workflowsRoutes } from './workflows.js'
import { workspacesRoutes } from './workspaces.js'
import { writeToScreenAdminRoutes, writeToScreenBeaconRoutes } from './write-to-screen.js'
import { zapierRoutes } from './zapier.js'

export async function registerRoutes(app: FastifyInstance) {
  // Every /api/hub route (any plugin, Hub mode only): API keys need a Hub scope, connected apps
  // only read and plan, View-as never writes (services/hub/api/gate.ts). Before any registration.
  installHubCredentialGate(app)
  // A Nivaro Hub break-glass grantee may not turn borrowed admin into lasting admin: role, policy
  // and account-role writes refuse BREAK_GLASS_ACTIVE (services/break-glass-guard.ts).
  installBreakGlassWriteGuard(app)
  // #2759 — how long a cache-missing custom query / widget read takes, so a known-slow one can
  // offer "Run in background" (services/background-runs.ts).
  app.addHook('onResponse', noteReadDuration(app))
  // Maintenance mode's write freeze is NOT here any more: it is one root
  // preHandler (services/maintenance-freeze.ts, added in server.ts before any
  // route plugin) so it also covers GraphQL mutations, the legacy compat paths
  // and extension routes — siblings of this plugin that a hook here never saw.

  // Collection/field metadata is cached in-process (services/collections.ts) to
  // keep schema lookups off the hot path. Any successful write to a route that
  // can change that metadata drops the cache immediately, so edits are visible
  // on the next request instead of waiting out the TTL. One hook rather than a
  // call at every mutation site — no site can be missed.
  // (The route list and the read-only exemptions: isConfigWrite, services/config-live.ts.)
  // Definition rows (widgets, custom queries) are cached per id for renders
  // (#494); a write to their editors drops that cache the same way.
  const DEFINITION_ROUTES = /^\/api\/(widgets-internal|custom-queries)\b/
  // #1720 — writes that can change what someone may see ask every replica to re-check the
  // rooms open sockets hold (debounced). Kept narrow (H4): a write naming a person re-checks
  // that person; a channel change re-checks channel rooms only; an everyone-pass (roles,
  // policies, teams, scope dimensions, tree permissions, directory sync, retention,
  // offboarding) runs only for an administrator's write — a non-admin cannot make every
  // socket re-gate on demand.
  const ACCESS_USER_ROUTE = /^\/api\/(users|user-scopes|offboarding)\/([0-9a-f-]{36})\b/i
  const ACCESS_CHANNEL_MEMBER = /^\/api\/chat\/channels\/[^/]+\/members\/([0-9a-f-]{36})\b/i
  const ACCESS_CHANNEL_ROUTE = /^\/api\/chat\/channels\/[^/]+$/
  const ACCESS_ALL_ROUTE =
    /^\/api\/(roles|user-groups|scope-dimensions|tree-permissions|access-requests\/[^/]+\/resolve|users\/bulk|directory|retention|offboarding)\b/
  const ACCESS_READ_LIKE = /\/(impact|simulate|row-filter-impact|preview|coverage|dry-run)\b/
  app.addHook('onResponse', async (req, reply) => {
    if (req.method === 'GET' || reply.statusCode >= 400) return
    const path = req.url.split('?')[0]
    if (!ACCESS_READ_LIKE.test(path)) {
      const one = ACCESS_USER_ROUTE.exec(path)
      const member = ACCESS_CHANNEL_MEMBER.exec(path)
      if (one) requestAccessRecheck({ userIds: [one[2]] })
      // Someone taken off a channel: that person's rooms.
      else if (member && req.method === 'DELETE') requestAccessRecheck({ userIds: [member[1]] })
      // A channel made private, archived or re-roled: channel rooms only.
      else if (ACCESS_CHANNEL_ROUTE.test(path) && req.method !== 'POST')
        requestAccessRecheck({ roomPrefixes: CHANNEL_ROOM_PREFIXES })
      else if (ACCESS_ALL_ROUTE.test(path) && req.isAdmin) requestAccessRecheck({ all: true })
      // A person narrowing their own scopes (Profile) re-checks only their own sockets.
      else if (path.startsWith('/api/users/me/scopes') && req.user?.id)
        requestAccessRecheck({ userIds: [String(req.user.id)] })
    }
    if (DEFINITION_ROUTES.test(req.url) && !/\/(render|action|execute|run)\b/.test(req.url)) {
      bustDefinitionCache()
    }
    if (isConfigWrite(req)) {
      clearMetadataCache()
      bustSectionLockCache()
      // Live integrity checks compile field/layout config per collection — same
      // staleness rules as the metadata caches they read from.
      void import('../services/config-conformance.js').then((m) => m.bustCompiledChecks())
      bustPortalLinkCache()
      clearRowRuleCache()
      clearRelationLimitCache()
      clearPickerRuleCache()
      bustLayoutReferences()
      // Config hot-push (#268): tell open clients the schema/layout changed —
      // they re-resolve field-config/layout queries in place and show an
      // "updated" chip instead of serving a stale form until reload.
      // Tenant-scoped, and named by collection when the request names one (#1740).
      try {
        const surface = req.url.split('/')[2]?.split('?')[0] ?? 'config'
        announceConfigChanged(
          surface,
          collectionHint(req),
          (req as unknown as { nvrTenantId?: string }).nvrTenantId
        )
      } catch {
        /* broadcast is best-effort */
      }
    }
  })
  // #1925: a write that may change who reads which records tells open record
  // pages to re-check their own access (payload-free, coalesced).
  // rt2 #18: only the people the change can touch (a role's holders, the person named, the
  // requester's role) — services/permission-live.ts; the tenant when it cannot say.
  app.addHook('onResponse', async (req, reply) => {
    if (reply.statusCode >= 400) return
    const target = permissionTarget(req)
    if (target) void announcePermissionChange(target)
  })
  // rt4 #14/#18 — open config editors and shared dashboards hear that their object changed
  // (services/config-watch.ts: names the object before the write, pokes on 2xx).
  app.addHook('preHandler', configWatchPreHandler)
  app.addHook('onResponse', configWatchOnResponse)
  // The Online list shows each person's role, name and zones from their user row: a write that
  // may change them refreshes every open list (after each replica's short answer cache).
  app.addHook('onResponse', async (req, reply) => {
    if (reply.statusCode >= 400) return
    const ids = presenceIdentityChange(req)
    if (ids) schedulePresenceIdentityRefresh(ids)
  })

  await app.register(healthRoutes)
  await app.register(appInfoRoutes)
  await app.register(preflightRoutes)
  // #2789 — render peer: mounted only where RENDER_TOKEN is set (bearer-only).
  await app.register(internalRenderRoutes)
  // Nivaro Hub link: mounted only where HUB_TOKEN (≥32 chars) is set, never in cloud mode
  // (bearer-only; a Hub reads health figures, never records).
  await app.register(hubLinkRoutes, { prefix: '/hub-link' })
  // Hub phase 6 deployment link: mounted only on a Hub shared deployment (bearer-only).
  await app.register(hubDeploymentLinkRoutes, { prefix: '/hub-deployment' })
  // Hub capacity: GET /usage beside each link (same mount rules, same bearer).
  await app.register(hubDeploymentUsageRoutes, { prefix: '/hub-deployment' })
  await app.register(hubLinkUsageRoutes, { prefix: '/hub-link' })
  // Hub ops (issue rollup, files usage): read-only aggregates over the hub / deployment link.
  await app.register(hubOpsLinkRoutes, { prefix: '/hub-link' })
  await app.register(hubOpsDeploymentRoutes, { prefix: '/hub-deployment' })
  // Hub insight (usage counts under a privacy floor, dependency hosts): same mounts, same bearer.
  await app.register(hubInsightLinkRoutes, { prefix: '/hub-link' })
  await app.register(hubInsightDeploymentRoutes, { prefix: '/hub-deployment' })
  // Hub config promotion (snapshot / plan / apply / undo) over the hub / deployment link.
  await app.register(hubConfigLinkRoutes, { prefix: '/hub-link' })
  await app.register(hubConfigDeploymentRoutes, { prefix: '/hub-deployment' })
  // Hub incident status banner (plain text, bearer-only): beside each link.
  await app.register(hubLinkBannerRoutes, { prefix: '/hub-link' })
  await app.register(hubDeploymentBannerRoutes, { prefix: '/hub-deployment' })
  // Hub runbook "clear the app's caches" (moves the config number only, bearer-only).
  await app.register(hubLinkCacheRoutes, { prefix: '/hub-link' })
  await app.register(hubDeploymentCacheRoutes, { prefix: '/hub-deployment' })
  // Hub verification (smoke reads as the app's service identity, extension inventory).
  await app.register(hubVerifyLinkRoutes, { prefix: '/hub-link' })
  await app.register(hubVerifyDeploymentRoutes, { prefix: '/hub-deployment' })
  // Hub browser journeys: this app's own consent (needed on a Hub shared deployment).
  await app.register(hubJourneyConsentRoutes, { prefix: '/hub-journeys' })
  // Hub app cloning (enhancement 46): the structure export over the hub / deployment link.
  await app.register(hubLinkCloneRoutes, { prefix: '/hub-link' })
  await app.register(hubDeploymentCloneRoutes, { prefix: '/hub-deployment' })
  // Hub phase 6 file transfer (ticket-only): where the hub link is, or on a Hub shared deployment.
  await app.register(hubTransferRoutes, { prefix: '/hub-transfer' })
  // File source: mounted only where FILE_SOURCE_TOKEN is set (bearer-only) — lower environments
  // read the files a refresh did not copy from here (FILES_FALLBACK_URL on their side).
  await app.register(internalFileSourceRoutes)
  await app.register(traceRoutes)
  await app.register(configDiffRoutes)
  // Config changed here, not from promotion (services/config-drift).
  await app.register(configDriftRoutes)
  await app.register(environmentRoutes, { prefix: '/environments' })
  await app.register(envPresenceRoutes, { prefix: '/environments' })
  // Nivaro Hub (apps, environments, owners): registers nothing unless HUB=on (never in cloud).
  await app.register(hubRoutes, { prefix: '/hub' })
  // Standalone Hub look: the fleet strip's one read (GET /api/hub/strip).
  await app.register(hubStripRoutes, { prefix: '/hub' })
  await app.register(hubSigninAdminRoutes, { prefix: '/hub/signin' })
  await app.register(hubTemplateRoutes, { prefix: '/hub' })
  // Third-party providers (connections, resources, changes): Hub mode only.
  await app.register(hubProviderRoutes, { prefix: '/hub' })
  // Hub providers, Wave 2 (Task 13): outputs, bindings and notify routes.
  await app.register(hubProviderOutputRoutes, { prefix: '/hub' })
  // Hub fleet page, uptime + SLO, drift alerts, audit timeline (HUB=on only).
  await app.register(hubFleetRoutes, { prefix: '/hub' })
  // Hub incidents, on-call rotas + paging, status pages, post-mortems (HUB=on only).
  await app.register(hubIncidentRoutes, { prefix: '/hub' })
  // Hub runbooks (named operations buttons) + the incident copilot (HUB=on only).
  await app.register(hubRunbookRoutes, { prefix: '/hub' })
  // Hub as code: export the Hub's setup to Git, plan merge requests, apply from there (HUB=on only).
  await app.register(hubCodeRoutes, { prefix: '/hub' })
  // The public status page (token link, no sign-in; its own plugin; HUB=on only).
  await app.register(hubStatusPublicRoutes, { prefix: '/hub/status-page' })
  await app.register(hubOidcRoutes, { prefix: '/hub/oidc' })
  await app.register(hubAppLinkRoutes, { prefix: '/hub/app-link' })
  // Hub ops: cross-app issues, secret rotation helper, storage health (HUB=on only).
  await app.register(hubOpsRoutes, { prefix: '/hub' })
  // Hub insight: usage, dependency map, health score, weekly digest, Ask the Hub (HUB=on only).
  await app.register(hubInsightRoutes, { prefix: '/hub' })
  // Hub verification: post-deploy smoke checks, extension version manager (HUB=on only).
  await app.register(hubVerifyRoutes, { prefix: '/hub' })
  // Hub browser journeys: scripted UI walks after deploys and on a schedule (HUB=on only).
  await app.register(hubVerifyJourneyRoutes, { prefix: '/hub' })
  // Hub app lifecycle: cloning an app's structure, the retirement wizard.
  await app.register(hubLifecycleRoutes, { prefix: '/hub' })
  // Hub phase 7 (app side): GET /api/hub-switcher + readiness `hub-signin`; 404 without the link.
  await app.register(hubSwitcherRoutes)
  await app.register(releaseRunsRoutes, { prefix: '/release' })
  await app.register(runbookRoutes, { prefix: '/runbooks' })
  // Environment refresh copies whole databases between environments on one SQL Server — a
  // self-hosted operator tool, never mounted in cloud mode.
  if (!isMultiTenant()) await app.register(envRefreshRoutes, { prefix: '/env-refresh' })
  await app.register(qualityCheckRoutes, { prefix: '/quality-checks' })
  await app.register(integrationEventsRoutes, { prefix: '/integration-events' })
  await app.register(inboundMappingsRoutes, { prefix: '/inbound-mappings' })
  await app.register(inboundRoutes, { prefix: '/inbound' })
  await app.register(draftsRoutes, { prefix: '/drafts' })
  await app.register(lineageRoutes, { prefix: '/lineage' })
  await app.register(readinessRoutes, { prefix: '/readiness' })
  await app.register(overviewRoutes, { prefix: '/overview' })
  await app.register(aiExplainRoutes, { prefix: '/ai-explain' })
  await app.register(configConformanceRoutes, { prefix: '/config-conformance' })
  await app.register(configConformanceRecordRoutes, { prefix: '/config-conformance' })
  await app.register(announcementRoutes, { prefix: '/announcements' })
  await app.register(audiencePreviewRoutes, { prefix: '/audience-preview' })
  await app.register(environmentNoticeRoutes)
  await app.register(myJobsRoutes, { prefix: '/my-jobs' })
  await app.register(backgroundRunsRoutes, { prefix: '/background-runs' })
  await app.register(viewSubscriptionsRoutes, { prefix: '/view-subscriptions' })
  await app.register(coverageGapsRoutes)
  await app.register(inactiveUserLinkRoutes, { prefix: '/inactive-user-links' })
  // People → Responsibilities → Replace owner (admins): a person's owner-matrix seats.
  await app.register(ownerSeatRoutes, { prefix: '/owner-seats' })
  await app.register(orphanRoutes, { prefix: '/orphans' })
  await app.register(slowScreensRoutes, { prefix: '/slow-screens' })
  await app.register(delegationRoutes)
  // A manager's view of their direct reports (#1030–#1043): /delegation/team,
  // /delegation/:userId/remind, /access-requests/:id/vouch.
  await app.register(teamMiscRoutes)
  await app.register(myWorkRoutes)
  // Propose a change on a record locked after approval (idea 6, migration 527).
  await app.register(changeProposalRoutes, { prefix: '/change-proposals' })
  // "Changed after approval" badge on a record (round 7, item 21).
  await app.register(approvalChangeRoutes, { prefix: '/approval-changes' })
  // The admin Overview page (route `/`): figures, last-visit digest, layout + pins.
  await app.register(overviewPageRoutes, { prefix: '/overview' })
  await app.register(overviewTodayRoutes, { prefix: '/overview' })
  await app.register(roleChecklistRoutes)
  await app.register(dashboardFeedRoutes, { prefix: '/dashboard' })
  await app.register(accessRequestRoutes)
  await app.register(lastTouchRoutes)
  // Several small GETs in one round trip, each run as the caller (services/batch-get.ts).
  await app.register(batchGetRoutes)
  // Catalog related columns counted for everyone alike (`count_all`, army 11 a2 F3).
  await app.register(catalogRelatedRoutes)
  // What the record form shows about partner integrations (#609 #615 #616 #617).
  await app.register(recordIntegrationsRoutes)
  await app.register(partnerNeedsRoutes, { prefix: '/partner-needs' })
  // Idea 37: Integrations console → Ready to send (nightly partner-send preflight board).
  await app.register(readyToSendRoutes)
  await app.register(recordViewRoutes)
  // rt3 #14/#16/#17 — unseen changes before a move, record hover cards, file processing status.
  await app.register(recordGlanceRoutes)
  // rt5 — the watch list dock: pinned records, waiting on others, mentions & replies.
  await app.register(watchListRoutes, { prefix: '/watch-list' })
  // #3227 — role starter sidebar layouts (a person's own rides preferences.nav_layout)
  await app.register(navLayoutRoutes, { prefix: '/nav-layout' })
  // Realtime round 3 #24 — Live updates role defaults (a person's own rides preferences.live_mode)
  await app.register(livePreferenceRoutes, { prefix: '/live-preference' })
  // Collections page: collections an admin pins to the top for everyone
  await app.register(collectionPinRoutes, { prefix: '/collection-pins' })
  await app.register(revisionColumnSetRoutes, { prefix: '/revision-column-sets' })
  await app.register(meNotificationRoutes)
  await app.register(recordLinkRoutes)
  await app.register(fieldHistoryRoutes)
  await app.register(integrationHealthRoutes)
  await app.register(integrationObligationsRoutes)
  await app.register(integrationSignalsRoutes)
  await app.register(integrationPartnersRoutes)
  await app.register(authRoutes, { prefix: '/auth' })
  // Partner hosts: emailed sign-in code + password reset. Always mounted — partner hosts come from
  // each app's database (Partner workspaces → Hosts) — and every one of these routes
  // answers 404 off a (non-strict) partner host (routes/partner-auth.ts livePartnerHost).
  await app.register(partnerAuthRoutes, { prefix: '/auth' })
  // Partner workspaces: the partner API (answers only on a partner host; routes/partner/guard.ts)
  // and its administration (admins).
  await app.register(partnerApiRoutes, { prefix: '/partner' })
  await app.register(adminPartnerRoutes, { prefix: '/admin/partner' })
  await app.register(adminPartnerInsightsRoutes, { prefix: '/admin/partner' })
  await app.register(aiRoutes, { prefix: '/ai' })
  await app.register(aiQualityRoutes, { prefix: '/ai' })
  await app.register(aiCallLogRoutes, { prefix: '/ai' })
  await app.register(aiConversationRoutes, { prefix: '/ai/conversations' })
  await app.register(aiWatchRoutes, { prefix: '/ai/watches' })
  await app.register(aiPlanRoutes, { prefix: '/ai' })
  await app.register(aiTaskDoRoutes, { prefix: '/ai' })
  await app.register(aiFeatureRoutes, { prefix: '/ai' })
  await app.register(aiAskContextRoutes, { prefix: '/ai/ask' })
  await app.register(aiMemoryRoutes, { prefix: '/ai' })
  await app.register(aiDesignRoutes, { prefix: '/ai-design' })
  await app.register(aiFieldFillRoutes, { prefix: '/ai' })
  await app.register(aiDesignTextRoutes, { prefix: '/ai-design' })
  await app.register(activityRoutes, { prefix: '/activity' })
  // #10/#13 — activity search parse + the person page's "What they did".
  await app.register(activityInsightRoutes, { prefix: '/activity' })
  await app.register(activityTableRoutes, { prefix: '/activity' })
  // #11 — saved audit views (migration 517).
  await app.register(activityViewRoutes, { prefix: '/activity-views' })
  // #16/#17 — /activity/evidence, /activity-trail/*, /log-retention (paths spelled out)
  await app.register(activityTrailRoutes)
  await app.register(cronRoutes, { prefix: '/cron' })
  await app.register(jobRunRoutes, { prefix: '/job-runs' })
  await app.register(opsTaskRoutes, { prefix: '/ops-tasks' })
  await app.register(configSeedRoutes, { prefix: '/config-seeds' })
  await app.register(monitorRoutes, { prefix: '/monitors' })
  await app.register(integrationContractRoutes, { prefix: '/integration-contracts' })
  await app.register(rumRoutes, { prefix: '/rum' })
  // #2263 — browsers report a failed / downgraded live-update connection (Traffic Map)
  await app.register(connectionReportRoutes, { prefix: '/connection-reports' })
  await app.register(indexAdvisorRoutes, { prefix: '/index-advisor' })
  await app.register(dbTuningRoutes, { prefix: '/db-tuning' })
  await app.register(sqlChecksRoutes, { prefix: '/sql-checks' })
  await app.register(securityRoutes, { prefix: '/security' })
  await app.register(securitySelfRoutes, { prefix: '/security' })
  await app.register(configHealthRoutes, { prefix: '/config-health' })
  await app.register(configReviewRoutes, { prefix: '/config-review' })
  await app.register(legalHoldRoutes, { prefix: '/legal-holds' })
  await app.register(automationTestRoutes, { prefix: '/automation-tests' })
  await app.register(bulkRecipeRoutes, { prefix: '/bulk-recipes' })
  await app.register(findReplaceRoutes, { prefix: '/find-replace' })
  await app.register(customActionRoutes, { prefix: '/custom-actions' })
  await app.register(offboardingRoutes, { prefix: '/offboarding' })
  await app.register(mailTemplateRoutes, { prefix: '/mail-templates' })
  await app.register(mailTypeRoutes, { prefix: '/mail-types' })
  await app.register(opsCalendarRoutes, { prefix: '/ops-calendar' })
  await app.register(setupRoutes, { prefix: '/setup' })
  await app.register(configSearchRoutes, { prefix: '/config-search' })
  await app.register(mailLogRoutes, { prefix: '/mail-log' })
  await app.register(deliveryAnalyticsRoutes, { prefix: '/delivery-analytics' })
  await app.register(notificationBenchRoutes, { prefix: '/notification-bench' })
  await app.register(notificationTemplateRoutes, { prefix: '/notification-templates' })
  await app.register(mailLogReadRoutes, { prefix: '/mail-log' })
  await app.register(mailSuppressionRoutes, { prefix: '/mail-suppressions' })
  await app.register(sequenceRoutes, { prefix: '/sequences' })
  await app.register(sqlScratchpadRoutes, { prefix: '/sql-scratchpad' })
  await app.register(collectionSnapshotRoutes, { prefix: '/collection-snapshots' })
  await app.register(exportPresetRoutes, { prefix: '/export-presets' })
  // Background exports: status + cancel (services/export-runs.ts).
  await app.register(exportRunsRoutes, { prefix: '/export-runs' })
  await app.register(recordMergeRoutes, { prefix: '/record-merge' })
  await app.register(realtimeRoutes, { prefix: '/realtime' })
  // rt8 #25 — "This reaches 34 open forms, 12 people right now" (administrators).
  await app.register(configReachRoutes, { prefix: '/realtime' })
  // #2937 — sign-in only: is this tab on an old build (reload old tabs when idle).
  await app.register(realtimeBuildRoutes, { prefix: '/realtime' })
  // Realtime ideas 14/15 — missed-update beacons (signed in) + their report (admin).
  await app.register(realtimeTrustRoutes, { prefix: '/realtime' })
  // rt5 — admin team board (who is on which record now) + write-to-screen times (admin) and
  // their beacon (signed in, under /rum so it rides the RUM telemetry rules).
  await app.register(teamBoardRoutes, { prefix: '/realtime' })
  await app.register(writeToScreenAdminRoutes, { prefix: '/realtime' })
  await app.register(writeToScreenBeaconRoutes, { prefix: '/rum' })
  // #2463 / #2477 / #2478 / #2760 — realtime verification tooling (admin).
  await app.register(realtimeVerifyRoutes, { prefix: '/realtime' })
  // Outside-write watcher setting + what it caught (admin).
  await app.register(realtimeOutsideWritesRoutes, { prefix: '/realtime' })
  // #2475 — the SharedWorker script (no sign-in: code, not data); apart from the admin routes.
  await app.register(realtimeWorkerRoutes, { prefix: '/realtime' })
  await app.register(trafficMapRoutes, { prefix: '/traffic-map' })
  await app.register(recordViewersRoutes, { prefix: '/presence' })
  await app.register(geocodeRoutes)
  await app.register(recordMetaRoutes)
  // Chaos engineering (#333 → #2827) — always registered; services/chaos/gate.ts refuses with
  // a reason in cloud mode and on an unflagged production box.
  await app.register(chaosRoutes, { prefix: '/chaos' })
  await app.register(chaosOpsRoutes, { prefix: '/chaos' }) // #2862 #2847 #2829 #2861
  await app.register(chaosFredisRoutes, { prefix: '/chaos' }) // #2832 #2833 #2838 checks
  await app.register(chaosReportRoutes, { prefix: '/chaos' })
  await app.register(chaosGamedayRoutes, { prefix: '/chaos' })
  await app.register(chaosPresetRoutes, { prefix: '/chaos/presets' }) // #2855
  await app.register(chaosWhatIfRoutes, { prefix: '/chaos/what-if' }) // #2860
  await app.register(collectionsRoutes, { prefix: '/collections' })
  await app.register(stagedImportRoutes, { prefix: '/staged-imports' })
  await app.register(chatRoutes, { prefix: '/chat' })
  // Token-authenticated (the push notification's own reply token).
  await app.register(chatPushReplyRoutes, { prefix: '/chat-push' })
  await app.register(chatAdminRoutes, { prefix: '/chat/admin' })
  await app.register(chatHuddleRoutes, { prefix: '/chat/huddle' })
  await app.register(chatHuddleSfuRoutes, { prefix: '/chat/huddle' })
  // #2844/#2860 — calls (people picker) and scheduled huddles, same prefix.
  await app.register(chatHuddleCallRoutes, { prefix: '/chat/huddle' })
  await app.register(dataModelRoutes, { prefix: '/data-model' })
  // Same prefix, auth-only: the read-only relation lookup every record form needs
  await app.register(dataModelReadRoutes, { prefix: '/data-model' })
  await app.register(extensionsRoutes, { prefix: '/extensions' })
  await app.register(itemsRoutes, { prefix: '/items' })
  await app.register(accessExplainRoutes)
  await app.register(accessInsightRoutes)
  await app.register(accessSummaryRoutes)
  await app.register(pickerNarrowingRoutes)
  await app.register(accessAuditsRoutes, { prefix: '/access-audits' })
  await app.register(settingsRoutes, { prefix: '/settings' })
  await app.register(usersRoutes, { prefix: '/users' })
  // People CSV with chosen columns (admins): /users/export/columns + /users/export.
  await app.register(usersExportRoutes, { prefix: '/users' })
  await app.register(personSummaryRoutes, { prefix: '/users' })
  await app.register(teamUserRoutes, { prefix: '/users' })
  await app.register(aiMemoryAdminRoutes, { prefix: '/users' })
  // Partner chat: "Visible to <partners>" per admin (GET|PUT /users/:id/partner-visibility).
  await app.register(partnerVisibilityRoutes, { prefix: '/users' })
  await app.register(directoryRoutes, { prefix: '/directory' })
  // Connected mailboxes (migration 601): admin, own session only; off in Nivaro Cloud.
  await app.register(mailboxRoutes, { prefix: '/mailboxes' })
  // Inbound mail (migration 608): Delivery hub → Inbound.
  await app.register(inboundMailRoutes, { prefix: '/inbound-mail' })
  await app.register(revisionsRoutes, { prefix: '/revisions' })
  await app.register(changesRoutes, { prefix: '/changes' })
  await app.register(bulkPreflightRoutes, { prefix: '/bulk-preflight' })
  await app.register(rolesRoutes, { prefix: '/roles' })
  await app.register(filesRoutes, { prefix: '/files' })
  await app.register(fileDownloadsRoutes, { prefix: '/file-downloads' })
  await app.register(helpVideosRoutes, { prefix: '/help-videos' })
  // Settings + render queue (admin); static paths beside helpVideosRoutes' /:id.
  await app.register(helpVideoAdminRoutes, { prefix: '/help-videos' })
  // Stream / captions / poster: no authenticate hook — a signed ?st= ticket
  // authorises them, since <video>/<track>/<img> cannot send a bearer token.
  await app.register(helpVideoMediaRoutes, { prefix: '/help-videos' })
  await app.register(ideasRoutes, { prefix: '/ideas' })
  await app.register(flowsRoutes, { prefix: '/flows' })
  await app.register(webhookFlowRoute, { prefix: '/flows' })
  // Static /flows/registered-* routes — no extra prefix; registerRoutes is
  // already mounted at /api. Static routes win over flows/:id param matching.
  await app.register(flowRegistryRoutes)
  await app.register(mailRoutes, { prefix: '/mail' })
  await app.register(notificationsRoutes, { prefix: '/notifications' })
  // #3077 role defaults (admin) + the caller's own extras (#3077/#3078/#3079).
  await app.register(notificationRoleDefaultsRoutes, { prefix: '/notifications/role-defaults' })
  await app.register(notificationSelfRoutes, { prefix: '/notifications' })
  await app.register(pipelinesRoutes, { prefix: '/pipelines' })
  app.get('/presence.js', async (_req, reply) => {
    const row = await db('nivaro_settings')
      .first('presence_ping_interval')
      .catch(() => null)
    const pingInterval = row?.presence_ping_interval ?? 10_000
    reply
      .header('Content-Type', 'application/javascript; charset=utf-8')
      .header('Cache-Control', 'no-cache, must-revalidate')
    return reply.send(buildScript(pingInterval))
  })
  await app.register(presenceAdminRoutes, { prefix: '/presence' })
  await app.register(presenceOnlineRoutes, { prefix: '/presence' })
  await app.register(externalApisRoutes, { prefix: '/external-apis' })
  await app.register(externalApiObservabilityRoutes, { prefix: '/external-apis' })
  await app.register(payloadTemplateRoutes, { prefix: '/payload-templates' })
  await app.register(webhooksRoutes, { prefix: '/webhooks' })
  await app.register(searchRoutes, { prefix: '/search' })
  await app.register(searchAnalyticsRoutes, { prefix: '/search-analytics' })
  await app.register(commentsRoutes, { prefix: '/comments' })
  await app.register(customQueriesRoutes, { prefix: '/custom-queries' })
  await app.register(userScopesRoutes)
  await app.register(schemaSnapshotRoutes, { prefix: '/schema-snapshot' })
  await app.register(blackoutDatesRoutes, { prefix: '/blackout-dates' })
  await app.register(rulesRoutes, { prefix: '/rules' })
  await app.register(fieldRulesRoutes, { prefix: '/field-rules' })
  await app.register(fieldDefaultsRoutes, { prefix: '/field-defaults' })
  await app.register(duplicateRoutes, { prefix: '/duplicates' })
  await app.register(copyRulesRoutes, { prefix: '/copy-rules' })
  await app.register(pinnedRoutes, { prefix: '/pinned' })
  await app.register(dashboardsRoutes, { prefix: '/dashboards' })
  await app.register(reportsRoutes, { prefix: '/reports' })
  await app.register(throughputRoutes, { prefix: '/reports' })
  await app.register(presetsRoutes, { prefix: '/presets' })
  await app.register(workspacesRoutes, { prefix: '/workspaces' })
  await app.register(schemaRoutes)
  await app.register(submissionFormsRoutes, { prefix: '/submission-forms' })
  await app.register(fieldWatchesRoutes, { prefix: '/field-watches' })
  await app.register(notificationSubscriptionsRoutes, { prefix: '/notification-subscriptions' })
  await app.register(importsRoutes, { prefix: '/imports' })
  await app.register(importTemplatesRoutes, { prefix: '/import-templates' })
  await app.register(slaRoutes, { prefix: '/sla' })
  await app.register(alertsRoutes, { prefix: '/alerts' })
  await app.register(metricAlertsRoutes, { prefix: '/metric-alerts' })
  await app.register(analyticsRoutes, { prefix: '/analytics' })
  await app.register(treeRoutes)
  await app.register(treePermissionsRoutes)
  await app.register(atRiskRoutes, { prefix: '/at-risk' })
  await app.register(retentionRoutes, { prefix: '/retention' })
  // Issue tracker sync: self-hosted, and per app on a Hub shared deployment (each app's own
  // connections, switch and webhook, routed by the app's host) — never mounted in Nivaro Cloud.
  if (!isNivaroCloud()) {
    await app.register(trackerFeaturePublicRoutes, { prefix: '/trackers' })
    await app.register(trackerRoutes, { prefix: '/trackers' })
    // Create / link from a source: admins, and create_roles members for tickets and records.
    await app.register(trackerSourceRoutes, { prefix: '/trackers' })
    // GitLab webhook: no session, secret header checked by the route; 1 MB body.
    await app.register(trackerHookRoutes, { prefix: '/tracker-hooks' })
  }
  await app.register(backupsRoutes, { prefix: '/backups' })
  await app.register(promotionRoutes, { prefix: '/promotion' })
  await app.register(scheduledReportsRoutes, { prefix: '/scheduled-reports' })
  await app.register(timelineRoutes, { prefix: '/timeline' })
  await app.register(shareLinksRoutes, { prefix: '/share-links' })
  await app.register(blueprintsRoutes, { prefix: '/blueprints' })
  await app.register(recordGraphRoutes, { prefix: '/record-graph' })
  await app.register(pushRoutes, { prefix: '/push' })
  await app.register(trashRoutes, { prefix: '/trash' })
  await app.register(mergeRoutes, { prefix: '/merge' })
  await app.register(dashboardLinkRoutes, { prefix: '/dashboard-links' })
  await app.register(journeyRoutes, { prefix: '/journeys' })
  await app.register(sendViewRoutes, { prefix: '/send-view' })
  await app.register(sessionRecordingRoutes, { prefix: '/session-recordings' })
  // Clips / library / shares of recordings — full paths, no prefix (#1366).
  await app.register(sessionReplayClipRoutes)
  await app.register(sessionReplayShareRoutes)
  // #1374 / #1372 — search over the replay index (/search, /search/keys)
  await app.register(sessionReplaySearchRoutes, { prefix: '/session-recordings' })
  // #1364 / #1388 — heatmaps and frustration scores folded from recordings
  await app.register(sessionReplayInsightRoutes, { prefix: '/session-replay-insights' })
  // #1363 timestamped notes on a recording (admin-only, own file beside the recordings routes)
  await app.register(sessionReplayNotesRoutes, { prefix: '/session-recordings' })
  // #1375 export a recording as a self-contained HTML replay or a WebM (background job)
  await app.register(sessionReplayExportRoutes, { prefix: '/session-recordings' })
  // #1393 a Playwright spec (golden-path recorder steps) from a stretch of a recording
  await app.register(sessionReplaySpecRoutes, { prefix: '/session-recordings' })
  await app.register(reportStudioRoutes, { prefix: '/report-studio' })
  await app.register(bulkActionsRoutes)
  await app.register(itemActionsRoutes)
  await app.register(extensionRegistryRoutes)
  await app.register(hierarchyRoutes)
  await app.register(attributesRoutes)
  await app.register(contentExportRoutes, { prefix: '/content-export' })
  await app.register(draftPublishRoutes, { prefix: '/draft-publish' })
  await app.register(scheduledChangesRoutes, { prefix: '/scheduled-changes' })
  await app.register(fieldConfigRoutes, { prefix: '/field-config' })
  await app.register(fieldGroupsRoutes, { prefix: '/field-groups' })
  await app.register(collectionLayoutsRoutes, { prefix: '/collection-layouts' })
  await app.register(layoutUsageRoutes, { prefix: '/layout-usage' })
  // #2726: picker search gaps (zero-result picker searches per placement).
  await app.register(pickerMissRoutes, { prefix: '/layout-usage' })
  // #2593 / #2609 / #2613 — promote one layout, change requests, dependencies.
  await app.register(layoutPromoteRoutes, { prefix: '/collection-layouts' })
  await app.register(layoutChangeRequestRoutes, { prefix: '/layout-change-requests' })
  await app.register(layoutDependencyRoutes, { prefix: '/collection-layouts' })
  // #2596: GET /collection-layouts/why (static path beside the layouts routes' /:id).
  await app.register(layoutWhyRoutes, { prefix: '/collection-layouts' })
  // #3216–#3218: form state, form image and stored-layout lint (the MCP form tools).
  await app.register(formToolsRoutes, { prefix: '/collection-layouts' })
  await app.register(layoutCollabRoutes, { prefix: '/layout-collab' })
  await app.register(formPreviewPublicRoutes, { prefix: '/form-preview' })
  await app.register(layoutInspectRoutes, { prefix: '/layout-inspect' })
  await app.register(layoutTestingRoutes, { prefix: '/collection-layouts' })
  // #2614: A/B layouts.
  await app.register(layoutAbRoutes, { prefix: '/collection-layouts' })
  await app.register(virtualCollectionsRoutes, { prefix: '/virtual-collections' })
  await app.register(recordTemplatesRoutes, { prefix: '/record-templates' })
  await app.register(collectionPresetsRoutes, { prefix: '/collection-presets' })
  await app.register(fieldTranslationsRoutes, { prefix: '/field-translations' })
  await app.register(subRowsRoutes, { prefix: '/sub-rows' })
  // Idea 4: move a record's ticked lines to a new record (browser_config.line_split).
  await app.register(recordSplitRoutes, { prefix: '/record-split' })
  await app.register(addendumsRoutes, { prefix: '/addendums' })
  await app.register(tasksRoutes, { prefix: '/tasks' })
  await app.register(supportRoutes, { prefix: '/support' })
  await app.register(remindersRoutes, { prefix: '/reminders' })
  await app.register(opsDbRoutes, { prefix: '/ops-db' })
  // Database → Connections: who holds a connection right now, every process (admin).
  await app.register(poolHoldersRoutes, { prefix: '/ops-db/pool-holders' })
  await app.register(telemetryRoutes, { prefix: '/telemetry' })
  // Daily operations report (Health → Daily report): admin only.
  await app.register(opsReportRoutes, { prefix: '/ops-reports' })
  await app.register(infrastructureRoutes, { prefix: '/infrastructure' })
  await app.register(opsRuntimeRoutes, { prefix: '/ops-runtime' })
  // Cache switches as configuration (Database → Caches); also starts their 15 s re-read.
  await app.register(cacheConfigRoutes, { prefix: '/cache-config' })
  await app.register(exportLimitsRoutes, { prefix: '/export-limits' })
  await app.register(opsLogsRoutes, { prefix: '/ops-logs' })
  // #19 / #20 — request stories + error clusters (admin).
  await app.register(opsReadableRoutes, { prefix: '/ops' })
  await app.register(opsAssistantRoutes, { prefix: '/ops-assistant' })
  await app.register(commandCenterRoutes, { prefix: '/command-center' })
  await app.register(commandCenterTimeRoutes, { prefix: '/command-center' })
  await app.register(commandCenterPlaceRoutes, { prefix: '/command-center' })
  await app.register(commandCenterWorkRoutes, { prefix: '/command-center' })
  await app.register(commandCenterShellRoutes, { prefix: '/command-center' })
  await app.register(featureFlagRoutes)
  await app.register(eventsStreamRoutes, { prefix: '/events' })
  // #1680 — the event stream narrowed to one saved view, judged as the caller.
  await app.register(viewStreamRoutes, { prefix: '/events/views' })
  await app.register(apiKeyUsageRoutes, { prefix: '/api-keys' })
  await app.register(opsRedisRoutes, { prefix: '/ops-redis' })
  await app.register(cronTimelineRoutes, { prefix: '/cron-timeline' })
  await app.register(referencedByRoutes, { prefix: '/referenced-by' })
  await app.register(userGroupsRoutes, { prefix: '/user-groups' })
  await app.register(geocodeBackfillRoutes, { prefix: '/geocode' })
  await app.register(extensionEventRoutes, { prefix: '/extension-events' })
  await app.register(geocodeSuggestRoutes)
  await app.register(testDataRoutes)
  await app.register(dossierRoutes, { prefix: '/dossier' })
  await app.register(changeSetsRoutes, { prefix: '/change-sets' })
  await app.register(collectionDesignerRoutes, { prefix: '/data-model/designer' })
  await app.register(recordPromotionRoutes, { prefix: '/record-promotion' })
  await app.register(provenanceTraceRoutes)
  await app.register(ssoProviderRoutes, { prefix: '/sso-providers' })
  await app.register(procedureRoutes, { prefix: '/procedures' })
  await app.register(specialPermissionRoutes, { prefix: '/special-permissions' })
  await app.register(profileFieldsRoutes, { prefix: '/profile-fields' })
  await app.register(approvalsRoutes, { prefix: '/approvals' })
  await app.register(queuesRoutes, { prefix: '/queues' })
  await app.register(itemLocksRoutes, { prefix: '/item-locks' })
  // No auth hook — callbacks are HMAC-token-authenticated and must be reachable from Teams/Slack
  await app.register(messageActionsRoutes, { prefix: '/message-actions' })
  // No auth hook — the Bot Connector JWT is verified inside; /connect reads the session itself
  await app.register(teamsBotRoutes, { prefix: '/teams' })
  await app.register(userActivityRoutes, { prefix: '/user-activity' })
  await app.register(globalSearchRoutes, { prefix: '/global-search' })
  // GET /global-search/why — admin-only "why can't they find it?" (search item 25).
  await app.register(globalSearchWhyRoutes, { prefix: '/global-search' })
  // GET /global-search/config — config search in plain words (search item 24).
  await app.register(configPlainSearchRoutes, { prefix: '/global-search' })
  await app.register(savedViewsRoutes, { prefix: '/saved-views' })
  await app.register(apiAnalyticsRoutes, { prefix: '/api-analytics' })
  await app.register(partnerDependencyRoutes, { prefix: '/partner-dependencies' })
  await app.register(dataQualityRoutes, { prefix: '/data-quality' })
  await app.register(issuesRoutes, { prefix: '/issues' })
  await app.register(devToolsRoutes, { prefix: '/dev-tools' })
  await app.register(persistedQueriesRoutes, { prefix: '/persisted-queries' })
  await app.register(streamRoutes)
  await app.register(deadLettersRoutes, { prefix: '/dead-letters' })
  await app.register(pagesRoutes, { prefix: '/pages' })
  await app.register(semanticSearchRoutes, { prefix: '/search' })
  await app.register(twoFactorRoutes, { prefix: '/two-factor' })
  await app.register(apiKeysRoutes, { prefix: '/api-keys' })
  await app.register(scimRoutes, { prefix: '/scim/v2' })
  await app.register(pdfTemplatesRoutes, { prefix: '/pdf-templates' })
  await app.register(pickerExclusionRoutes, { prefix: '/picker-exclusions' })
  // rt6 — status badges in pickers + soft locks on list cells being edited in place.
  await app.register(pickerBadgeRoutes, { prefix: '/picker-badges' })
  await app.register(cellLockRoutes, { prefix: '/cell-locks' })
  await app.register(erpSubmissionsRoutes, { prefix: '/erp-submissions' })
  await app.register(syncJobsRoutes, { prefix: '/sync-jobs' })
  await app.register(workflowsRoutes, { prefix: '/workflows' })
  await app.register(crossTriggersRoutes, { prefix: '/cross-triggers' })
  await app.register(aiSettingsRoutes, { prefix: '/ai-settings' })
  await app.register(aiKnowledgeRoutes, { prefix: '/ai-knowledge' })
  await app.register(zapierRoutes, { prefix: '/zapier' })
  // Hosted MCP server (Streamable HTTP) + the person's connected AI apps (OAuth grants).
  await app.register(mcpRoutes)
  await app.register(mcpConsoleRoutes, { prefix: '/mcp-console' })
  // #2464 / #2465 — the instance's own MCP tools (extension + named query/flow tools).
  await app.register(mcpToolRoutes, { prefix: '/mcp-tools' })
  await app.register(oauthConnectionRoutes)
  // Signed-in phones (device grants): list + sign out, own and admin.
  await app.register(deviceRoutes)
  // Realtime round 9 — live usage figures (admin) for a hosting layer's plan meter.
  await app.register(usageLiveRoutes)
  await app.register(signInTroubleshooterRoutes)
  await app.register(mcpConnectionRoutes, { prefix: '/mcp-connections' })
  // #3205 / #3214 connection limits + tool kits, #3206 composite tool suggestions,
  // #3215 tool contract tests.
  await app.register(mcpScopeRoutes, { prefix: '/mcp-connections' })
  await app.register(mcpSuggestionRoutes, { prefix: '/mcp-tools' })
  await app.register(mcpContractTestRoutes, { prefix: '/mcp-console/tests' })
  // Agents working with people (#3210, #3220)
  await app.register(agentTriggerRoutes, { prefix: '/agent-triggers' })
  await app.register(agentQuestionRoutes, { prefix: '/agent-questions' })
  // #3219 — roll back a connection's changes (same prefix: OAUTH_NO_WRITE covers it).
  await app.register(mcpRollbackRoutes, { prefix: '/mcp-connections' })
  // #3209 — schema change proposals (agents propose, administrators apply).
  await app.register(schemaProposalRoutes, { prefix: '/schema-proposals' })
  await app.register(widgetRoutes, { prefix: '/widget' })
  await app.register(widgetsInternalRoutes, { prefix: '/widgets-internal' })
  // Root-level alias for clean external embeds: <script src="https://host/api/widget.js">
  app.get('/widget.js', async (_req, reply) => {
    reply
      .header('Content-Type', 'application/javascript; charset=utf-8')
      .header('Cache-Control', 'public, max-age=3600')
    return reply.send(buildWidgetScript())
  })
}
