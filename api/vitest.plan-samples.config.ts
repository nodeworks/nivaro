import { defineConfig, mergeConfig } from 'vitest/config'
import base from './vitest.config.js'

// Hub providers: the provider suites with the plan-sample recorder (src/test/hub-plan-samples.capture.ts).
// Run through `pnpm --filter @nivaro/api run capture:plan-samples`, never directly.
export default mergeConfig(
  base,
  defineConfig({ test: { setupFiles: ['src/test/hub-plan-samples.capture.ts'] } })
)
