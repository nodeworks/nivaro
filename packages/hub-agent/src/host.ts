/**
 * Host upkeep (0.2.8): whether the machine needs a reboot, and asking it to reboot — through a
 * FIXED file contract with two systemd units the Hub's boot script installs on a box it built
 * (api services/hub/location/user-data.ts), never by running anything on the host:
 *
 *   <HUB_AGENT_HOST_DIR>/status.json      written by the host (nivaro-host-status.timer, every
 *                                         30 min, after every dnf-automatic run, 2 min after
 *                                         boot): `dnf needs-restarting -r`, kernels, boot time,
 *                                         since when a reboot is needed. The agent only reads it
 *                                         (8 KB cap, strict shape; anything else = unreadable).
 *   <HUB_AGENT_HOST_DIR>/reboot.request   written by the agent (POST /v1/host/reboot). The host's
 *                                         nivaro-reboot.path picks it up; its service reboots only
 *                                         when the request is younger than 15 minutes AND names
 *                                         the boot it is read in, and deletes it first, so one
 *                                         request reboots the box at most once.
 *
 * The boot id the agent reports is read by the agent itself (`/proc/sys/kernel/random/boot_id`
 * is the host's, not namespaced), so the Hub can tell a new boot from an old one without
 * trusting the status file. Without HUB_AGENT_HOST_DIR (a hand-run agent) health answers
 * `host: null` and the route is 404.
 */
import nodeFs from 'node:fs'
import os from 'node:os'

export const HOST_STATUS_FILE = 'status.json'
export const REBOOT_REQUEST_FILE = 'reboot.request'
export const HOST_STATUS_MAX_BYTES = 8 * 1024
/** A request older than this is ignored by the host (and no longer blocks a new one). */
export const REBOOT_REQUEST_TTL_MS = 15 * 60_000
/** The timer writes every 30 minutes: a status older than this is `stale`. */
export const HOST_STATUS_STALE_MS = 2 * 60 * 60_000

export const BOOT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const KERNEL_RE = /^[A-Za-z0-9._+~-]{1,128}$/
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/

/** What the host writes (version 1). */
export type HostStatusV1 = {
  v: 1
  checked_at: string
  /** null: the host could not tell (dnf failed). */
  reboot_required: boolean | null
  /** When the host first saw that a reboot is needed; null when none is. */
  since: string | null
  running_kernel: string
  /** The kernel the next boot starts (grubby's default); null when unknown. */
  installed_kernel: string | null
  boot_id: string | null
  booted_at: string | null
}

/** Health's `host` block. */
export type HostReport = {
  /** ok | pending (no status yet) | unreadable (bad file) | stale (older than 2 h). */
  state: 'ok' | 'pending' | 'unreadable' | 'stale'
  reboot_required: boolean | null
  reboot_required_since: string | null
  /** The kernel the agent sees running (always the host's). */
  running_kernel: string
  installed_kernel: string | null
  /** The boot the agent is running in (read by the agent itself). */
  boot_id: string | null
  booted_at: string | null
  checked_at: string | null
  /** A request is waiting for the host (younger than 15 min): when it was written. */
  reboot_requested_at: string | null
}

export type HostFs = {
  readFile(path: string): string
  /** mtime of a file, or null when there is none. */
  mtime(path: string): number | null
  writeFile(path: string, data: string, mode: number): void
  rename(from: string, to: string): void
}

export const realHostFs: HostFs = {
  readFile: (p) => {
    const fd = nodeFs.openSync(p, 'r')
    try {
      const buf = Buffer.alloc(HOST_STATUS_MAX_BYTES + 1)
      const n = nodeFs.readSync(fd, buf, 0, buf.length, 0)
      return buf.subarray(0, n).toString('utf8')
    } finally {
      nodeFs.closeSync(fd)
    }
  },
  mtime: (p) => {
    try {
      const s = nodeFs.lstatSync(p)
      return s.isFile() ? s.mtimeMs : null
    } catch {
      return null
    }
  },
  writeFile: (p, data, mode) => nodeFs.writeFileSync(p, data, { mode }),
  rename: (a, b) => nodeFs.renameSync(a, b)
}

export type HostDeps = {
  fs?: HostFs
  now?: () => number
  /** The running boot's id; default reads /proc/sys/kernel/random/boot_id. */
  bootId?: () => string | null
  /** The running kernel; default os.release(). */
  kernel?: () => string
}

export function readBootId(): string | null {
  try {
    const v = nodeFs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
    return BOOT_ID_RE.test(v) ? v : null
  } catch {
    return null
  }
}

const isoOrNull = (v: unknown): string | null | undefined =>
  v === null ? null : typeof v === 'string' && ISO_RE.test(v) ? v : undefined

