// Hub deploy location (AWS): the EC2 boot script (user data).
//
// It installs Docker, makes a single-node swarm, makes the agent's TLS key and
// self-signed certificate ON the host (the key never leaves the machine), prints
// the certificate fingerprint to the serial console (the Hub pins it from the
// console output), then deploys Traefik + the Hub agent. It carries NO secret:
// only the enrol hash, so the agent can be claimed once by whoever holds the
// matching enrol token (the agent writes the issued token into its state dir).
// The OS patches itself: dnf follows the newest Amazon Linux 2023 release (AL2023 otherwise locks
// dnf to the AMI's own release, which gets no new fixes) and dnf-automatic installs security
// updates daily, never rebooting by itself. Reboots (Hub agent 0.2.8) go through a FIXED file
// contract, never a shell the agent could reach: `nivaro-host-status.timer` writes the reboot
// status into HOST_DIR (inside the agent's state folder) and `nivaro-reboot.path` reboots once on
// a fresh request that names the current boot (packages/hub-agent/src/host.ts, hostUnits below).
// Every interpolated value is validated first; the output is a pure function of
// the input so the plan hash stays stable.
//
// Azure deploy locations (Hub program 2, idea #11) boot Ubuntu 24.04 LTS (`os: 'ubuntu'`): apt
// installs Docker (Ubuntu's docker.io) and openssl, unattended-upgrades installs security updates
// daily with automatic reboots off, the reboot contract reads Ubuntu's /var/run/reboot-required
// (or a newer installed kernel) and re-checks after each apt-daily-upgrade run, and the
// fingerprint line goes to both /dev/console and /dev/ttyS0 (Azure's serial console log). Without
// `os` (every AWS location) the script is byte for byte what it was.

export type LocationUserDataInput = {
  /** The box's OS: Amazon Linux 2023 (AWS, the default) or Ubuntu 24.04 LTS (Azure). */
  os?: 'al2023' | 'ubuntu'
  agentImage: string
  traefikImage: string
  tlsMode: 'letsencrypt' | 'load_balancer'
  acmeEmail: string | null
  domain: string
  hubImageRepo: string
  redisImage: string
  postgresImage: string
  enrolHash: string
  agentPort: number
  selfImages: string[]
  /**
   * Load balancer mode: the IPv4 CIDRs Traefik trusts X-Forwarded-* from: the load balancer's own
   * subnets (its nodes take addresses there), never the whole VPC. Without it Traefik drops the
   * balancer's `X-Forwarded-Proto: https` and apps build http links and judge their cookies
   * insecure. The plan refuses one that overlaps DOCKER_ADDRESS_RANGE. Unused in letsencrypt mode.
   */
  trustedProxies?: string[]
}

/**
 * Docker's own addresses on a location box, outside every range the plan lets Traefik trust and
 * every VPC block it builds in (plan.ts refuses an overlap, ADDRESS_POOL_OVERLAP): an app
 * container must never hold an address Traefik trusts forwarded headers from, and must still
 * reach VPC hosts (RDS) by their own addresses. Docker's defaults (10.0.0.0/8 for swarm overlays,
 * 172.17-31.x and 192.168.x for bridges) are the blocks VPCs use most (the default VPC is
 * 172.31.0.0/16). 100.64.0.0/10 is the carrier-grade NAT space: AWS allows it in a VPC but it is
 * rarely used there, and it never appears as a public address.
 *   overlay   swarm networks (ingress and every stack's overlay): `docker swarm init
 *             --default-addr-pool`;
 *   bridge    docker0 and docker_gwbridge (a container's path to the host's own ports):
 *             daemon.json `bip` and `default-address-pools`.
 */
export const DOCKER_OVERLAY_POOL = '100.64.0.0/16'
/** Bridge networks; docker0 takes DOCKER_BRIDGE_IP, just outside it, so the two never collide. */
export const DOCKER_BRIDGE_POOL = '100.65.0.0/17'
const DOCKER_BRIDGE_IP = '100.65.128.1/24'
/** Every Docker address above: what a trusted range or a VPC block must not overlap. */
export const DOCKER_ADDRESS_RANGE = '100.64.0.0/15'
const POOL_MASK = 24

