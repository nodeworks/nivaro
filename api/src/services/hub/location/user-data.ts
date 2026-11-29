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
// updates daily, never rebooting.
// Every interpolated value is validated first; the output is a pure function of
// the input so the plan hash stays stable.

export type LocationUserDataInput = {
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
   * Load balancer mode: the IPv4 CIDRs Traefik trusts X-Forwarded-* from (the VPC, where the load
   * balancer's addresses are). Without it Traefik drops the balancer's `X-Forwarded-Proto: https`
   * and apps build http links and judge their cookies insecure. Unused in letsencrypt mode.
   */
  trustedProxies?: string[]
}

const STATE_DIR = '/var/lib/nivaro-hub-agent/state'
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

export function renderUserData(i: LocationUserDataInput): string {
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
    (trusted.length === 0 || trusted.length > 10 || !trusted.every((c) => IPV4_CIDR.test(c)))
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
          // The load balancer ends TLS: trust its X-Forwarded-Proto (and -For) from the VPC only.
          // Only the load balancer's group reaches port 80, so nothing else can claim to be it.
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

mkdir -p /etc/dnf/vars
echo latest > /etc/dnf/vars/releasever
dnf install -y docker dnf-automatic openssl
for kv in 'upgrade_type = security' 'apply_updates = yes' 'reboot = never'; do
  k=\${kv%% *}
  if grep -q "^$k *=" /etc/dnf/automatic.conf; then
    sed -i "s/^$k *=.*/$kv/" /etc/dnf/automatic.conf
  else
    sed -i "/^\\[commands\\]/a $kv" /etc/dnf/automatic.conf
  fi
done
systemctl enable --now dnf-automatic-install.timer
systemctl enable --now docker

docker swarm init --advertise-addr "$(hostname -I | awk '{print $1}')" || true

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

cat > /root/${STACK}.yml <<'NIVARO_STACK'
${stack}NIVARO_STACK

docker stack deploy --with-registry-auth -c /root/${STACK}.yml ${STACK}
`
}
