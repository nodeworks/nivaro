// Boot script for an AWS deploy location: it carries the enrol hash and no secret.
import { describe, expect, it } from 'vitest'
import {
  cidrsOverlap,
  DOCKER_ADDRESS_RANGE,
  DOCKER_BRIDGE_POOL,
  DOCKER_OVERLAY_POOL,
  type LocationUserDataInput,
  renderUserData
} from '../../../services/hub/location/user-data.js'

const HASH = 'a'.repeat(64)
const D = (c: string) => `sha256:${c.repeat(64)}`

const base: LocationUserDataInput = {
  agentImage: `nodeworks/nivaro-hub-agent@${D('1')}`,
  traefikImage: `traefik@${D('2')}`,
  tlsMode: 'letsencrypt',
  acmeEmail: 'ops@example.com',
  domain: 'apps.example.com',
  hubImageRepo: 'nodeworks/nivaro',
  redisImage: `redis@${D('3')}`,
  postgresImage: `postgres@${D('4')}`,
  enrolHash: HASH,
  agentPort: 7480,
  selfImages: ['nodeworks/nivaro-hub-agent', 'traefik'],
  // used in load balancer mode only: the load balancer's two subnets
  trustedProxies: ['10.40.0.0/24', '10.40.1.0/24']
}

describe('renderUserData', () => {
  it('renders under 16 KB', () => {
    expect(Buffer.byteLength(renderUserData(base))).toBeLessThan(16 * 1024)
    expect(Buffer.byteLength(renderUserData({ ...base, tlsMode: 'load_balancer' }))).toBeLessThan(
      16 * 1024
    )
  })

  it('contains the enrol hash and never a token-like value', () => {
    const s = renderUserData(base)
    expect(s).toContain(`HUB_AGENT_ENROL_HASH: "${HASH}"`)
    expect(s).not.toContain('Bearer')
    const hex: string[] = s.match(/\b[0-9a-f]{64}\b/g) ?? []
    // the image digests are 64 hex too; everything else must be the one enrol hash
    const others = hex.filter((h) => h !== HASH && !/^([1-4])\1{63}$/.test(h))
    expect(others).toEqual([])
    expect(s).toContain('HUB_AGENT_TOKEN_FILE: /var/lib/nivaro-hub-agent/state/token')
  })

  it('letsencrypt mode has the resolver and edge tls on', () => {
    const s = renderUserData(base)
    expect(s).toContain('HUB_AGENT_EDGE_TLS: "on"')
    expect(s).toContain('HUB_AGENT_CERT_RESOLVER: letsencrypt')
    expect(s).toContain('certificatesresolvers.letsencrypt.acme.httpchallenge')
    expect(s).toContain('acme.email=ops@example.com')
    expect(s).toContain('entrypoints.websecure.address=:443')
  })

  it('load balancer mode has edge tls off and no resolver', () => {
    const s = renderUserData({ ...base, tlsMode: 'load_balancer', acmeEmail: null })
    expect(s).toContain('HUB_AGENT_EDGE_TLS: "off"')
    expect(s).not.toContain('CERT_RESOLVER')
    expect(s).not.toContain('acme')
    expect(s).not.toContain('websecure')
  })

  it('refuses letsencrypt without an email', () => {
    expect(() => renderUserData({ ...base, acmeEmail: null })).toThrow()
  })

  it('prints the fingerprint line to /dev/console', () => {
    const s = renderUserData(base)
    expect(s).toContain('NIVARO_AGENT_FINGERPRINT=sha256:')
    expect(s).toContain('/dev/console')
    expect(s).toContain('openssl x509')
    expect(s).toContain('ec_paramgen_curve:P-256')
    expect(s.startsWith('#!/bin/bash\nset -euo pipefail')).toBe(true)
    expect(s).toContain('dnf install -y docker dnf-automatic')
    expect(s).toContain('docker swarm init')
  })

  it('images are digest-pinned', () => {
    const s = renderUserData(base)
    for (const c of ['1', '2', '3', '4']) expect(s).toContain(`@sha256:${c.repeat(64)}`)
  })

  it('refuses an image that is not digest-pinned', () => {
    for (const k of ['agentImage', 'traefikImage', 'redisImage', 'postgresImage'] as const) {
      expect(() => renderUserData({ ...base, [k]: 'redis:7' })).toThrow()
      expect(() => renderUserData({ ...base, [k]: 'redis@sha256:abc' })).toThrow()
    }
  })

  it('names the edge network explicitly so stack prefixing cannot rename it', () => {
    const s = renderUserData(base)
    expect(s).toContain('networks:\n  edge:\n    name: edge\n    driver: overlay')
    expect(s).toContain('attachable: true')
  })

  it('validates self images and tolerates a console write failure', () => {
    expect(() => renderUserData({ ...base, selfImages: [] })).toThrow()
    expect(() => renderUserData({ ...base, selfImages: ['a/../b'] })).toThrow()
    expect(renderUserData(base)).toContain('> /dev/console || true')
  })

  it('same input renders the same bytes', () => {
    expect(renderUserData({ ...base })).toBe(renderUserData({ ...base }))
  })

  it('rejects a domain that is not a DNS name', () => {
    for (const domain of ['bad domain', 'a;rm -rf /', '', '-x.com', 'a..b', '$(id).com'])
      expect(() => renderUserData({ ...base, domain })).toThrow()
  })

  it('rejects hostile values elsewhere', () => {
    expect(() => renderUserData({ ...base, enrolHash: 'xyz' })).toThrow()
    expect(() => renderUserData({ ...base, agentPort: 70000 })).toThrow()
    expect(() => renderUserData({ ...base, agentImage: 'a b' })).toThrow()
    expect(() => renderUserData({ ...base, acmeEmail: 'a@b.com\nx' })).toThrow()
  })

  it('Traefik answers /ping on the web entrypoint in both modes (target group health)', () => {
    for (const tlsMode of ['letsencrypt', 'load_balancer'] as const) {
      const s = renderUserData({ ...base, tlsMode })
      expect(s).toContain('      - --ping=true\n')
      expect(s).toContain('      - --ping.entryPoint=web\n')
    }
  })

  it('load balancer mode trusts forwarded headers from exactly the given subnets; letsencrypt none', () => {
    const lb = renderUserData({ ...base, tlsMode: 'load_balancer', acmeEmail: null })
    expect(lb).toContain(
      '      - --entrypoints.web.forwardedHeaders.trustedIPs=10.40.0.0/24,10.40.1.0/24\n'
    )
    expect(lb.match(/trustedIPs=/g)).toHaveLength(1)
    expect(lb).not.toContain('forwardedHeaders.insecure')
    expect(renderUserData(base)).not.toContain('forwardedHeaders')
  })

  it('Docker takes its addresses from a fixed range outside the trusted ones, in both modes', () => {
    expect(DOCKER_ADDRESS_RANGE).toBe('100.64.0.0/15')
    expect(cidrsOverlap(DOCKER_OVERLAY_POOL, DOCKER_ADDRESS_RANGE)).toBe(true)
    expect(cidrsOverlap(DOCKER_BRIDGE_POOL, DOCKER_ADDRESS_RANGE)).toBe(true)
    for (const tlsMode of ['letsencrypt', 'load_balancer'] as const) {
      const s = renderUserData({ ...base, tlsMode })
      // swarm overlays (ingress, edge, every stack's network)
      expect(s).toContain(
        `--default-addr-pool ${DOCKER_OVERLAY_POOL} --default-addr-pool-mask-length 24`
      )
      // docker0 and docker_gwbridge (a container's way to the host's own port 80)
      expect(s).toContain(
        `{"bip": "100.65.128.1/24", "default-address-pools": [{"base": "${DOCKER_BRIDGE_POOL}", "size": 24}]}`
      )
      expect(cidrsOverlap('100.65.128.1/24', DOCKER_ADDRESS_RANGE)).toBe(true)
      expect(cidrsOverlap('100.65.128.1/24', DOCKER_BRIDGE_POOL)).toBe(false)
      // the daemon config is written before Docker starts, the pool given at swarm init
      expect(s.indexOf('/etc/docker/daemon.json')).toBeLessThan(
        s.indexOf('systemctl enable --now docker')
      )
      expect(s.indexOf('docker swarm init')).toBeLessThan(s.indexOf('--default-addr-pool '))
    }
  })

  it('cidrsOverlap', () => {
    expect(cidrsOverlap('10.0.0.0/16', '10.0.5.0/24')).toBe(true)
    expect(cidrsOverlap('100.64.0.0/15', '100.65.255.0/24')).toBe(true)
    expect(cidrsOverlap('100.64.0.0/15', '100.66.0.0/16')).toBe(false)
    expect(cidrsOverlap('100.64.0.0/15', '100.0.0.0/9')).toBe(true)
    expect(cidrsOverlap('10.0.0.0/16', 'x')).toBe(false)
  })

  it('load balancer mode refuses missing or hostile trusted CIDRs', () => {
    const lb = { ...base, tlsMode: 'load_balancer' as const, acmeEmail: null }
    for (const trustedProxies of [
      undefined,
      [],
      ['0.0.0.0'],
      ['10.0.0.0/33'],
      ['10.0.0.0/16 --api.insecure=true'],
      ['10.0.0.0/16,1.2.3.4/32'],
      // Docker's own range: a container would pass for the load balancer
      ['10.40.0.0/24', '100.64.3.0/24'],
      ['100.0.0.0/9']
    ])
      expect(() => renderUserData({ ...lb, trustedProxies }), String(trustedProxies)).toThrow()
  })

  it('security updates come from the newest AL2023 release, applied daily, never rebooting', () => {
    const s = renderUserData(base)
    // AL2023 locks dnf to the AMI's release unless releasever is latest; set before any install
    const latest = s.indexOf('echo latest > /etc/dnf/vars/releasever')
    expect(latest).toBeGreaterThan(0)
    expect(latest).toBeLessThan(s.indexOf('dnf install -y'))
    expect(s).toContain("'upgrade_type = security'")
    expect(s).toContain("'apply_updates = yes'")
    expect(s).toContain("'reboot = never'")
    // an absent key is added under [commands], a present one rewritten
    expect(s).toContain('sed -i "s/^$k *=.*/$kv/" /etc/dnf/automatic.conf')
    expect(s).toContain('sed -i "/^\\[commands\\]/a $kv" /etc/dnf/automatic.conf')
    expect(s).toMatch(/\n {2}k=\$\{kv%% \*\}\n/)
    expect(s).toContain('systemctl enable --now dnf-automatic-install.timer')
  })
})