/** An IPv4 CIDR's first and last address as numbers; null when it is not `a.b.c.d/n`. */
function cidrSpan(c: string): [number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(c)
  if (!m) return null
  const o = m.slice(1, 5).map(Number)
  const prefix = Number(m[5])
  if (o.some((x) => x > 255) || prefix > 32) return null
  const n = o[0] * 2 ** 24 + o[1] * 2 ** 16 + o[2] * 2 ** 8 + o[3]
  const size = 2 ** (32 - prefix)
  const start = n - (n % size)
  return [start, start + size - 1]
}

/** True when two IPv4 CIDRs share any address (false when either is not a CIDR). */
export function cidrsOverlap(a: string, b: string): boolean {
  const x = cidrSpan(a)
  const y = cidrSpan(b)
  return !!x && !!y && x[0] <= y[1] && y[0] <= x[1]
}

const STATE_DIR = '/var/lib/nivaro-hub-agent/state'
/** Host upkeep folder (agent 0.2.8 HUB_AGENT_HOST_DIR): status.json in, reboot.request out. */
export const HOST_DIR = `${STATE_DIR}/host`
/** Host-only state (never mounted into a container): since when a reboot has been needed. */
const HOST_STATE_DIR = '/var/lib/nivaro-host'
const EXT_DIR = '/srv/nivaro-hub/extensions'
const ACME_DIR = '/var/lib/nivaro-traefik'
const STACK = 'nivaro-hub-agent'
const RESOLVER = 'letsencrypt'

const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/
// Same shape as the agent's REPO_RE (packages/hub-agent/src/config.ts): no `..`, no empty parts.
const COMPONENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*'
const HOST =
  '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::[0-9]{1,5})?'
const REPO_REF = new RegExp(`^(?:${HOST}/)?${COMPONENT}(?:/${COMPONENT})*$`)
// repository, optional :tag, and a mandatory digest (the agent refuses an unpinned redis/postgres
// image and would boot-loop, so every image here must be pinned).
const IMAGE_REF = new RegExp(
  `^((?:${HOST}/)?${COMPONENT}(?:/${COMPONENT})*)(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?@sha256:[0-9a-f]{64}$`
)
const EMAIL = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/
const OCTET = '(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)'
const IPV4_CIDR = new RegExp(`^${OCTET}(?:\\.${OCTET}){3}/(?:3[0-2]|[12]?\\d)$`)

function bad(what: string): never {
  throw new Error(`user data: ${what} is not valid`)
}

function dnsName(v: string): string {
  const d = v.trim().toLowerCase()
  if (d.length === 0 || d.length > 253) bad('domain')
  if (!d.split('.').every((l) => DNS_LABEL.test(l))) bad('domain')
  return d
}

// A JSON string is a valid YAML scalar and cannot be coerced into a number or boolean.
const q = (v: string) => JSON.stringify(v)

function image(v: string, what: string): string {
  if (!IMAGE_REF.test(v) || v.length > 300) bad(`${what} (a digest-pinned reference is required)`)
  return v
}

/**
 * The host side of agent 0.2.8's reboot contract: two fixed scripts and their units. Nothing in
 * them is taken from the request beyond comparing its boot id with the running one.
 *   nivaro-host-status  writes HOST_DIR/status.json (built in HOST_STATE_DIR, renamed in: a link
 *                       the container planted is replaced, never followed): `dnf needs-restarting
 *                       -r` (or a default kernel that differs from the running one), since when
 *                       (kept in HOST_STATE_DIR, out of the container's reach), kernels, boot id
 *                       and boot time. Timer: 2 min after boot, every 30 min, and after each
 *                       dnf-automatic run (a drop-in).
 *   nivaro-reboot       on HOST_DIR/reboot.request: reads ≤ 512 bytes, deletes it, and reboots
 *                       only when it is a plain file < 15 min old naming the boot it is read in.
 * String.raw: the backslashes are the shell's; only the two folders are interpolated.
 */
