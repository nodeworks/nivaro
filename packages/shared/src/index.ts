export type { ActivityEntryProps } from './components/ActivityEntry'
export { ActivityEntry, ActivityFeed, useActivityLabels } from './components/ActivityEntry'
export { AgentBadge } from './components/AgentBadge'
export { AgentPresenceChip } from './components/AgentPresenceChip'
export * from './components/AnnouncementBanner'
export { ApiUpdateBanner } from './components/ApiUpdateBanner'
export * from './components/AudienceConfirmPanel'
export { AutolinkedText } from './components/AutolinkedText'
export {
  PermissionSummaryBody,
  PermissionSummaryCard,
  type PermissionSummaryData,
  usePermissionSummary
} from './components/access/PermissionSummary'
export type { FeedSourceInput } from './components/activity/RecordActivityStream'
export { RecordActivityStream } from './components/activity/RecordActivityStream'
export {
  type ActivityDrillTarget,
  ActivityEntryDetail,
  EntryStepper
} from './components/activity-table/ActivityEntryDetail'
export {
  ActivityTable,
  type ActivityTableProps
} from './components/activity-table/ActivityTable'
export { ActionLabel, WhenText, WhoCell } from './components/activity-table/parts'
export type {
  ActivityEntryDetailData,
  ActivityFacets,
  ActivityRequestRef,
  ActivityTablePage,
  ActivityTableRow
} from './components/activity-table/types'
export { AiAnalyticsView } from './components/ai/AiAnalyticsView'
export { AiFeedbackButtons } from './components/ai/AiFeedbackButtons'
export { AiHistorySwitch, useAiHistoryOff } from './components/ai/AiHistorySwitch'
export { AiKnowledgeView } from './components/ai/AiKnowledgeView'
export {
  AiMarkdown,
  type AiMarkdownBlock,
  type ChartPointHandler,
  parseAiMarkdown
} from './components/ai/AiMarkdown'
export {
  type AiMemorySuggestion,
  AiMemorySuggestions
} from './components/ai/AiMemorySuggestions'
export {
  type AiPlan,
  AiPlanCard,
  type AiPlanImpact,
  type AiPlanStatus,
  type AiPlanStep,
  type AiPlanStepState,
  type AiPlanSubscribe
} from './components/ai/AiPlanCard'
export { type AiPlanChangeRow, AiPlanChanges } from './components/ai/AiPlanChanges'
export { AiPlansView } from './components/ai/AiPlansView'
export {
  AiPlanUndo,
  type AiUndoRun,
  type AiUndoStep
} from './components/ai/AiPlanUndo'
export { AiStepList } from './components/ai/AiStepList'
export { AskPanel } from './components/ai/AskPanel'
export {
  type AnswerFormat,
  type AnswerRows,
  cellNumber,
  chartOf,
  formatsFor,
  listOf,
  rowsOfBlock
} from './components/ai/answer-formats'
export {
  ASK_OPEN_EVENT,
  ASK_RECORD_MIME,
  AskContextProvider,
  type AskPageContext,
  type AskRecordRef,
  openAskPanel,
  useAskHost,
  useAskRecordDrag,
  usePublishAskContext
} from './components/ai/ask-context'
export { DataGuideCard } from './components/ai/DataGuideCard'
export { type ExplainAnswer, ExplainButton, ExplainCard } from './components/ai/ExplainButton'
export { GlossaryLabel, GlossaryMark } from './components/ai/GlossaryText'
export {
  TaskDoButton,
  TaskDoPanel,
  type TaskDoPlan,
  type TaskDoTask,
  taskDoAllowed,
  useTaskDoAvailable
} from './components/ai/TaskDo'
export { AlertManagerView, type AlertManagerViewProps } from './components/alerts/AlertManagerView'
export {
  AlertRuleDrawer,
  AnomalyRuleDrawer
} from './components/alerts/drawers'
export type {
  AnomalyDefinition,
  AnomalyLogEntry,
  AnomalyRule,
  MetricAlertLogEntry,
  MetricAlertRule,
  MetricAlertSubscription,
  MetricDefinition
} from './components/alerts/types'
export { BackgroundRunOffer } from './components/BackgroundRunOffer'
export type { BaseMapBubble, BaseMapPin } from './components/BaseMap'
export { BaseMap } from './components/BaseMap'
export * from './components/BroadcastView'
export type {
  AvailableBulkAction,
  BulkRunResult,
  BulkTarget
} from './components/bulk/BulkActionButtons'
export {
  BulkActionButtons,
  bulkActionEnabled,
  mergeBulkActions,
  useAvailableBulkActions,
  useBuiltinGate
} from './components/bulk/BulkActionButtons'
export { BulkRowMark } from './components/bulk/BulkRowMark'
export {
  BulkSelectionNotices,
  type OpenInput as BulkOpenInput,
  SelectionFigures
} from './components/bulk/BulkSelectionNotices'
export type { PushItemAction, PushRunOutcome } from './components/bulk/PushBulkButtons'
export { PushBulkButtons, PushResultList } from './components/bulk/PushBulkButtons'
export type { CacheInfo, CustomQueryEnvelope } from './components/CacheStamp'
export { CacheStamp, cacheStampTip, LiveCacheStamp } from './components/CacheStamp'
export { CellCopyLayer } from './components/CellCopyLayer'
export {
  CLIENT_CHAOS_SHORTCUT,
  ClientChaosToolbar,
  type ClientChaosToolbarProps,
  clientChaosSummary,
  openClientChaosToolbar
} from './components/ClientChaosToolbar'
export type {
  CollectionBrowserColumn,
  CollectionBrowserViewProps,
  RowMenuHostAction
} from './components/CollectionBrowserView'
export { CollectionBrowserView, invalidateCbvRowQueries } from './components/CollectionBrowserView'
export { CollectionImportBanner } from './components/CollectionImportBanner'
export { ConfigChangeStrip } from './components/ConfigChangeStrip'
export {
  ConfigHistory,
  ConfigHistoryButton,
  type ConfigHistoryEntry,
  configHistoryLine
} from './components/ConfigHistory'
export {
  type ConfigReachAnswer,
  ConfigReachNote,
  configReachText
} from './components/ConfigReachNote'
export {
  ChangeImpactStrip,
  ConfigReadBack,
  FieldSourceBody,
  FieldSourceInfo
} from './components/ConfigReadBack'
export { ConfigTheirsPanel } from './components/ConfigTheirsPanel'
export * from './components/ConformanceView'
export { CopyAsButton } from './components/CopyAsButton'
export { CronBuilder, describeCron } from './components/CronBuilder'
export type { CustomStatus } from './components/CustomStatusEditor'
export {
  activeCustomStatus,
  CustomStatusEditor,
  formatStatusExpiry
} from './components/CustomStatusEditor'
export {
  ChangeProposalsPanel,
  ProposeChangeButton,
  ProposeChangeDialog,
  useRecordProposals
} from './components/change-proposals'
export { DeclareIncidentButton } from './components/chaos/DeclareIncidentButton'
export {
  ARMED_FAULTS_KEY,
  type ArmedFaultsState,
  DrillBanner,
  type DrillBannerProps,
  drillCountdown,
  type PublicArmedFault,
  useArmedFaults,
  useDrillBannerShowing
} from './components/chaos/DrillBanner'
export {
  DRILL_WINDOWS_KEY,
  DrillTag,
  type DrillWindow,
  drillAt,
  useDrillWindows
} from './components/chaos/DrillTag'
export {
  ACTIVE_GAMEDAYS_KEY,
  type ActiveGameday,
  GameDayStrip,
  useActiveGamedays
} from './components/chaos/GameDayStrip'
export type { CumulativeFlowData } from './components/charts/CumulativeFlowChart'
export { CumulativeFlowChart } from './components/charts/CumulativeFlowChart'
export { ChatAnalyticsView } from './components/chat/ChatAnalyticsView'
export {
  ChatAppearAwayRow,
  ChatChannelBrowser,
  ChatChannelSettings,
  ChatPanel,
  ChatProvider,
  type ChatProviderProps,
  ChatRoomList,
  ChatRoomView,
  ChatSideView,
  type ChatTheme,
  isChatPanelPinned
} from './components/chat/ChatPanel'
export * from './components/chat/chat-core'
export { canOpenChatRoom, openChatRoom, registerRoomOpener } from './components/chat/chat-core'
export { HuddleCallLayer, huddleCallLayerMounted } from './components/chat/huddle/HuddleCallLayer'
export {
  holdNotification,
  huddleHolds,
  releaseHeld
} from './components/chat/huddle/huddle-hold'
// Partner chat (rooms shared with outside organisations): badge, words, profile switch.
export { OutsideRoomBadge } from './components/chat/OutsideRoomBadge'
export {
  outsideBadgeText,
  outsideReadOnlyText,
  turnOnVisibilityText
} from './components/chat/outside-room'
export {
  CLIENT_CHAOS_STATUS_KEY,
  type ClientChaosGate,
  type ClientChaosUser,
  useClientChaos,
  useClientChaosGate,
  usePretendDownVersion
} from './components/client-chaos-gate'
export { HostLink } from './components/collections-directory/CollectionRow'
export {
  CollectionsDirectory,
  type CollectionsDirectoryProps
} from './components/collections-directory/CollectionsDirectory'
export {
  favoriteCollectionsOf,
  recordCollectionOpen,
  useNavFavoriteCollections
} from './components/collections-directory/directory-data'
export {
  label as collectionLabel,
  matchesFilter as collectionMatchesFilter
} from './components/collections-directory/page-model'
export type {
  CollectionFavorites,
  CollectionStat as DirectoryCollectionStat,
  CollectionsDirectoryAdminTools,
  DirectoryCollection,
  ExtraSectionSpec as DirectoryExtraSection,
  FolderOption as DirectoryFolder,
  RowMenuLink as DirectoryRowMenuLink
} from './components/collections-directory/types'
export { CommandCenterView } from './components/command-center/CommandCenterView'
export * from './components/DataTable'
// rt5 #15 — "You're covering for Jane today — 4 of Jane's records need you".
export {
  type CoverLine,
  coverEnds,
  coverSentence,
  DelegateCoverLine,
  useCovering,
  useCoveringQuery
} from './components/DelegateCoverLine'
export { DndMark, DoNotDisturbRow, useDndActive } from './components/DoNotDisturb'
export { DragClashNotice } from './components/DragClashNotice'
export type { DelegationConsoleViewProps } from './components/delegation/DelegationConsoleView'
export { DelegationConsoleView } from './components/delegation/DelegationConsoleView'
export {
  DeliveryAnalyticsView,
  NotificationAnalyticsView
} from './components/delivery-analytics/DeliveryAnalyticsView'
export { EmptyState } from './components/EmptyState'
export {
  EnvironmentBand,
  EnvironmentEdge,
  type EnvironmentInfo,
  EnvironmentLoginBanner,
  useInstanceEnvironment
} from './components/EnvironmentNotice'
export { ErrorDetails, ErrorNotice } from './components/ErrorNotice'
export { ErrorSurface } from './components/ErrorSurface'
export { canPreviewFile, FilePreviewLightbox } from './components/FilePreviewLightbox'
export { FindingFixedMark } from './components/FindingFixedMark'
export { FirstLoginChecklist } from './components/FirstLoginChecklist'
export { FocusModeToggle } from './components/FocusModeToggle'
export {
  FORCE_RELOAD_EVENT,
  ForceReloadBanner,
  type ForceReloadDetail
} from './components/ForceReloadBanner'
export type { FormulaEditorProps, FormulaField } from './components/FormulaEditor'
export { FormulaEditor } from './components/FormulaEditor'
export {
  FULFILMENT_FILTER_OPTIONS,
  type FulfilmentFigures,
  FulfilmentPill,
  fulfilmentFigures
} from './components/FulfilmentPill'
// Who is editing on a budget / planning grid (realtime round 8, item 22).
export { GridPresenceLine } from './components/GridPresenceLine'
export { HScrollProxy } from './components/HScrollProxy'
export * from './components/help-videos'
export {
  HubSwitcher,
  HubSwitcherView,
  isSafeSwitcherLink
} from './components/hub-switcher/HubSwitcher'
export { IdleReloadWatcher } from './components/IdleReloadWatcher'
// rt8 — time in step, and the bulk bar's selection watch.
export { InStepCell, StepForLine } from './components/InStep'
export type {
  HeaderWidgetInfo,
  ItemEditFormProps,
  M2MStagingCtx,
  RenderFieldProps,
  UnsavedSummary
} from './components/ItemEditForm'
export {
  ITEM_EDIT_EXPORT_MENU_SLOT,
  ITEM_EDIT_PREVIEW,
  ItemEditForm
} from './components/ItemEditForm'
export { AutofillRunsChip } from './components/import/AutofillRunsChip'
export {
  type DocumentApplySelection,
  DocumentAutofillButton,
  type DocumentProposal,
  startDocumentExtraction,
  useDocumentAutofillConfig
} from './components/import/DocumentAutofillButton'
export { ImportFromFileButton } from './components/import/ImportFromFileButton'
export { ImportIssuesPanel } from './components/import/ImportIssuesPanel'
export { CollectionImportPanel } from './components/imports/CollectionImportPanel'
export { DefinitionsPanel } from './components/imports/DefinitionsPanel'
export type {
  ConsoleTab as ImportConsoleTab,
  ImportConsoleProps
} from './components/imports/ImportConsole'
export { ImportConsole } from './components/imports/ImportConsole'
export {
  ImportDefaultCadenceControl,
  ImportStalenessChip,
  ImportStalenessControl,
  type ImportStalenessControlProps,
  useSetImportCadence
} from './components/imports/ImportStalenessControl'
export { NewImportDialog } from './components/imports/NewImportDialog'
export type {
  ImportDefinition,
  ImportJob,
  ImportJobStatus,
  ImportPreview,
  ImportProgressEvent,
  ImportRealtimeAdapter,
  ImportRun,
  ImportRunStatus,
  ImportStats
} from './components/imports/types'
export {
  DeliveryStatusChip,
  hasDeliveryStatus
} from './components/inbound-mail/DeliveryStatusChip'
export {
  InboundMailView,
  type InboundMailViewProps
} from './components/inbound-mail/InboundMailView'
export type {
  InboundAddress,
  InboundMessage,
  InboundSettings,
  InboundSummary
} from './components/inbound-mail/inbound-types'
export * from './components/integrations/console'
export {
  InboundRequestDetail,
  type InboundRequestInfo,
  InboundRequestPopover
} from './components/integrations/InboundRequest'
export type { IntegrationDotsProps } from './components/integrations/IntegrationDots'
export {
  INTEGRATIONS_FILTER_OPTIONS,
  IntegrationDots
} from './components/integrations/IntegrationDots'
export type { IntegrationObligationsViewProps } from './components/integrations/IntegrationObligationsView'
export { IntegrationObligationsView } from './components/integrations/IntegrationObligationsView'
export type { IntegrationLineActions } from './components/integrations/IntegrationStatusLines'
export {
  IntegrationStatusLines,
  useRecordObligations
} from './components/integrations/IntegrationStatusLines'
export { IntegrationsFilterPill } from './components/integrations/IntegrationsFilterPill'
export {
  focusRecordTarget,
  OutboundPreviewSection,
  type PreflightIssue,
  type PreflightResult,
  PushReadinessChip
} from './components/integrations/RecordIntegrationPreview'
export { SendStatusLines, SendStatusMarks } from './components/integrations/SendStatus'
export type { ChangeReasonChallenge } from './components/item-edit/ChangeReasonDialog'
export {
  ChangeReasonDialog,
  changeReasonChallenge
} from './components/item-edit/ChangeReasonDialog'
export { type ChangeItem, ChangesTray } from './components/item-edit/ChangesTray'
export { CloneDialog } from './components/item-edit/CloneDialog'
export {
  type FieldAffordances,
  FieldAffordancesContext,
  type RemoteFieldChange
} from './components/item-edit/FieldAffordances'
export { FieldRenderer } from './components/item-edit/FieldRenderer'
export { buildCascadeFilter, seedQuickPickerSteps } from './components/item-edit/helpers'
export { InlineTableField } from './components/item-edit/InlineTableField'
export { ListNeighborNav } from './components/item-edit/ListNeighborNav'
export {
  LAYOUT_PUSH_SETTLE_MS,
  useLayoutEditingQuiet
} from './components/item-edit/layout-editing-quiet'
export { PickerBadgeList, RecordPickerBadges } from './components/item-edit/PickerBadges'
export {
  type PlanGridHost,
  PlanGridHostContext,
  type PlanGridRowHistoryArgs,
  usePlanGridHost
} from './components/item-edit/PlanGridHost'
export {
  QUEUE_RETURN_KEY,
  QueueReturnChip,
  type QueueReturnStash,
  queueReturnApplies,
  readQueueReturn,
  writeQueueReturn
} from './components/item-edit/QueueReturnChip'
export type { QuickPickerProps } from './components/item-edit/QuickPicker'
export { QuickPicker, useQuickPickerStepDefs } from './components/item-edit/QuickPicker'
export type { QuickPickerDialogProps } from './components/item-edit/QuickPickerDialog'
export { QuickPickerDialog, useQuickPickerSteps } from './components/item-edit/QuickPickerDialog'
export { RecordChatActions } from './components/item-edit/RecordChatActions'
export {
  PickerExclusionToggle,
  ScheduleChangeButton
} from './components/item-edit/RecordGrantTools'
export { invalidateRecordQueries } from './components/item-edit/RecordLiveSync'
export {
  RecordOutboxBanner,
  RecordOutboxHost,
  useRecordOutbox,
  useRecordOutboxEntry
} from './components/item-edit/RecordOutbox'
export { RecordRecapStrip } from './components/item-edit/RecordRecapStrip'
export { RecordSubscribeButton } from './components/item-edit/RecordSubscribeButton'
export { RelationCombobox } from './components/item-edit/RelationCombobox'
export {
  FieldMergePanel,
  RemoteChangeMark,
  RemoteChangesButton,
  RemoteConflictNotice
} from './components/item-edit/RemoteChangeUi'
export { type RelatedMissing, relatedMissing } from './components/item-edit/related-missing'
export { UserChip, UserRosterCluster } from './components/item-edit/UserChip'
export {
  type PersonalDefaultsApi,
  PersonalDefaultsContext,
  personalDefaultsKey,
  usePersonalDefaultsApi
} from './components/item-edit/usePersonalDefaults'
export { JobsTray } from './components/JobsTray'
export type { JsonMapEditorConfig } from './components/JsonMapEditor'
export { JsonMapEditor } from './components/JsonMapEditor'
export { ListLoadError } from './components/ListLoadError'
export { LiveAnnouncer } from './components/LiveAnnouncer'
export { LiveCount, type LiveCountProps } from './components/LiveCount'
export { LiveBurstPill, LivePauseButton } from './components/LiveListControls'
export { LiveNewMatchesPill } from './components/LiveNewMatchesPill'
export { LIVE_OFF_TIP, LiveOffNote } from './components/LiveOffNote'
export { LivePreferenceHost } from './components/LivePreferenceHost'
export { LiveRowMark, MovingRowChip } from './components/LiveRowMark'
export { LoadErrorNote } from './components/LoadErrorNote'
export * from './components/layout-editor'
export { CopyListLinkButton } from './components/list/CopyListLinkButton'
export {
  type InlineCommit,
  InlineEditCell,
  type InlineEditController,
  useInlineEdit
} from './components/list/InlineEdit'
export { ListViewers } from './components/list/ListViewers'
export type { MatrixEditorConfig } from './components/MatrixEditor'
export { MatrixEditor } from './components/MatrixEditor'
export {
  type McpCatalogTool,
  McpKitsPanel,
  McpScopeSheet,
  type McpScopeSummary,
  type McpToolKit,
  ScopeBadge,
  scopeSummaryText,
  useMcpCatalog
} from './components/McpConnectionScope'
export {
  type McpAdminTab,
  McpConnectionsAdminView
} from './components/McpConnectionsAdminView'
export { MyWorkView } from './components/MyWorkView'
export {
  type MergeDoneInfo,
  MergeRecordsDialog
} from './components/merge/MergeRecordsDialog'
export {
  MergePicker,
  MergeRecordMenuItems,
  MergeWithFlow,
  useMergeAllowed
} from './components/merge/MergeWithFlow'
export {
  type ApiCaller,
  type ApiLogRow,
  ApiRequestLog,
  type ApiRequestLogFilters,
  type AuthFailure,
  AuthFailuresSection,
  InboundCallersView,
  ReplayBlock
} from './components/monitoring/ApiRequestLog'
export {
  AskTheLogs,
  type LogFilter as AskLogFilter,
  logFilterChips,
  lookBackHours,
  toRequestLogFilters
} from './components/monitoring/AskTheLogs'
export { CallerChangesSection } from './components/monitoring/CallerChanges'
export { InactiveUserLinksView } from './components/monitoring/InactiveUserLinksView'
export {
  IncidentBanner,
  type IncidentNow,
  incidentThreadPath
} from './components/monitoring/IncidentBanner'
export { PartnerDependenciesPanel } from './components/monitoring/PartnerDependencies'
export {
  type MiniMapSummary,
  type MiniSnapshot,
  miniMapSummary,
  TrafficMiniMap
} from './components/monitoring/TrafficMiniMap'
export type {
  BellLaneTab,
  BellNotification,
  NotificationBellProps
} from './components/NotificationBell'
export { hasSnapshotView, NotificationBell } from './components/NotificationBell'
export type { NotificationSourcesCardProps } from './components/NotificationSourcesCard'
export { NotificationSourcesCard } from './components/NotificationSourcesCard'
export { AsItWasSheet } from './components/notifications/AsItWasSheet'
export type { AsItWasField, AsItWasPayload } from './components/notifications/as-it-was'
export type { NotificationBundle } from './components/notifications/bundles'
export {
  bundleAsNotification,
  bundleHeadline,
  bundleLocally,
  categoryChipLabel
} from './components/notifications/bundles'
export type { DeliveryChipsProps } from './components/notifications/DeliveryChips'
export { DeliveryChips, describeDelivery } from './components/notifications/DeliveryChips'
export type { NotificationActionsProps } from './components/notifications/NotificationActions'
export { NotificationActions } from './components/notifications/NotificationActions'
export type { NotificationCenterViewProps } from './components/notifications/NotificationCenterView'
export { NotificationCenterView } from './components/notifications/NotificationCenterView'
export { NotificationDetailBits } from './components/notifications/NotificationDetailBits'
export type {
  NotificationRulesEditorProps,
  NotifyRulesValue
} from './components/notifications/NotificationRulesEditor'
export {
  mergeNotifyRulesClient,
  NOTIFY_RULE_CATS,
  NotificationRulesEditor
} from './components/notifications/NotificationRulesEditor'
export { NotificationSubscriptionsView } from './components/notifications/NotificationSubscriptionsView'
export type { NotificationTemplatesViewProps } from './components/notifications/NotificationTemplatesView'
export { NotificationTemplatesView } from './components/notifications/NotificationTemplatesView'
export type {
  SubscriptionFormState,
  SubscriptionRecord
} from './components/notifications/SubscriptionEditor'
export {
  SubscriptionDialog,
  SubscriptionForm,
  useSubscriptionMutations
} from './components/notifications/SubscriptionEditor'
export { OfflineBanner } from './components/OfflineBanner'
export {
  DbTuningView,
  type TuningKind,
  type TuningObserveReport,
  type TuningProof,
  type TuningProposal,
  type TuningSettings,
  type TuningStatus,
  type TuningSummary
} from './components/ops/DbTuningView'
export { type OpsTaskRow, type OpsTaskRun, OpsTasksView } from './components/ops/OpsTasksView'
export type { OpsTab } from './components/ops-report/format'
export { OpsReportView, type OpsReportViewProps } from './components/ops-report/OpsReportView'
export type {
  PageRendererPage,
  PageRendererProps,
  PageRendererWidget,
  QuerySheetDef,
  QueryWidgetConfig
} from './components/PageRenderer'
export { PageRenderer, QueryWidgetView, RecordGridWidgetBody } from './components/PageRenderer'
export { PresenceDot } from './components/PresenceDot'
export {
  commonPretendDownOptions,
  dashboardPretendDownOptions,
  layoutPretendDownOptions,
  PretendDownButton,
  type PretendDownKind,
  PretendDownList,
  type PretendDownOption,
  PretendDownSection,
  usePretendDownIds,
  usePretendDownScope,
  usePretendDownToggle
} from './components/PretendDown'
export {
  DelegationCard,
  DisplayPrefsCard,
  LinkAppCard,
  NotificationRulesCard,
  type ProfileAboutFields,
  ProfileFieldsCard,
  ProfileView,
  TimezoneCard
} from './components/ProfileView'
export * from './components/panels'
export {
  type AlertBannerData,
  AlertBanners,
  alertBannersKey
} from './components/panels/AlertBanners'
export { PartnerThreadBadge } from './components/partner/PartnerThreadBadge'
export { partnerAuthorship, partnerPlainText } from './components/partner/partner-threads'
export {
  PartnerInsightsView,
  type PartnerInsightsViewProps
} from './components/partner-insights'
export {
  PeopleExportButton,
  type PeopleExportButtonProps
} from './components/people-export/PeopleExportButton'
export { OwnerMatrix } from './components/pipeline/OwnerMatrix'
export type { PipelineEditorSection } from './components/pipeline/PipelineEditorView'
export {
  AiReviewCard,
  OwnerGapsCard,
  PipelineEditorView,
  PipelineSimulatorCard
} from './components/pipeline/PipelineEditorView'
export { SkipReportCard, TemplateLintCard } from './components/pipeline/PipelineHealthCards'
export { TeamScopeEditor } from './components/pipeline/TeamScopeEditor'
export { TeamSuggestionsPanel } from './components/pipeline/TeamSuggestions'
export { type TeamRow, TeamsView } from './components/pipeline/TeamsView'
export type { ScopeDimensionLite, TeamScopeMap, TeamTier } from './components/pipeline/teamScopes'
export {
  matchFilterDimension,
  rankTeamForFilters,
  tierOrder,
  useScopeDimensions
} from './components/pipeline/teamScopes'
export { AgentsPanel } from './components/profile/AgentsPanel'
export { BrowserPushCard } from './components/profile/BrowserPushCard'
export {
  BulkRestrictedScopes,
  pickBulkDimension
} from './components/profile/BulkRestrictedScopes'
export {
  MailSuppressedPill,
  type MailSuppression,
  useMailSuppression
} from './components/profile/MailSuppressedPill'
export { PartnerVisibilityCard } from './components/profile/PartnerVisibilityCard'
export { PersonDidPanel } from './components/profile/PersonDidPanel'
export { PersonHeader } from './components/profile/PersonHeader'
export { PersonProfile, type PersonProfileTab } from './components/profile/PersonProfile'
export {
  ConfirmButton,
  SectionCard as ProfileSectionCard
} from './components/profile/primitives'
export {
  type SignedInDevice,
  SignedInDevices
} from './components/profile/SignedInDevices'
export {
  looksLikeSlowness,
  SlowScreensCard,
  type SlowScreensData
} from './components/profile/SlowScreensCard'
export {
  type PersonProfile as PersonProfileData,
  usePersonProfile
} from './components/profile/types'
export { QualityRulesView } from './components/QualityRulesView'
export { QueryErrorState } from './components/QueryErrorState'
export type { QueryWidgetStat } from './components/QueryStatStrip'
export { QueryStatStrip } from './components/QueryStatStrip'
export type { QueryTableColumn, QueryTableConfig } from './components/QueryTable'
export { COLOR_ROLES, QueryTable } from './components/QueryTable'
export { OwnerAvatars } from './components/queue/OwnerAvatars'
export { QueueBulkBar } from './components/queue/QueueBulkBar'
export type { SheetItem } from './components/queue/QueueItemSheet'
export { QueueItemSheet } from './components/queue/QueueItemSheet'
export type { QueueItemRow, QueueOwner } from './components/queue/QueueKanbanBoard'
export { QueueKanbanBoard } from './components/queue/QueueKanbanBoard'
export type { QueueRealtimeAdapter, QueueWorklistProps } from './components/queue/QueueWorklist'
export { QueueWorklist } from './components/queue/QueueWorklist'
export { QueueWorkloadView } from './components/queue/QueueWorkloadView'
export {
  cleanQuickFilters,
  mergeQuickFilters,
  type QuickFilterDef,
  QuickFiltersEditor,
  quickFilterProblems
} from './components/quick-filters'
export { RealtimeStaleMark, RealtimeStatusBanner } from './components/RealtimeStatusBanner'
export { RecentRecordsRail } from './components/RecentRecordsRail'
export { RecordDrilldownSheet } from './components/RecordDrilldownSheet'
export {
  RecordGraphExplorer,
  type RecordGraphGroup,
  type RecordGraphNode,
  RecordGraphSheet
} from './components/RecordGraph'
export type { RecordGridEditorConfig } from './components/RecordGridEditor'
export { RecordGridEditor } from './components/RecordGridEditor'
export { RecordPeekHost } from './components/RecordPeekHost'
export { type ReadViewLayout, RecordReadView } from './components/RecordReadView'
export { RelativeTime } from './components/RelativeTime'
export type { ReportViewProps } from './components/ReportView'
export { QueryWidgetBody, ReportView, ReportWidgetCard } from './components/ReportView'
export { RowPresence } from './components/RowPresence'
export { ScreenRefreshButton } from './components/ScreenRefreshButton'
export { SearchHighlight } from './components/SearchHighlight'
export { SignOutNoteAfterSignIn, SignOutNoteBanner } from './components/SignOutNoteBanner'
// #3229 shape-matched skeletons · #3231 slow-read reasons
export {
  CardSkeleton,
  FormSkeleton,
  ListSkeleton,
  SkeletonBar,
  TableSkeletonRows
} from './components/Skeletons'
export { type SlaRule, SlaRulesView } from './components/SlaRulesView'
export { SlowNotice, SlowNoticeView } from './components/SlowNotice'
export { type StaleBuild, StaleBuildChip } from './components/StaleBuildChip'
export { SendViewButton } from './components/send-view/SendViewButton'
export { SentViewCards } from './components/send-view/SentViewCards'
export {
  SpecialPermissionsView,
  type SpecialPermissionsViewProps
} from './components/special-permissions/SpecialPermissionsView'
export {
  buildReportPayload,
  ReportProblemButton,
  type ReportProblemPayload
} from './components/support/ReportProblem'
export {
  LiveScreenViewer,
  ScreenShareBar,
  ScreenShareHost,
  type ScreenShareHostProps,
  ScreenSharePanel
} from './components/support/ScreenShare'
export { SupportDialogHost } from './components/support/SupportDialogHost'
export { SupportEmailSwitch } from './components/support/SupportEmailSwitch'
export { SupportRequestDialog } from './components/support/SupportRequestDialog'
export { SupportView } from './components/support/SupportView'
export {
  StatusPill as SupportStatusPill,
  TicketDetailSheet
} from './components/support/TicketDetailSheet'
export type {
  SupportCategory,
  SupportSummary,
  SupportTicket,
  SupportTicketDetail
} from './components/support/types'
export { TabCountHost } from './components/TabCountHost'
export { Term } from './components/Term'
export { TickerNumber } from './components/TickerNumber'
export { TipLayer, useOverflowTip } from './components/TipLayer'
// GitLab issue sync (issue trackers): chip, panel, ticket section, record popover, reads.
export * from './components/trackers'
export { UndoButton, type UndoPreviewAnswer } from './components/UndoButton'
export { UserAvatar } from './components/UserAvatar'
export { WidgetImageMenu } from './components/WidgetImageMenu'
export type { InputBinding } from './components/WidgetSlot'
export { WidgetSlot } from './components/WidgetSlot'
export { WatchDock } from './components/watch-list/WatchDock'
export { WatchListButton } from './components/watch-list/WatchListButton'
export { WatchPinButton } from './components/watch-list/WatchPinButton'
export type {
  ReviewListConfig,
  ReviewListResult,
  ReviewListRow,
  ReviewListStatusOption,
  ReviewListWidgetProps
} from './components/widgets/ReviewListWidget'
export { ReviewListWidget } from './components/widgets/ReviewListWidget'
export * from './context'
export * from './hooks/useDebounced'
export { useElapsedLoading } from './hooks/useElapsedLoading'
export { useFileHealth } from './hooks/useFileHealth'
export * from './hooks/useFormSchema'
export * from './hooks/useNivaroForm'
export * from './hooks/useRelationOptions'
export {
  type SlowReadRequest,
  type SlowReason,
  type UseSlowReasonOptions,
  useSlowReason
} from './hooks/useSlowReason'
export type {
  ActionParts,
  ActivityActor,
  ActivityActorKind,
  ActivityApproval,
  ActivityChange,
  ActivityEntryInput,
  ActivityGroup,
  ActivityLabels,
  ActivityLabelsRequest,
  ActivityWhy,
  CollectionNames,
  ParsedTransition
} from './lib/activity-sentence'
export {
  actionParts,
  activityLabelRefs,
  activityPredicate,
  activityWhy,
  actorName,
  actorOf,
  BURST_WINDOW_MS,
  choiceText,
  collectionNouns,
  countNoun,
  fieldLabel,
  fieldList,
  groupActivity,
  HIDDEN_RECORD,
  parseActor,
  parseTransitionComment,
  ROUTINE_READ_ACTIONS,
  readableTitle,
  recordPhrase,
  recordTarget,
  renderActivityGroupSentence,
  renderActivitySentence,
  valueShowable,
  valueText,
  withRoutineReads
} from './lib/activity-sentence'
export * from './lib/activity-table'
export {
  type AgentMode,
  agentSentence,
  agentsFromPayload,
  type RecordAgent,
  useRecordAgents
} from './lib/agent-presence'
export {
  type DrillSource,
  defaultQuestionFor,
  drillSourceFor,
  type LiveSource,
  liveSourcesFor,
  type PanelTraceEntry,
  parseSlash,
  SLASH_COMMANDS,
  type SlashCommand,
  slashMatches,
  stripFollowUps
} from './lib/ai-panel'
export { type AiStreamStep, applyStepStatus } from './lib/ai-steps'
export {
  type ApiVersionInfo,
  getApiUpdate,
  startApiVersionWatch,
  useApiUpdate
} from './lib/api-version'
export * from './lib/approval-progress'
export * from './lib/attention-prefs'
export * from './lib/attention-prefs'
export type { AutoIdConfigLike, AutoIdVariant } from './lib/auto-id'
export { autoIdVariantFields, resolveAutoIdPattern } from './lib/auto-id'
export {
  type AutoRecordDeps,
  type AutoRecordRequest,
  autoRecordingActive,
  parseAutoRecord,
  runAutoRecording,
  stopAutoRecording
} from './lib/auto-record'
export {
  type AutofillRun,
  dismissAutofillRun,
  getAutofillRuns,
  startAutofillRun,
  useAutofillRuns
} from './lib/autofill-runs'
export * from './lib/background-runs'
export {
  BATCH_GET_LIMIT,
  BATCH_GET_WINDOW_MS,
  BATCHABLE_GET,
  type BatchedGet,
  type BatchGetPart,
  createGetBatcher,
  type GetBatcherOptions,
  type GetLoader,
  isBatchableGetPath,
  sharedGetLoader,
  shareGetLoader
} from './lib/batch-gets'
export * from './lib/bulk-progress'
export * from './lib/catalog-item-open'
// rt6 — status badges in pickers + soft locks on list cells.
export * from './lib/cell-locks'
export * from './lib/client-chaos'
export {
  buildClientCrashBody,
  type ClientCrashBody,
  reportClientCrash
} from './lib/client-crash'
export {
  CLIENT_HEADER,
  type ClientVersion,
  clientVersion,
  clientVersionHeader,
  noteApiVersion,
  noteApiVersionFrom,
  obeyedReloads,
  setClientBuild
} from './lib/client-version'
// Realtime round 7 — co-editing on a record page (section presence, pointing a co-viewer).
export {
  bindRecordCoEdit,
  type CoEditSocket,
  type CoViewer,
  type FieldPointer,
  pointCoViewer,
  useCoViewers,
  useFieldEditors,
  useFieldPointer
} from './lib/co-edit'
export { coeditCovers, coeditLive } from './lib/coedit-registry'
export * from './lib/commands'
export * from './lib/comment-awareness'
export {
  andList,
  collectionLabelOf,
  cronInWords,
  describeAlert,
  describeCascadeFilter,
  describeCondition,
  describeConditionList,
  describeFieldChangeImpact,
  describeFieldReach,
  describeFieldRule,
  describeFieldSource,
  describeFilterObject,
  describeFlow,
  describeFlowTrigger,
  describeLockCondition,
  describeOwnerGroup,
  describeSectionShowWhen,
  describeTransition,
  describeValidationRule,
  describeValidationRules,
  describeVisibilityRules,
  type FieldChange,
  type FieldImpactInput,
  type FieldSource,
  fieldLabelOf,
  formulaInWords,
  type SentenceLabels,
  sentenceLabelsFromFields,
  valueTextOf
} from './lib/config-sentences'
export * from './lib/config-update-refresh'
export * from './lib/config-watch'
export * from './lib/config-watch'
export { buildCopyAs, conditionsToFilter, graphqlLiteral, graphqlSelection } from './lib/copy-as'
export {
  COPY_REASON_WORDS,
  type CopySkip,
  fieldTitle,
  groupNeverCopied,
  type NeverCopiedGroup
} from './lib/copy-rules'
export {
  CORE_GLOSSARY,
  findGlossaryTerm,
  mergeGlossary,
  uiHint
} from './lib/core-glossary'
export {
  buildCrashBody,
  type CrashBody,
  type CrashKind,
  type CrashReporter,
  type CrashReporterOptions,
  crashKey,
  createCrashReporter,
  isCrashWorthy,
  scrubCrashText
} from './lib/crash-report'
export * from './lib/deadline-ticker'
export { useAfterIdle } from './lib/defer'
export { deliveryAckFor } from './lib/delivery-ack'
export {
  type AccentTargets,
  accentInk,
  applyAccentVars,
  applyDisplayPrefs,
  contrastRatio,
  type DisplayPrefs,
  deepenForLightSurface,
  hexToRgbChannels,
  liftForDarkSurface,
  rootFontSize,
  useDisplayPreferences
} from './lib/display-prefs'
export { breaksThroughDnd, type DndPref, dndUntil, isDndActive } from './lib/dnd'
export {
  deleteDraft,
  draftHasContent,
  draftKey,
  listDrafts,
  loadDraft,
  type StoredDraft,
  saveDraft
} from './lib/draft-store'
export type { ErrorActionHost, SupportDraft } from './lib/error-actions'
export {
  goToSignIn,
  openSupportForError,
  registerSupportDialog,
  runErrorAction,
  saveSupportDraft,
  setErrorActionHost,
  supportDraftFor,
  takeSupportDraft
} from './lib/error-actions'
export { ERROR_HINTS, hintFor, STATUS_HINTS } from './lib/error-hints'
export type {
  DescribeErrorOptions,
  ErrorAction,
  ErrorActionKind,
  ErrorDescription,
  ErrorKind
} from './lib/error-message'
export {
  ASK_FOR_HELP_HINT,
  copyErrorDetails,
  describeError,
  describeLoadError,
  errorDetailsText,
  errorFieldList,
  errorFieldName,
  errorSentence,
  rowErrorSentence
} from './lib/error-message'
export { errorToastOptions, guardErrorToasts, toastError } from './lib/error-toast'
export * from './lib/export-runs'
export * from './lib/expression'
export { formulaConstant, networkdaysBetween, setFormulaConstants } from './lib/expression'
export { useFeatureFlag, useFeatureFlags } from './lib/feature-flags'
export * from './lib/field-interfaces'
export {
  autoMerge,
  diffTextBlocks,
  type FieldMergeKind,
  fieldMergeKind,
  mergedSet,
  mergedText,
  mergeSetValues
} from './lib/field-merge'
export * from './lib/filter-sentence'
export {
  fiscalPeriodOf,
  fiscalQuarterOf,
  fiscalYearOf,
  getFiscalStartMonth,
  setFiscalStartMonth
} from './lib/fiscal'
export * from './lib/focus-mode'
export { shouldObeyForceReload } from './lib/force-reload'
export * from './lib/format-value'
export * from './lib/gap-refresh'
export {
  type GlossaryTerm,
  glossarySegments,
  invalidateGlossary,
  useGlossary,
  withCoreGlossary
} from './lib/glossary'
export {
  CURSOR_LEAVE_MS,
  CURSOR_SETTLE_MS,
  createCellAnnouncer,
  cursorColor,
  markRemoteCell
} from './lib/grid-cursors'
export {
  type GridEditor,
  type GridPresence,
  type GridPresenceOptions,
  gridPageKey,
  gridPresenceCell,
  parseGridPresenceCell,
  useGridPresence
} from './lib/grid-presence'
export * from './lib/host-displays'
export { IDLE_AFTER_MS, idleState, onIdleChange, trackActivity } from './lib/idle'
export {
  type BuildStatus,
  type DataResyncSettings,
  decideIdleReload,
  decideIdleResync,
  type IdleReloadDecision,
  type IdleReloadInput,
  type IdleResyncDecision,
  type IdleResyncInput
} from './lib/idle-reload'
export * from './lib/in-step'
export type { ChipSubmission, IntegrationChipSummary } from './lib/integration-chip'
export { integrationChipSummary } from './lib/integration-chip'
export { dotsForRecord } from './lib/integration-dots'
export * from './lib/jobs-tray'
export { type LayoutGrantFlags, layoutGrantedTools } from './lib/layout-grants'
export { currentViewport } from './lib/layout-resolve'
export { extSlotKey, getLayoutSlot, registerLayoutSlot } from './lib/layout-slots'
export { createLeaderSocket, type LeaderSocketHandle } from './lib/leader-socket'
export { LineLockContext, lineLockView, useLineLocks } from './lib/line-locks'
export { linkedChangeSentence, useLinkedRecordWatch } from './lib/linked-changes'
export * from './lib/list-inline-edit'
export * from './lib/list-link'
export { arrivedByListReturn, LIST_RETURN_STATE } from './lib/list-page-memory'
export * from './lib/list-return'
export * from './lib/list-viewers'
export * from './lib/live'
export * from './lib/live-announcer'
export * from './lib/live-announcer'
export * from './lib/live-counts'
export * from './lib/live-data-changed'
export * from './lib/live-deltas'
export {
  addDays as dragAddDays,
  applyDragMessage,
  clashSentence,
  clashWriter,
  type DragGhost,
  type DragPosition,
  type DropResult,
  dayKey as dragDayKey,
  dayLabel as dragDayLabel,
  dayOf as dragDayOf,
  daysBetween as dragDaysBetween,
  dragBaseRevision,
  type KeyMove,
  keyboardMove,
  keyMoveAnnouncement,
  type LiveDrag,
  saveDrop,
  spanLabel as dragSpanLabel,
  TOUCH_LONG_PRESS_MS,
  TOUCH_SLOP_PX,
  useDragBaseBook,
  useLiveDrag,
  valueOnDay
} from './lib/live-drag'
export * from './lib/live-findings'
export * from './lib/live-groups'
export * from './lib/live-list'
export * from './lib/live-list-flow'
export * from './lib/live-moves'
export * from './lib/live-ops'
// Realtime round 3 #24 — Live updates: Normal / Calm / Off (Profile → Display, role defaults)
export {
  __resetLivePreferenceForTests,
  LIVE_CALM_PAUSE_MS,
  LIVE_DATA_EVENTS,
  LIVE_MODE_HINTS,
  LIVE_MODE_LABELS,
  LIVE_MODES,
  LIVE_PRESENCE_EVENTS,
  type LiveModeSource,
  type LivePreference,
  liveCollectionEventPasses,
  liveEventQuiet,
  livePausedAt,
  livePreferenceOf,
  parseLiveMode,
  resolveLiveMode,
  setLiveMode,
  subscribeLiveMode
} from './lib/live-preference'
export * from './lib/live-queries'
export * from './lib/live-screen'
export * from './lib/live-search'
export { lastLiveSeen, noteLiveSeen } from './lib/live-seen'
export * from './lib/live-views'
export * from './lib/live-widgets'
export {
  isListTimeout,
  listLoadErrorText,
  loadErrorStatus,
  loadErrorText,
  serverErrorText
} from './lib/load-error'
export {
  createIdbMetadataStore,
  isMetadataKey,
  METADATA_MAX_AGE_MS,
  type MetadataIdentity,
  type MetadataQueryClient,
  type MetadataStore,
  metadataBuster,
  restoreMetadata,
  snapshotMetadata,
  startMetadataPersistence,
  wipeMetadataCache
} from './lib/metadata-persist'
export {
  compareSnapshot,
  hashValue,
  type MissedRecord,
  registerShownRecords,
  type ShownRecord,
  useShownRecords
} from './lib/missed-updates'
export { MONEY_INPUT_MAX, type MoneyParse, parseMoneyInput } from './lib/money-input'
export {
  displayTrail,
  elementAtScrollPath,
  getNavTrail,
  listTrailDetail,
  NAV_TRAIL_KEY,
  noteTrailAddress,
  recordNavigation,
  reduceTrail,
  restoreTrailScroll,
  scrollPathOf,
  scrollToRestore,
  setTrailDetail,
  setTrailLabel,
  setTrailScroll,
  subscribeNavTrail,
  type TrailAction,
  type TrailCrumb,
  type TrailEntry,
  type TrailEvent,
  type TrailScroll,
  type TrailState,
  trailChain,
  trailCrumbText,
  useNavTrail
} from './lib/nav-trail'
export {
  type NotificationSound,
  playNotificationSound,
  soundForCategory
} from './lib/notification-sound'
export {
  type NotificationActionSpec,
  type NotificationDeliveryRecord,
  type NotificationLane,
  type NotificationLike,
  type NotificationRouteMap,
  type NotificationTarget,
  type NotificationTargetSpec,
  resolveNotificationTarget,
  resolveNotificationTargetFor,
  runNotificationTarget
} from './lib/notification-target'
export * from './lib/number-format'
export type { BannerLine } from './lib/obligation-banner'
export { bannerLines } from './lib/obligation-banner'
export type { ObligationFilterState } from './lib/obligation-filters'
export {
  obligationQueryParams,
  toneForObligation,
  toneForOutcome
} from './lib/obligation-filters'
export { OPEN_IN_TABS_CAP, openInTabs, openInTabsMessage } from './lib/open-in-tabs'
export {
  APP_HEADER,
  installPageContextFetch,
  LOAD_HEADER,
  PAGE_HEADER,
  PageContext,
  pageContext,
  pageContextHeaders,
  pagePattern
} from './lib/page-context'
export {
  forgetPickerBadgeRules,
  type PickerBadge,
  type PickerBadgeTone,
  useOptionBadges,
  useRecordBadges
} from './lib/picker-badges'
export * from './lib/placement-cascades'
export * from './lib/prefetch'
export {
  distinctOtherViewers,
  type FieldFocus,
  type FieldFocusOptions,
  onRecordTabAway,
  type RecordPresence,
  type RowPresenceOptions,
  type RowRef,
  type RowViewers,
  recordTabAway,
  recordVisibilityPayload,
  rowPresenceKey,
  rowPresenceUpdates,
  type Typing,
  useFieldFocus,
  usePresence,
  useRowPresence,
  useTyping
} from './lib/presence-hooks'
export {
  PRESENCE_ONLINE_KEY,
  PRESENCE_POLL_BACKSTOP_MS,
  usePresenceOnlineLive,
  usePresenceOnlinePoll
} from './lib/presence-live'
export {
  applySignal,
  expirePeers,
  type RecordSignalKind,
  SIGNAL_BEAT_MS,
  SIGNAL_TTL_MS,
  type SignalPeers,
  signalSentence,
  type TopicPresence,
  TYPING_IDLE_MS,
  typistsByThread,
  useDraftTypingSignal,
  useMyUserId,
  useNoteTypists,
  useRecordSignalPeers,
  useRecordSignalSender,
  useRecordSignalWhile,
  useTopicPresence,
  whoText
} from './lib/presence-signals'
export { presenceChangeTouches, type StuckState, stuckText } from './lib/presence-state'
export {
  type CollectionMetaShape,
  fetchCollectionMeta,
  fetchCollectionRelations,
  QUERY_KEY_SPECS,
  type QueryKeyBuilders,
  type QueryKeySpec,
  queryKeys,
  type SharedQueryKey
} from './lib/query-keys'
export * from './lib/query-stats'
export * from './lib/queue-grouping'
export {
  type CollectionUpdateEvent,
  type RealtimeAdapter,
  RealtimeContext,
  type RealtimeStatus,
  updateItemIds,
  updateTouches,
  useOptionalRealtime,
  useRealtimeStatus
} from './lib/realtime'
export * from './lib/reconnect-resync'
export {
  createRecordGapTracker,
  type RecordGapTracker,
  type RecordRef,
  recordRefetchEvent
} from './lib/record-gaps'
export {
  bindRecordOutbox,
  clearRecordOutbox,
  clearRecordOutboxFor,
  disableRecordOutbox,
  discardRecordOutbox,
  isOfflineSaveError,
  midairCollisionOf,
  RECORD_OUTBOX_TTL_MS,
  type RecordOutboxEntry,
  retryRecordOutbox
} from './lib/record-outbox'
export * from './lib/record-peek'
export {
  focusPopoutOpener,
  isRecordPopout,
  openRecordPopout,
  POPOUT_PARAM,
  recordPopoutHref
} from './lib/record-popout'
export * from './lib/record-ref'
export {
  createRecordRoomHolds,
  newRecordRoomHolder,
  type RecordRoomHolds,
  type RecordRoomRef
} from './lib/record-room-holds'
export { announceRecordTabs, useRecordTabs, useRecordTabsSignal } from './lib/record-tabs'
export {
  relativeTickSubscribers,
  subscribeRelativeTick,
  tickRelativeNow,
  useRelativeText
} from './lib/relative-ticker'
export { registerReloadHold, reloadHoldLabels } from './lib/reload-holds'
export {
  captureReplayClip,
  clipEndOffset,
  emitReplayTap,
  type PreparedReplayClip,
  prepareReplayClip,
  type ReplayClipKind,
  type ReplayLink,
  type ReplayRecorderMode,
  registerReplayCapture,
  replayHref,
  replayRecorderMode,
  setReplayRecorderMode,
  tapReplayEvents,
  withClipKind
} from './lib/replay-capture'
export {
  createReplayCheckoutState,
  isReplayInputEvent,
  noteReplayEvent,
  REPLAY_CHECKOUT_ACTIVE_MS,
  REPLAY_CHECKOUT_IDLE_MS,
  type ReplayCheckoutState
} from './lib/replay-checkout'
export {
  consoleLine,
  instrumentConsole,
  instrumentRequests,
  type RequestEvent,
  redactSecrets,
  requestRoute
} from './lib/replay-context'
export {
  createReplayIdleState,
  noteReplayIdle,
  REPLAY_IDLE_PAUSE_MS,
  REPLAY_IDLE_RESTART_MS,
  REPLAY_IDLE_RESUME_WAIT_MS,
  type ReplayIdleAction,
  type ReplayIdleState
} from './lib/replay-idle'
export {
  buildReplayMaskingOptions,
  DEFAULT_REPLAY_MASKING,
  isReplayFieldAllowed,
  normalizeReplayMasking,
  type ReplayMaskingOptions,
  type ReplayMaskingRules,
  shouldMaskReplayInput,
  shouldMaskReplayText
} from './lib/replay-masking'
export {
  attributeChunkRoutes,
  currentReplayRoute,
  DEFAULT_REPLAY_SAMPLING,
  isReplayRouteSampled,
  normalizeReplaySampling,
  type ReplaySampling,
  replaySampleDraw,
  replaySamplingRate,
  routeOfReplayEvent
} from './lib/replay-sampling'
export {
  describeSocketPayload,
  instrumentSocket,
  reportSocketConnection,
  reportSocketEvent,
  SOCKET_MAX_EVENTS,
  type SocketConnectionState,
  type SocketTrackEvent,
  tapReplaySocket
} from './lib/replay-socket'
export {
  formatReplayTail,
  getReplayTail,
  installReplayTail,
  type ReplayTail,
  type TailConsoleLine,
  type TailRequest
} from './lib/replay-tail'
export {
  BATCH_READ_LIMIT,
  type BatchableRead,
  batchableCollectionMeta,
  batchableGet,
  batchableRead,
  COLLECTION_BATCH_LIMIT,
  COLLECTION_BATCH_WINDOW_MS,
  type CoalescingOptions,
  createGatedClient,
  forgetSettledReads,
  type GatedClient,
  isSettledRead,
  movesWriteEpoch,
  releaseGatedReads,
  releaseGatedReadsOnSharedFetch,
  SETTLED_READ_MS,
  withGetCoalescing
} from './lib/request-gate'
export { restoreSkippedNote } from './lib/restore-skipped'
export { isPermEntry, listAllows, PERM_PREFIX, permKeyOf } from './lib/role-list-rule'
export { coarseCollectionUpdate, createRoomGapTracker, refetchEventsFor } from './lib/room-gaps'
export { ROW_HIGHLIGHT_TINTS, rowHighlightClass, rowHighlightTextClass } from './lib/row-highlight'
export { rumRouteChange, rumWidget, startRum } from './lib/rum'
export type { RunTransitionRequest } from './lib/run-transition'
export { RUN_TRANSITION_EVENT, requestTransitionRun } from './lib/run-transition'
export {
  isBareStatusText,
  isCodeError,
  isRawErrorText,
  plainErrorText,
  reportCodeError,
  SOMETHING_WENT_WRONG,
  STATUS_TITLES,
  statusInText,
  statusTitle,
  userErrorMessage
} from './lib/safe-error'
export {
  refreshScreenData,
  registerScreenLoader,
  type ScreenRefreshResult,
  type ScreenRefreshState,
  screenRefreshMatches,
  setScreenRefreshClient,
  useScreenLoader,
  useScreenRefreshState
} from './lib/screen-refresh'
export {
  createFrameAssembler as createScreenShareAssembler,
  packBatch as packScreenShareBatch,
  registerScreenShareRuntime,
  type ScreenShareInfo,
  type ScreenShareRuntime,
  type ScreenShareStatus,
  screenShareRunning,
  startScreenShare,
  stopScreenShare,
  useScreenShareStatus
} from './lib/screen-share'
export { captureMaskedScreenshot, maskInputsIn } from './lib/screenshot'
export * from './lib/search-log'
export {
  expandTokens,
  foldSearchText,
  type HighlightPart,
  highlightParts,
  matchesSearch,
  SEARCH_RANK_MAX_WORDS,
  type SearchTextOptions,
  type SynonymGroups,
  searchRankPhrase,
  searchRankTier,
  searchRankWords,
  tokenize
} from './lib/search-text'
export * from './lib/selection-watch'
export * from './lib/send-status'
export * from './lib/send-view'
export {
  type ClockSample,
  measureClockOffset,
  serverClockOffset,
  serverNow,
  setServerClockOffset
} from './lib/server-clock'
export {
  clearSignOutNote,
  parseSignOutNote,
  readSignOutNote,
  SIGN_OUT_NOTE_EVENT,
  SIGN_OUT_NOTE_KEEP_MS,
  SIGN_OUT_NOTE_KEY,
  SIGN_OUT_NOTE_WINDOW_EVENT,
  type SignOutNote,
  sameSignOutNote,
  saveSignOutNote,
  signOutNoteHeading
} from './lib/sign-out-note'
export {
  claimIdentityCall,
  guardIdentityCall,
  isSignedOut,
  isSignedOutError,
  noteCredentialChanged,
  noteSignedIn,
  noteUnauthorized,
  onSignedIn,
  SIGNED_OUT_MAX_MS,
  signedOutBackoff
} from './lib/signed-out'
export {
  type CellShape as SkeletonCellShape,
  type FormSkeletonPlan,
  formSkeletonFromLayout,
  type SkeletonColumn,
  shapeForField as skeletonShapeForField,
  skeletonColumnsFrom
} from './lib/skeleton-shapes'
export {
  knownTotalFrom,
  type SlowReasonContext,
  slowReasonText,
  type WaitAnswer as SlowReadWaitAnswer
} from './lib/slow-reason'
export {
  attachSocketLiveness,
  createLiveness,
  HIDDEN_WAKE_MS,
  type Liveness,
  type LivenessHandle,
  livenessOf,
  onWakeSignals,
  type RepairOutcome,
  registerLiveness
} from './lib/socket-liveness'
export * from './lib/socket-realtime'
export { registerStagedRowLabel, stagedRowLabel } from './lib/staged-row-labels'
export * from './lib/stale-chunk'
export * from './lib/state-census'
export * from './lib/summary-mode'
export * from './lib/tab-attention'
export { configureTabSound, pickSoundTab, shouldPlayHere } from './lib/tab-sound'
export {
  BRAND_ACCENT,
  DEFAULT_THEME_ACCENTS,
  parseThemeAccents,
  resolveAccentColor,
  type ThemeAccent
} from './lib/theme-accents'
export * from './lib/unanswered-write'
export {
  beginReloadForUpdate,
  hasUnsavedWork,
  isReloadingForUpdate,
  notifyUnsavedWorkChanged,
  prepareForReload,
  registerUnsavedWork,
  subscribeUnsavedWork,
  type UnsavedWorkOptions,
  unsavedWorkLabels,
  useUnsavedWork
} from './lib/unsaved-work'
export * from './lib/urgent-chime'
export {
  type AiStreamHandle,
  type AiStreamHandlers,
  type AiStreamState,
  type AiStreamSubscribe,
  useAiStream
} from './lib/use-ai-stream'
export {
  effectiveScopeSeedIds,
  matchScopeDimension,
  translateScopeValues,
  useMyScopes
} from './lib/use-my-scopes'
export {
  type PresenceState,
  useOnlineUsers,
  usePresenceStates
} from './lib/use-online-users'
export { pageAtPayload, usePageAt } from './lib/use-page-at'
export {
  accessFromMe,
  accessHolds,
  EVERY_ROLE_KEYS,
  MY_ACCESS_QUERY_KEY,
  MY_ACCESS_QUERY_OPTIONS,
  type MyAccess,
  normalizePermissionList,
  PERMISSIONS_CHANGED_EVENT,
  permEntryFor,
  permissionsChangeConcerns,
  refreshMyAccess,
  roleListEntryLabel,
  SPECIAL_PERMISSIONS_QUERY_KEY,
  type SpecialPermissionEntry,
  useMyAccess,
  useMyPermissions,
  usePermission,
  usePermissionsListenerSeat,
  useRoleListLabels,
  useSpecialPermissionsList
} from './lib/use-permission'
export { useQueryEntryState } from './lib/use-query-entry'
export {
  announceLocalPrefs,
  configureUserSync,
  type UserSyncOptions,
  useUserSync
} from './lib/user-sync'
export * from './lib/utils'
export { setNumberFormat, setTimeDisplay } from './lib/utils'
export { applyValidationRule } from './lib/validation-rules'
export {
  canViewAs,
  registerViewAsOpener,
  type ViewAsOpener,
  viewAs,
  viewAsPath
} from './lib/view-as'
export * from './lib/waiting-count'
export * from './lib/waiting-count'
export {
  useWatchActions,
  useWatchPrefs,
  useWatchUi,
  watchKeys,
  watchUi
} from './lib/watch-list'
export {
  buildWidgetImageLabel,
  describeDateRangeFilter,
  describeEntityFilters,
  describeGlobalFilters,
  describeWidgetOwnFilter,
  describeWidgetRules,
  formatAsOf,
  type WidgetImageInput,
  type WidgetImageLabel,
  widgetImageFileName,
  widgetImageSubtitleLines
} from './lib/widget-image'
export {
  copyPngOrSave,
  downloadBlob,
  renderWidgetImage,
  WIDGET_IMAGE_IGNORE_ATTR
} from './lib/widget-image-render'
export * from './lib/worker-socket'
export * from './lib/write-formula'
export {
  createWriteToScreenSampler,
  noteWriteToScreenEvent,
  startWriteToScreen,
  type W2SDeps,
  type W2SSample,
  type W2SSampler
} from './lib/write-to-screen'
export * from './types'