/** The status file's shape, or null for anything else (extra keys included). */
export function parseHostStatus(text: string): HostStatusV1 | null {
  if (Buffer.byteLength(text, 'utf8') > HOST_STATUS_MAX_BYTES) return null
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const keys = [
    'v',
    'checked_at',
    'reboot_required',
    'since',
    'running_kernel',
    'installed_kernel',
    'boot_id',
    'booted_at'
  ]
  if (Object.keys(o).some((k) => !keys.includes(k))) return null
  if (o.v !== 1) return null
  const checked = isoOrNull(o.checked_at)
  if (typeof checked !== 'string') return null
  const required = o.reboot_required
  if (required !== true && required !== false && required !== null) return null
  const since = isoOrNull(o.since ?? null)
  if (since === undefined) return null
  if (typeof o.running_kernel !== 'string' || !KERNEL_RE.test(o.running_kernel)) return null
  const installed = o.installed_kernel ?? null
  if (installed !== null && (typeof installed !== 'string' || !KERNEL_RE.test(installed)))
    return null
  const boot = o.boot_id ?? null
  if (boot !== null && (typeof boot !== 'string' || !BOOT_ID_RE.test(boot))) return null
  const booted = isoOrNull(o.booted_at ?? null)
  if (booted === undefined) return null
  return {
    v: 1,
    checked_at: checked,
    reboot_required: required,
    since: required === true ? since : null,
    running_kernel: o.running_kernel,
    installed_kernel: installed as string | null,
    boot_id: boot as string | null,
    booted_at: booted
  }
}

const join = (dir: string, file: string) => `${dir.replace(/\/+$/, '')}/${file}`

/** The waiting request's time, when one younger than the TTL is there. */
function pendingRequest(dir: string, fs: HostFs, now: number): number | null {
  const at = fs.mtime(join(dir, REBOOT_REQUEST_FILE))
  return at !== null && now - at < REBOOT_REQUEST_TTL_MS ? at : null
}

/** Health's `host` block for the folder. Never throws. */
export function hostReport(dir: string, deps: HostDeps = {}): HostReport {
  const fs = deps.fs ?? realHostFs
  const now = (deps.now ?? Date.now)()
  const bootId = (deps.bootId ?? readBootId)()
  const running = (deps.kernel ?? os.release)()
  const base: HostReport = {
    state: 'pending',
    reboot_required: null,
    reboot_required_since: null,
    running_kernel: KERNEL_RE.test(running) ? running : 'unknown',
    installed_kernel: null,
    boot_id: bootId,
    booted_at: null,
    checked_at: null,
    reboot_requested_at: null
  }
  const pending = pendingRequest(dir, fs, now)
  if (pending !== null) base.reboot_requested_at = new Date(pending).toISOString()
  const path = join(dir, HOST_STATUS_FILE)
  if (fs.mtime(path) === null) return base
  let text: string
  try {
    text = fs.readFile(path)
  } catch {
    return { ...base, state: 'unreadable' }
  }
  const s = parseHostStatus(text)
  if (!s) return { ...base, state: 'unreadable' }
  // A status written before this boot says nothing about it (the timer runs 2 min after boot).
  const otherBoot = s.boot_id !== null && bootId !== null && s.boot_id !== bootId
  const stale = otherBoot || now - Date.parse(s.checked_at) > HOST_STATUS_STALE_MS
  return {
    ...base,
    state: stale ? 'stale' : 'ok',
    reboot_required: otherBoot ? null : s.reboot_required,
    reboot_required_since: otherBoot ? null : s.since,
    installed_kernel: s.installed_kernel,
    booted_at: otherBoot ? null : s.booted_at,
    checked_at: s.checked_at
  }
}

export class HostRebootError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'HostRebootError'
  }
}

/**
 * POST /v1/host/reboot `{confirm: 'reboot', boot_id}`: writes the request for the host (a temp
 * file renamed into place, 0600). The boot id is a compare-and-set: the Hub names the boot it
 * planned against, so a request that arrives after the box already rebooted (BOOT_CHANGED) or
 * while one waits (REBOOT_PENDING) does nothing.
 */
export function requestReboot(
  dir: string,
  body: unknown,
  deps: HostDeps = {}
): { rebooting: true; boot_id: string } {
  const fs = deps.fs ?? realHostFs
  const now = (deps.now ?? Date.now)()
  const o =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null
  if (
    !o ||
    Object.keys(o).some((k) => k !== 'confirm' && k !== 'boot_id') ||
    o.confirm !== 'reboot' ||
    typeof o.boot_id !== 'string' ||
    !BOOT_ID_RE.test(o.boot_id)
  )
    throw new HostRebootError(
      400,
      'REBOOT_INVALID',
      "Send confirm: 'reboot' and the boot_id health reports"
    )
  const current = (deps.bootId ?? readBootId)()
  if (current === null)
    throw new HostRebootError(503, 'HOST_UNKNOWN', 'The agent cannot read the boot id')
  if (o.boot_id !== current)
    throw new HostRebootError(409, 'BOOT_CHANGED', 'The machine booted again since that boot id')
  if (pendingRequest(dir, fs, now) !== null)
    throw new HostRebootError(409, 'REBOOT_PENDING', 'A reboot request is already waiting')
  const file = join(dir, REBOOT_REQUEST_FILE)
  const tmp = `${file}.tmp`
  fs.writeFile(
    tmp,
    `${JSON.stringify({ boot_id: current, at: new Date(now).toISOString() })}\n`,
    0o600
  )
  fs.rename(tmp, file)
  return { rebooting: true, boot_id: current }
}