const HOST_UNITS = String.raw`install -d -m 0700 ${HOST_DIR} ${HOST_STATE_DIR}
cat > /usr/local/sbin/nivaro-host-status <<'NIVARO_HS'
#!/bin/bash
set -u
D=${HOST_DIR}
K=${HOST_STATE_DIR}
clean() { tr -cd 'A-Za-z0-9._+~-' | cut -c1-128; }
now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
run=$(uname -r | clean)
inst=$(grubby --default-kernel 2>/dev/null | sed 's|.*/vmlinuz-||' | clean)
need=false
dnf -q needs-restarting -r >/dev/null 2>&1
case $? in 0) ;; 1) need=true ;; *) need=null ;; esac
[ -n "$inst" ] && [ "$inst" != "$run" ] && need=true
since=null
if [ "$need" = true ]; then
  [ -s $K/reboot-since ] || echo "$now" > $K/reboot-since
  s=$(grep -m1 -E '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$' $K/reboot-since)
  [ -n "$s" ] && since="\"$s\""
elif [ "$need" = false ]; then
  rm -f $K/reboot-since
fi
boot=$(tr -cd 'a-f0-9-' < /proc/sys/kernel/random/boot_id)
up=$(cut -d. -f1 /proc/uptime)
booted=$(date -u -d "@$(( $(date +%s) - up ))" +%Y-%m-%dT%H:%M:%SZ)
ik=null; [ -n "$inst" ] && ik="\"$inst\""
printf '{"v":1,"checked_at":"%s","reboot_required":%s,"since":%s,"running_kernel":"%s","installed_kernel":%s,"boot_id":"%s","booted_at":"%s"}\n' \
  "$now" "$need" "$since" "$run" "$ik" "$boot" "$booted" > $K/status.json.tmp && mv -f $K/status.json.tmp $D/status.json
NIVARO_HS
cat > /usr/local/sbin/nivaro-reboot <<'NIVARO_RB'
#!/bin/bash
set -u
R=${HOST_DIR}/reboot.request
[ -f $R ] && [ ! -L $R ] || { rm -f $R; exit 0; }
body=$(head -c 512 $R)
fresh=$(find $R -mmin -15)
rm -f $R
boot=$(tr -cd 'a-f0-9-' < /proc/sys/kernel/random/boot_id)
want=$(printf '%s' "$body" | sed -n 's/.*"boot_id":"\([a-f0-9-]*\)".*/\1/p')
[ -n "$fresh" ] && [ -n "$boot" ] && [ "$want" = "$boot" ] || exit 0
logger -t nivaro-reboot 'Rebooting for the Nivaro Hub'
systemctl reboot
NIVARO_RB
chmod 0700 /usr/local/sbin/nivaro-host-status /usr/local/sbin/nivaro-reboot
cat > /etc/systemd/system/nivaro-host-status.service <<'NIVARO_U'
[Unit]
Description=Nivaro Hub host status
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/nivaro-host-status
NIVARO_U
cat > /etc/systemd/system/nivaro-host-status.timer <<'NIVARO_U'
[Unit]
Description=Nivaro Hub host status
[Timer]
OnBootSec=2min
OnUnitActiveSec=30min
[Install]
WantedBy=timers.target
NIVARO_U
cat > /etc/systemd/system/nivaro-reboot.service <<'NIVARO_U'
[Unit]
Description=Nivaro Hub reboot request
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/nivaro-reboot
NIVARO_U
cat > /etc/systemd/system/nivaro-reboot.path <<'NIVARO_U'
[Unit]
Description=Nivaro Hub reboot request
[Path]
PathExists=${HOST_DIR}/reboot.request
[Install]
WantedBy=paths.target
NIVARO_U
mkdir -p /etc/systemd/system/dnf-automatic-install.service.d
printf '[Service]\nExecStartPost=-/usr/local/sbin/nivaro-host-status\n' > /etc/systemd/system/dnf-automatic-install.service.d/nivaro.conf
systemctl daemon-reload
systemctl enable --now nivaro-host-status.timer nivaro-reboot.path
`

