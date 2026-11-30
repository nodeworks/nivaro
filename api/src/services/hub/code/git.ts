import { db } from '../../../db/index.js'
import type { GitCtx } from '../../gitlab-client.js'
import { connectionApi, getTargetRow, targetCtx } from '../create/targets.js'
import { GitlabWriteError, gitlabCall, readFile } from '../gitlab-write.js'
import { type CodeSettings, configured } from './settings.js'
import { CodeError } from './types.js'

/**
 * Hub as code, the Git side: the repository behind the settings (a GitLab connection or a GitLab
 * target, the project, the branch, the folder), reached only through the Hub's GitLab write
 * client (token in PRIVATE-TOKEN, redirects refused, errors without GitLab's text). Tests hand
 * the routes a fake CodeGit instead.
 */

export interface CommitAction {
  action: 'create' | 'update' | 'delete'
  path: string
  content?: string
}

export interface CodeGit {
  /** The branch's head commit; '' when the branch does not exist. */
  head(branch: string): Promise<string>
  /** Files under `folder` at `ref`, path relative to the folder → text. */
  files(folder: string, ref: string): Promise<Map<string, string>>
  /** One commit with these actions on `branch` (made from `startBranch` when given). */
  commit(o: {
    branch: string
    startBranch?: string
    message: string
    actions: CommitAction[]
  }): Promise<string>
  openMergeRequest(o: {
    source: string
    target: string
    title: string
    description: string
  }): Promise<{ iid: number; web_url: string | null }>
  comment(iid: number, body: string): Promise<void>
  mergeRequest(iid: number): Promise<{
    iid: number
    state: string
    target_branch: string
    sha: string
    web_url: string | null
  } | null>
  /** Where the repository is, for the page (no token). */
  where(): { base: string; project: string }
}

/** At most this many files are read from the folder (a plan reads YAML and the README only). */
export const MAX_FILES = 400
export const MAX_FILE_BYTES = 1024 * 1024

const enc = (s: string) => encodeURIComponent(s)
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}

/** The GitLab context the settings point at (token opened only here, never stored). */
export async function codeGitCtx(s: CodeSettings): Promise<GitCtx> {
  if (!configured(s))
    throw new CodeError(
      'NOT_SET_UP',
      'Hub as code is not set up: choose the repository first.',
      409
    )
  if (s.source === 'target') {
    const row = await getTargetRow(Number(s.source_id))
    if (!row) throw new CodeError('BAD_SOURCE', 'The GitLab target is gone.', 409)
    if (!row.secret)
      throw new CodeError(
        'NO_TOKEN',
        row.connection?.problem ?? 'The GitLab target has no token.',
        409
      )
    return targetCtx(row, s.project)
  }
  const c = (await db('nivaro_hub_connections')
    .where({ id: s.source_id })
    .first('provider', 'status', 'config', 'name')) as
    | { provider: string; status: string; config: unknown; name: string }
    | undefined
  if (!c || c.provider !== 'gitlab')
    throw new CodeError('BAD_SOURCE', 'The GitLab connection is gone.', 409)
  if (c.status === 'disabled')
    throw new CodeError('BAD_SOURCE', `The connection ${c.name} is disabled.`, 409)
  let config: Record<string, unknown> = {}
  try {
    config = obj(typeof c.config === 'string' ? JSON.parse(c.config) : c.config)
  } catch {
    config = {}
  }
  const api = connectionApi(config)
  if (!api)
    throw new CodeError('BAD_SOURCE', `The connection ${c.name} has no GitLab address.`, 409)
  const { openConnectionSecrets } = await import('../providers/store.js')
  let token: string | undefined
  try {
    token = (await openConnectionSecrets({ id: Number(s.source_id) })).token
  } catch {
    token = undefined
  }
  if (!token)
    throw new CodeError('NO_TOKEN', `The connection ${c.name} has no readable token.`, 409)
  return {
    provider: 'gitlab',
    base: api.replace(/\/+$/, '').replace(/\/api\/v4$/, ''),
    project: s.project,
    token,
    ref: null
  }
}

