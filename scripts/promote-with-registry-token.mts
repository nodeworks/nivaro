#!/usr/bin/env tsx
/**
 * Runs scripts/promote-production.mjs with the GitLab token from the Environments registry in
 * its environment — what the Release card's promote does, for a terminal: the release chain's
 * `--through production` runs this once staging passed its gate. The token is read here,
 * in-process, and handed to the child's environment only; it never reaches argv, stdout or the
 * release log. Every argument is passed through (`--version <v> --go`).
 *
 * Run from api/ (the database settings come from the repo .env):
 *   ./node_modules/.bin/tsx ../scripts/promote-with-registry-token.mts --version 0.3.226 --go
 */
import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { db } from '../api/src/db/index.js'
import { readPromoteGitlabToken } from '../api/src/services/release-gate-tokens.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
let token: string | null = null
try {
  token = await readPromoteGitlabToken()
} finally {
  await db.destroy()
}
// No token: the promotion still runs, and its own check stage refuses with the reason.
const env: NodeJS.ProcessEnv = { ...process.env, ...(token ? { GITLAB_TOKEN: token } : {}) }
// The dev .env sets this for the database driver; promote-production's npm/curl calls must
// not inherit it (every call would print a TLS warning into the release log).
delete env.NODE_TLS_REJECT_UNAUTHORIZED

const child = spawn(process.execPath, [resolve(root, 'scripts/promote-production.mjs'), ...process.argv.slice(2)], {
  cwd: root,
  env,
  stdio: 'inherit'
})
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