/** HOST_UNITS on Ubuntu: apt's reboot marker and kernels, and the apt-daily-upgrade drop-in. */
function swapOnce(text: string, from: string, to: string): string {
  if (text.split(from).length !== 2) throw new Error(`user data: host units drifted (${from})`)
  return text.replace(from, to)
}
const HOST_UNITS_UBUNTU = [
  [
    `inst=$(grubby --default-kernel 2>/dev/null | sed 's|.*/vmlinuz-||' | clean)`,
    `inst=$(ls -1 /boot/vmlinuz-* 2>/dev/null | sed 's|.*/vmlinuz-||' | sort -V | tail -n 1 | clean)`
  ],
  [
    `dnf -q needs-restarting -r >/dev/null 2>&1
case $? in 0) ;; 1) need=true ;; *) need=null ;; esac`,
    `[ -f /var/run/reboot-required ] && need=true`
  ],
  [
    `mkdir -p /etc/systemd/system/dnf-automatic-install.service.d
printf '[Service]\\nExecStartPost=-/usr/local/sbin/nivaro-host-status\\n' > /etc/systemd/system/dnf-automatic-install.service.d/nivaro.conf`,
    `mkdir -p /etc/systemd/system/apt-daily-upgrade.service.d
printf '[Service]\\nExecStartPost=-/usr/local/sbin/nivaro-host-status\\n' > /etc/systemd/system/apt-daily-upgrade.service.d/nivaro.conf`
  ]
].reduce((t, [from, to]) => swapOnce(t, from, to), HOST_UNITS)

/**
 * Ubuntu (Azure): a command that fails stops the script (set -e), and the trap first prints
 * `NIVARO_BOOT_FAILED=<line>` to the serial console, so the build's wait step stops at once with
 * the console's last lines (BOOT_SCRIPT_FAILED) instead of waiting out its deadline while the
 * machine bills. The line number is the only value in it.
 */
export const BOOT_FAILED_MARKER = 'NIVARO_BOOT_FAILED'
const UBUNTU_FAIL_MARKER = `trap 'echo "${BOOT_FAILED_MARKER}=line $LINENO" > /dev/console || true; echo "${BOOT_FAILED_MARKER}=line $LINENO" > /dev/ttyS0 || true' ERR

`

/** The package and update setup for each OS (before the host units). */
const PACKAGES = {
  al2023: `mkdir -p /etc/dnf/vars
echo latest > /etc/dnf/vars/releasever
dnf install -y docker dnf-automatic openssl
# needs-restarting (dnf-plugins-core, already on AL2023): never fails the build; without it the
# host reports "reboot needed" from the kernels alone.
dnf install -y dnf-plugins-core || true
for kv in 'upgrade_type = security' 'apply_updates = yes' 'reboot = never'; do
  k=\${kv%% *}
  if grep -q "^$k *=" /etc/dnf/automatic.conf; then
    sed -i "s/^$k *=.*/$kv/" /etc/dnf/automatic.conf
  else
    sed -i "/^\\[commands\\]/a $kv" /etc/dnf/automatic.conf
  fi
done
systemctl enable --now dnf-automatic-install.timer
`,
  ubuntu: `export DEBIAN_FRONTEND=noninteractive
# A fresh Ubuntu image runs apt-daily / unattended-upgrades in its first minutes: wait for their
# dpkg lock (up to 10 minutes) instead of failing on it.
apt-get -o DPkg::Lock::Timeout=600 update -y
apt-get -o DPkg::Lock::Timeout=600 install -y docker.io openssl unattended-upgrades
# Security updates every day (Ubuntu's default origins), never a reboot by itself.
cat > /etc/apt/apt.conf.d/52nivaro-upgrades <<'NIVARO_APT'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
Unattended-Upgrade::Automatic-Reboot "false";
NIVARO_APT
systemctl enable --now unattended-upgrades apt-daily-upgrade.timer || true
`
} as const

