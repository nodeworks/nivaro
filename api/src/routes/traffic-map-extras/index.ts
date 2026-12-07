// api/src/routes/traffic-map-extras/index.ts
import type { FastifyInstance, FastifyPluginAsync } from 'fastify'
import { baselineRoutes } from './baselines.js'
import { clusterRoutes } from './cluster.js'
import { compareRoutes } from './compare.js'
import { dbLensesRoutes } from './db-lenses.js'
import { deepMeasurementRoutes } from './deep-measurement.js'
import { digestRoutes } from './digest.js'
import { historyRoutes } from './history.js'
import { inspectActionsRoutes } from './inspect-actions.js'
import { inspectBackgroundRoutes } from './inspect-background.js'
import { inspectCoreRoutes } from './inspect-core.js'
import { inspectEntitiesRoutes } from './inspect-entities.js'
import { inspectNavRoutes } from './inspect-nav.js'
import { inspectRecordRoutes } from './inspect-record.js'
import { inspectRequestRoutes } from './inspect-request.js'
import { inspectorActionRoutes } from './inspector-actions.js'
import { integrationsRoutes } from './integrations.js'
import { mapDataRoutes } from './map-data.js'
import { trafficOpsRoutes } from './ops.js'
import { partnerPortalRoutes } from './partner-portal.js'
import { partnersRoutes } from './partners.js'
import { peopleLensesRoutes } from './people-lenses.js'
import { peopleUxRoutes } from './people-ux.js'
import { platformRoutes } from './platform.js'
import { platformNodesRoutes } from './platform-nodes.js'
import { realtimeRoutes } from './realtime.js'
import { replayRoutes } from './replay.js'
import { requestLensesRoutes } from './request-lenses.js'
import { securityRoutes } from './security.js'
import { snapshotRoutes } from './snapshots.js'
import { staleTabsRoutes } from './stale-tabs.js'
import { tmActionsRoutes } from './tm-actions.js'
import { topologyRoutes } from './topology.js'
import { trafficViewRoutes } from './view.js'

/**
 * Extra Traffic Map routes, one plugin per feature. Registered by trafficMapRoutes AFTER its
 * cloud-404 + requireAdmin hooks, so every route here is under /api/traffic-map, admin only, and
 * answers 404 in cloud mode — a feature adds nothing for that. A route that reads only the
 * caller's store (#1132) may opt in to cloud mode with `config: { trafficTenantAware: true }`; one
 * that reads only the caller's app (its store or its own database) may opt in to a Hub shared
 * deployment only with `config: { trafficAppAware: true }`.
 *
 * To add one: create `./<feature>.ts` exporting `async function <feature>Routes(app)` that declares
 * its routes relative to the prefix (`app.get('/my-thing', …)` → GET /api/traffic-map/my-thing),
 * then import it here and append it to FEATURES. Keep one line per feature so parallel branches
 * merge cleanly.
 */
const FEATURES: FastifyPluginAsync[] = [
  // import { myFeatureRoutes } from './my-feature.js'  →  myFeatureRoutes,
  deepMeasurementRoutes,
  requestLensesRoutes,
  trafficOpsRoutes,
  clusterRoutes,
  snapshotRoutes,
  compareRoutes,
  digestRoutes,
  replayRoutes,
  topologyRoutes,
  inspectorActionRoutes,
  trafficViewRoutes,
  peopleLensesRoutes,
  staleTabsRoutes,
  platformRoutes,
  dbLensesRoutes,
  platformNodesRoutes,
  inspectCoreRoutes,
  inspectRequestRoutes,
  inspectRecordRoutes,
  inspectBackgroundRoutes,
  inspectEntitiesRoutes,
  inspectNavRoutes,
  inspectActionsRoutes,
  partnersRoutes,
  integrationsRoutes,
  peopleUxRoutes,
  realtimeRoutes,
  mapDataRoutes,
  securityRoutes,
  historyRoutes,
  baselineRoutes,
  tmActionsRoutes,
  partnerPortalRoutes
]

export async function trafficMapExtraRoutes(app: FastifyInstance): Promise<void> {
  for (const feature of FEATURES) await app.register(feature)
}