/** The real repository (GitLab REST through the Hub's write client). */
export function gitlabCodeGit(ctx: GitCtx): CodeGit {
  return {
    where: () => ({ base: ctx.base, project: ctx.project }),
    async head(branch) {
      const res = await gitlabCall(ctx, 'codeHead', `/repository/branches/${enc(branch)}`, {
        allow: [404]
      })
      if (res.status === 404) return ''
      return String(obj(obj(res.body).commit).id ?? '')
    },
    async files(folder, ref) {
      const paths: string[] = []
      for (let page = 1; page <= 20; page++) {
        const res = await gitlabCall(
          ctx,
          'codeTree',
          `/repository/tree?path=${enc(folder)}&ref=${enc(ref)}&recursive=true&per_page=100&page=${page}`,
          { allow: [404] }
        )
        if (res.status === 404) break
        const list = Array.isArray(res.body) ? (res.body as Array<Record<string, unknown>>) : []
        for (const e of list) if (e.type === 'blob') paths.push(String(e.path))
        if (list.length < 100) break
      }
      const wanted = paths.filter((p) => /\.(ya?ml|md)$/i.test(p))
      if (wanted.length > MAX_FILES)
        throw new CodeError('TOO_MANY_FILES', `The folder holds more than ${MAX_FILES} files.`, 409)
      const out = new Map<string, string>()
      for (const p of wanted) {
        const text = await readFile(ctx, p, ref)
        if (text == null) continue
        if (Buffer.byteLength(text) > MAX_FILE_BYTES)
          throw new CodeError('FILE_TOO_BIG', `${p} is larger than 1 MB.`, 409)
        out.set(p.slice(folder.length + 1), text)
      }
      return out
    },
    async commit(o) {
      const res = await gitlabCall(ctx, 'codeCommit', '/repository/commits', {
        method: 'POST',
        body: {
          branch: o.branch,
          ...(o.startBranch ? { start_branch: o.startBranch } : {}),
          commit_message: o.message,
          actions: o.actions.map((a) => ({
            action: a.action,
            file_path: a.path,
            ...(a.content !== undefined ? { content: a.content } : {})
          }))
        }
      })
      const sha = String(obj(res.body).id ?? '')
      if (!sha)
        throw new GitlabWriteError('GITLAB_BAD_ANSWER', 'GitLab named no commit', {
          step: 'codeCommit'
        })
      return sha
    },
    async openMergeRequest(o) {
      const res = await gitlabCall(ctx, 'codeMergeRequest', '/merge_requests', {
        method: 'POST',
        body: {
          source_branch: o.source,
          target_branch: o.target,
          title: o.title,
          description: o.description,
          remove_source_branch: true
        }
      })
      const mr = obj(res.body)
      const iid = Number(mr.iid)
      if (!Number.isSafeInteger(iid) || iid < 1)
        throw new GitlabWriteError('GITLAB_BAD_ANSWER', 'GitLab answered no merge request number', {
          step: 'codeMergeRequest'
        })
      return { iid, web_url: typeof mr.web_url === 'string' ? mr.web_url : null }
    },
    async comment(iid, body) {
      await gitlabCall(ctx, 'codeComment', `/merge_requests/${iid}/notes`, {
        method: 'POST',
        body: { body }
      })
    },
    async mergeRequest(iid) {
      const res = await gitlabCall(ctx, 'codeReadMergeRequest', `/merge_requests/${iid}`, {
        allow: [404]
      })
      if (res.status === 404) return null
      const mr = obj(res.body)
      return {
        iid,
        state: String(mr.state ?? ''),
        target_branch: String(mr.target_branch ?? ''),
        sha: String(mr.sha ?? ''),
        web_url: typeof mr.web_url === 'string' ? mr.web_url : null
      }
    }
  }
}

/** Files to write so the folder holds exactly `want` (files the Hub does not write are kept). */
export function commitActions(
  folder: string,
  have: Map<string, string>,
  want: Map<string, string>
): CommitAction[] {
  const out: CommitAction[] = []
  for (const [p, text] of want) {
    const cur = have.get(p)
    if (cur === undefined) out.push({ action: 'create', path: `${folder}/${p}`, content: text })
    else if (cur !== text) out.push({ action: 'update', path: `${folder}/${p}`, content: text })
  }
  // Only files the Hub itself writes are removed: YAML under the layout it reads, and README.md.
  for (const p of have.keys())
    if (!want.has(p) && (/\.ya?ml$/.test(p) || p === 'README.md'))
      out.push({ action: 'delete', path: `${folder}/${p}` })
  return out.sort((a, b) => a.path.localeCompare(b.path))
}