export function renderUserData(i: LocationUserDataInput): string {
  const os = i.os ?? 'al2023'
  if (os !== 'al2023' && os !== 'ubuntu') bad('os')
  const domain = dnsName(i.domain)
  const agentImage = image(i.agentImage, 'agent image')
  const traefikImage = image(i.traefikImage, 'traefik image')
  const redisImage = image(i.redisImage, 'redis image')
  const postgresImage = image(i.postgresImage, 'postgres image')
  if (!REPO_REF.test(i.hubImageRepo)) bad('app image repository')
  if (i.selfImages.length === 0) bad('self image list')
  const selfImages = i.selfImages.map((r) => (REPO_REF.test(r) ? r : bad('self image')))
  if (!/^[0-9a-f]{64}$/.test(i.enrolHash)) bad('enrol hash')
  if (!Number.isInteger(i.agentPort) || i.agentPort < 1 || i.agentPort > 65535) bad('agent port')
  const lb = i.tlsMode === 'load_balancer'
  if (!lb && i.tlsMode !== 'letsencrypt') bad('tls mode')
  const email = i.acmeEmail?.trim() ?? null
  if (!lb && (email === null || !EMAIL.test(email) || email.length > 254)) bad('acme email')
  const trusted = lb ? (i.trustedProxies ?? []) : []
  if (
    lb &&
    (trusted.length === 0 ||
      trusted.length > 10 ||
      // a container must never hold a trusted address (plan.ts refuses this first)
      !trusted.every((c) => IPV4_CIDR.test(c) && !cidrsOverlap(c, DOCKER_ADDRESS_RANGE)))
  )
    bad('trusted proxy CIDRs')

  const traefikArgs = [
    '--providers.swarm=true',
    '--providers.swarm.endpoint=unix:///var/run/docker.sock',
    '--providers.swarm.exposedbydefault=false',
    '--providers.swarm.network=edge',
    '--entrypoints.web.address=:80',
    // Health answer for the load balancer's target group (any other path on an unknown host is a
    // 404, which would leave the only target unhealthy). Harmless in letsencrypt mode.
    '--ping=true',
    '--ping.entryPoint=web',
    ...(lb
      ? [
          // The load balancer ends TLS: trust its X-Forwarded-Proto (and -For) from its own
          // subnets only. Traefik publishes in host mode, so it sees the balancer's real address;
          // only the load balancer's group reaches port 80 from the VPC, and Docker's own
          // addresses (containers) sit outside these ranges (DOCKER_ADDRESS_RANGE).
          `--entrypoints.web.forwardedHeaders.trustedIPs=${trusted.join(',')}`
        ]
      : [
          '--entrypoints.websecure.address=:443',
          '--entrypoints.web.http.redirections.entrypoint.to=websecure',
          '--entrypoints.web.http.redirections.entrypoint.scheme=https',
          `--certificatesresolvers.${RESOLVER}.acme.email=${email}`,
          `--certificatesresolvers.${RESOLVER}.acme.storage=/acme/acme.json`,
          `--certificatesresolvers.${RESOLVER}.acme.httpchallenge=true`,
          `--certificatesresolvers.${RESOLVER}.acme.httpchallenge.entrypoint=web`
        ])
  ]

  const traefikPorts = [
    '      - {target: 80, published: 80, protocol: tcp, mode: host}',
    ...(lb ? [] : ['      - {target: 443, published: 443, protocol: tcp, mode: host}'])
  ]

  const stack = `services:
  traefik:
    image: ${traefikImage}
    command:
${traefikArgs.map((a) => `      - ${a}`).join('\n')}
    ports:
${traefikPorts.join('\n')}
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
${lb ? '' : `      - ${ACME_DIR}:/acme\n`}    networks:
      - edge
    deploy:
      replicas: 1
      placement:
        constraints:
          - node.role == manager
      restart_policy:
        condition: any
  agent:
    image: ${agentImage}
    environment:
      HUB_AGENT_LISTEN: 0.0.0.0:${i.agentPort}
      HUB_AGENT_TLS_CERT_FILE: ${STATE_DIR}/agent.crt
      HUB_AGENT_TLS_KEY_FILE: ${STATE_DIR}/agent.key
      HUB_AGENT_TOKEN_FILE: ${STATE_DIR}/token
      HUB_AGENT_STATE_DIR: ${STATE_DIR}
      HUB_AGENT_ENROL_HASH: ${q(i.enrolHash)}
      HUB_AGENT_IMAGES: ${q(i.hubImageRepo)}
      HUB_AGENT_HOST_SUFFIXES: ${q(`.${domain}`)}
      HUB_AGENT_REDIS_IMAGE: ${q(redisImage)}
      HUB_AGENT_POSTGRES_IMAGE: ${q(postgresImage)}
      HUB_AGENT_EDGE: traefik
      HUB_AGENT_EDGE_NETWORK: edge
      HUB_AGENT_ENTRYPOINTS: ${lb ? 'web' : 'websecure'}
      HUB_AGENT_TRAEFIK_VERSION: "3"
      HUB_AGENT_EDGE_TLS: "${lb ? 'off' : 'on'}"
${lb ? '' : `      HUB_AGENT_CERT_RESOLVER: ${RESOLVER}\n`}      HUB_AGENT_EXTENSIONS_ROOT: ${EXT_DIR}
      HUB_AGENT_EXTENSIONS_HOST_ROOT: ${EXT_DIR}
      HUB_AGENT_SELF_UPDATE: "1"
      HUB_AGENT_SELF_IMAGES: ${q(selfImages.join(','))}
      HUB_AGENT_SELF_SERVICE: ${STACK}_agent
      HUB_AGENT_TRAEFIK_SERVICE: ${STACK}_traefik
      HUB_AGENT_HOST_DIR: ${HOST_DIR}
    ports:
      - {target: ${i.agentPort}, published: ${i.agentPort}, protocol: tcp, mode: host}
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ${STATE_DIR}:${STATE_DIR}
      - ${EXT_DIR}:${EXT_DIR}
    networks:
      - edge
    healthcheck:
      test: ["CMD", "node", "dist/healthcheck.js"]
      interval: 30s
      timeout: 15s
      retries: 3
      start_period: 30s
    read_only: true
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    tmpfs:
      - /tmp
    stop_grace_period: 15s
    deploy:
      replicas: 1
      placement:
        constraints:
          - node.role == manager
      restart_policy:
        condition: any
        delay: 5s
networks:
  edge:
    name: edge
    driver: overlay
    attachable: true
`

  return `#!/bin/bash
set -euo pipefail

${os === 'ubuntu' ? UBUNTU_FAIL_MARKER : ''}${PACKAGES[os]}${os === 'ubuntu' ? HOST_UNITS_UBUNTU : HOST_UNITS}# Docker's bridges outside the VPC blocks and the trusted ranges (DOCKER_ADDRESS_RANGE).
mkdir -p /etc/docker
cat > /etc/docker/daemon.json <<'NIVARO_DOCKER'
{"bip": "${DOCKER_BRIDGE_IP}", "default-address-pools": [{"base": "${DOCKER_BRIDGE_POOL}", "size": ${POOL_MASK}}]}
NIVARO_DOCKER
systemctl enable --now docker

docker swarm init --advertise-addr "$(hostname -I | awk '{print $1}')" \\
  --default-addr-pool ${DOCKER_OVERLAY_POOL} --default-addr-pool-mask-length ${POOL_MASK} || true

install -d -m 0700 ${STATE_DIR}
install -d -m 0755 ${EXT_DIR}
${lb ? '' : `install -d -m 0700 ${ACME_DIR}\ntouch ${ACME_DIR}/acme.json\nchmod 0600 ${ACME_DIR}/acme.json\n`}
if [ ! -s ${STATE_DIR}/agent.crt ]; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \\
    -subj /CN=nivaro-hub-agent -keyout ${STATE_DIR}/agent.key -out ${STATE_DIR}/agent.crt
  chmod 0600 ${STATE_DIR}/agent.key
fi

fp=$(openssl x509 -in ${STATE_DIR}/agent.crt -noout -fingerprint -sha256 | cut -d= -f2 | tr -d : | tr A-F a-f)
echo "NIVARO_AGENT_FINGERPRINT=sha256:$fp" > /dev/console || true
${os === 'ubuntu' ? 'echo "NIVARO_AGENT_FINGERPRINT=sha256:$fp" > /dev/ttyS0 || true\n' : ''}
cat > /root/${STACK}.yml <<'NIVARO_STACK'
${stack}NIVARO_STACK

docker stack deploy --with-registry-auth -c /root/${STACK}.yml ${STACK}
`
}
