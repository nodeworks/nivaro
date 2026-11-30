# Nivaro Hub agent

A small service that runs on a Docker swarm **manager**. The Nivaro Hub calls it
to deploy, restart, scale and remove app stacks. It is the only Hub component that
holds the Docker socket for writes.

- Image: `nodeworks/nivaro-hub-agent` (tag `@hub-agent-x.y.z` publishes `x.y.z`, and `latest` only for a plain `x.y.z`, never for a prerelease)
- Build locally: `docker build -f deploy/hub-agent/Dockerfile -t nivaro-hub-agent:dev .` (needs BuildKit, the default in current Docker: it reads `Dockerfile.dockerignore` next to the Dockerfile; the legacy builder would use the repo-root `.dockerignore`, which excludes the agent)
- Run it as a stack: `stack.example.yml` in this folder

## What it does

- Takes a validated stack spec from the Hub and turns it into Engine API calls
  (secrets, volumes, services, labels).
- Lists, reads, restarts, scales and removes only stacks it created itself (labelled
  `nivaro.hub.managed`). Every write re-reads the live labels first.
- Unpacks app extensions from OCI images into a folder the app services mount
  read-only.
- Logs one JSON line per event with codes and names only.

## What it never does

- Run a container for an app, exec into one, or read logs. Its only container is
  a short-lived, never-started one used to read an extension out of an image.
  The Engine paths it may call are a fixed allow-list; anything else is refused
  in the agent before it reaches the socket.
- Use an image that is not in `HUB_AGENT_IMAGES`, or that is not pinned by digest.
- Bind a host path or device into an app service. Volume options with
  `o=bind` (also `rbind`, `remount`) or a `device` that is not an NFS export are
  refused at start.
- Touch services, secrets or volumes it did not create. The one exception is
  the self-update (0.2.6, off unless `HUB_AGENT_SELF_UPDATE=1`): it may change
  the image of its own service and Traefik's, nothing else (see Self-update). In
  Traefik's dynamic folder it writes and deletes only `nvh-<stack>.yml` files of
  its stacks (0.2.5).
- Print or store a token, key or registry credential. A failed start prints only
  an error code (for example `TOKEN_MISSING`). Pull credentials the Hub sends with
  a request (0.2.8, `X-Hub-Pull-Auth`) are used for that request only.
- Run anything on the host. A reboot (0.2.8) is one request file the host's own
  fixed unit reads (see Host reboots).

## Run it

1. Create the secrets and the extensions folder (see the top of `stack.example.yml`).
2. Edit `HUB_AGENT_IMAGES`, the edge settings and the host suffixes.
3. `docker stack deploy -c stack.example.yml nivaro-hub-agent` on a manager.

A Hub (0.3.215 or later) can also create a brand-new app straight onto this agent
(Apps → Create app → Docker). Its plan reads `GET /v1/health` and refuses before
anything is written when the agent would refuse the stack: the Hub image not in
`HUB_AGENT_IMAGES` (`IMAGE_NOT_ALLOWED`), an extension image not in it
(`EXTENSION_NOT_ALLOWED`), a hostname outside `HUB_AGENT_HOST_SUFFIXES`
(`HOSTNAME_NOT_ALLOWED`), a setting outside the known keys and
`HUB_AGENT_ENV_PREFIXES` (`SETTING_INVALID`), bundled Redis without
`HUB_AGENT_REDIS_IMAGE` (`REDIS_NOT_OFFERED`), a publish port outside
`HUB_AGENT_PUBLISH_PORTS` (`PUBLISH_PORT_NOT_ALLOWED`) or a stack name the swarm
already runs (`STACK_EXISTS`).

`cap_drop: [ALL]` is intended. The agent runs as root and root already owns the
socket's access path, so it needs no capability. A host whose socket is not
owned by root needs group access instead: run the service as `0:<docker gid>`
and give the socket that group.

The rootfs is read-only with a tmpfs on `/tmp`. The only writable mounts are the
socket and the extensions folder (plus, when set, the NFS export mount and, from
0.2.5, Traefik's dynamic folder `HUB_AGENT_TRAEFIK_DYNAMIC_DIR`).

Some `docker stack deploy` versions silently ignore `security_opt`
(`no-new-privileges`) and the short `tmpfs:` key. If ignored, the agent runs
without `no-new-privileges` (it is root with no capabilities, so the gain is
small) and `/tmp` is not a tmpfs; with a read-only rootfs `/tmp` is then simply
not writable, which the agent does not need. Check `docker inspect` on the task
container, or mount a `type: tmpfs` volume instead.

## Environment

Secrets are read from files only (`*_FILE`). All values are read once at start.

| Variable | Default | Meaning |
|---|---|---|
| `HUB_AGENT_TOKEN_FILE` | required | File with the bearer token (32+ characters, 8+ distinct). Generate it: `openssl rand -hex 32`. In enrol mode it may be missing (see Enrol mode). |
| `HUB_AGENT_ENROL_HASH` | none | 0.2.6: 64 lower-case hex, the sha256 of a one-time enrolment code. With it and no token yet, the agent starts in enrol mode. Any other form refuses to start (`ENROL_HASH_BAD`). |
| `HUB_AGENT_STATE_DIR` | `/var/lib/nivaro-hub-agent/state` | 0.2.6: where enrolment writes the token, the `enrolled` marker and (unless their own variables name a file) the registry auth (`registry_auth.json`) and CA bundle (`ca_bundle.pem`). With `HUB_AGENT_ENROL_HASH` set and those variables unset, the normal start after enrolment reads both from here; a file the Hub did not send is taken as none. Put it on a volume so it survives restarts and self-updates. |
| `HUB_AGENT_HMAC_KEY_FILE` | the token | File with a separate key for signed values (same strength; `openssl rand -hex 32`). |
| `HUB_AGENT_LISTEN` | `127.0.0.1:7480` | `host:port` or `[ipv6]:port`. |
| `HUB_AGENT_TLS_CERT_FILE` / `HUB_AGENT_TLS_KEY_FILE` | none | Serve HTTPS. Both or neither. |
| `HUB_AGENT_INSECURE_HTTP` | off | `1` allows a non-loopback listen without TLS. Only on a private network. |
| `HUB_AGENT_DOCKER_SOCKET` | `/var/run/docker.sock` | Engine socket path. |
| `HUB_AGENT_IMAGES` | `nodeworks/nivaro` | Comma list of image repositories (no tag, no digest) a stack may name. Extension images share this list. |
| `HUB_AGENT_EDGE` | `traefik` | `traefik` or `publish`. |
| `HUB_AGENT_EDGE_NETWORK` | required for traefik | Overlay network Traefik routes over. |
| `HUB_AGENT_TRAEFIK_VERSION` | `3` | `3` or `2`: which Traefik reads the labels. `3` sets `traefik.swarm.network` (the v3 swarm provider); `2` sets `traefik.docker.network` (the v2 docker provider in swarm mode). Any other value refuses to start (`TRAEFIK_VERSION_BAD`). |
| `HUB_AGENT_ENTRYPOINTS` | `websecure` | Traefik entrypoints for app routers. |
| `HUB_AGENT_CERT_RESOLVER` | none | Traefik certificate resolver for app routers. |
| `HUB_AGENT_EDGE_TLS` | `on` | 0.2.6: `on` or `off`. `off` = a load balancer in front ends TLS (see Edge TLS off). Anything else refuses to start (`EDGE_TLS_BAD`). |
| `HUB_AGENT_HOST_SUFFIXES` | required for traefik | Comma list such as `.apps.example.com`; an app host must end in one. |
| `HUB_AGENT_PUBLISH_PORTS` | required for publish | Range `lo-hi` (1024-65535) the agent may publish. |
| `HUB_AGENT_REDIS_IMAGE` | none | `<repo>[:<tag>]@sha256:<digest>` to offer a bundled Redis (the digest pins it; a tag alone is refused); omit to not offer it. |
| `HUB_AGENT_POSTGRES_IMAGE` | none | 0.2.6: `<repo>[:<tag>]@sha256:<digest>` to offer a bundled Postgres (see Bundled Postgres). A tag alone refuses to start (`POSTGRES_IMAGE_NOT_PINNED`). Omit to not offer it. |
| `HUB_AGENT_POSTGRES_VOLUME_DRIVER` / `HUB_AGENT_POSTGRES_VOLUME_OPTS_FILE` | as Redis's | 0.2.6: the bundled Postgres volume's own driver and options, with Redis's default rule (the uploads driver and options, except `local` with none when those mount NFS). NFS options here are refused (`PG_VOLUME_OPTS_BAD`). |
| `HUB_AGENT_VOLUME_DRIVER` | `local` | Driver for the uploads volumes (and Redis, unless set below). `local` is per node: see the warning below. |
| `HUB_AGENT_VOLUME_OPTS_FILE` | none | JSON object of driver options for the uploads volumes. `o=bind` and `device` (unless an NFS export) are refused. From 0.2.3 an NFS `device` is the export ROOT: each stack gets its own folder under it (see Uploads on an NFS export). `device: "nas01:/volume1"` is taken as `":/volume1"` with `addr=nas01`; an `addr=` naming another host, or NFS on the `local` driver with no device, refuses to start (`VOLUME_OPTS_BAD`). |
| `HUB_AGENT_VOLUME_EXPORT_MOUNT` | none | 0.2.3: where the agent's own container mounts that same NFS export, so it can check and make each stack's folder before a deploy. Absolute, no `..`; only with an NFS `device` (else `VOLUME_EXPORT_MOUNT_BAD`). Without it, a stack on the export is refused (`EXPORT_MOUNT_MISSING`) and the Hub's plan says so. |
| `HUB_AGENT_REDIS_VOLUME_DRIVER` / `HUB_AGENT_REDIS_VOLUME_OPTS_FILE` | see below | 0.2.3: the bundled Redis volume's own driver and options. Default: the uploads driver and options, except `local` with none when those mount NFS. NFS options here are refused (`REDIS_VOLUME_OPTS_BAD`): Redis never sits on NFS. |
| `HUB_AGENT_REDIS_PIN_LABEL` | none | 0.2.3: `key=value` of a swarm node label; bundled Redis then runs only on nodes carrying it (`node.labels.<key>==<value>`), so its local volume is always there. Label the node yourself (`docker node update --label-add nivaro.redis=1 <node>`). Unset: Redis may run on any node and starts empty after it moves. Never the agent's own node. Bad form: `REDIS_PIN_LABEL_BAD`. |
| `HUB_AGENT_EXTENSIONS_ROOT` | `/var/lib/nivaro-hub-agent/extensions` | Where the agent unpacks extensions (path inside the container). |
| `HUB_AGENT_EXTENSIONS_HOST_ROOT` | the root | The same folder as the host sees it; app services bind this path. |
| `HUB_AGENT_EXTENSIONS_SHARED` | off | `on` when the folder is shared storage every node mounts. |
| `HUB_AGENT_REGISTRY_AUTH_FILE` | none (enrolled: `<state dir>/registry_auth.json` if there) | A docker `config.json` with `auths`, for private registries. |
| `HUB_AGENT_ENV_PREFIXES` | none | Comma list of env key prefixes a stack may set on top of the keys Nivaro reads, such as `EFP_` or `EFP_OPS_` for the EFP extension. Each entry is upper-case segments ending with `_` (`^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*_$`). |
| `HUB_AGENT_CA_BUNDLE_FILE` | none (enrolled: `<state dir>/ca_bundle.pem` if there) | PEM file of extra CA certificates every app service trusts (see Company CA below). Read once at start; at most 256 KB, at least one `CERTIFICATE` block and no private key, else the agent refuses to start (`CA_BUNDLE_BAD`, never printing the file). |
| `HUB_AGENT_TRAEFIK_DYNAMIC_DIR` | none | 0.2.5, traefik edge only: the folder, as the agent's container sees it, that Traefik's file provider watches. The agent writes one `nvh-<stack>.yml` there for each stack that has its own certificate (see Stack certificates below). Absolute, at least two segments, no `.` / `..`; on the publish edge, or malformed, the agent refuses to start (`TRAEFIK_DYNAMIC_DIR_BAD`). Unset: a stack with a certificate is refused (`TLS_NOT_CONFIGURED`). |
| `HUB_AGENT_STORAGE_PATH` | none | LOCAL volumes only: absolute path where the agent sees the node's `/var/lib/docker/volumes`, mounted READ-ONLY, for storage health (see Storage health below). Refused with NFS volume options (`STORAGE_PATH_BAD`): storage health reads `HUB_AGENT_VOLUME_EXPORT_MOUNT` there. A relative path or a `..` segment stops the agent (`STORAGE_PATH_BAD`). |
| `HUB_AGENT_SELF_UPDATE` | off | 0.2.6: `1` mounts `POST /v1/self/update` (see Self-update); unset or `0` = the route is 404. Anything else refuses to start (`SELF_UPDATE_BAD`). |
| `HUB_AGENT_SELF_IMAGES` | none | 0.2.6: comma list of image repositories (no tag, no digest) a self-update may name, such as `nodeworks/nivaro-hub-agent,traefik`. Required with `HUB_AGENT_SELF_UPDATE=1`; empty or malformed refuses to start (`SELF_IMAGES_BAD`). |
| `HUB_AGENT_SELF_SERVICE` | none | 0.2.6: the swarm service the agent itself runs as, such as `nivaro-hub-agent_agent`. Required with `HUB_AGENT_SELF_UPDATE=1`; missing or not a service name refuses to start (`SELF_SERVICE_BAD`). |
| `HUB_AGENT_TRAEFIK_SERVICE` | none | 0.2.6: Traefik's swarm service. Health answers its image as `traefik_image`, and a self-update may move it. Not a service name, or the same as the agent's: `TRAEFIK_SERVICE_BAD`. |
| `HUB_AGENT_STORAGE_WALK` | on (local), off (NFS) | `on` / `off`: whether bytes and file count under the path are walked (anything else stops the agent, `STORAGE_WALK_BAD`). Off by default on NFS: a hung mount would pin the agent's I/O threads. |
| `HUB_AGENT_HOST_DIR` | none | 0.2.8: the host upkeep folder shared with the host's own systemd units (see Host reboots). With it, `GET /v1/health` answers `host` and `POST /v1/host/reboot` exists; without it `host` is `null` and the route is 404. Absolute, at least two segments, no `.` / `..` (else `HOST_DIR_BAD`). A box the Hub builds sets `<state dir>/host`. |

## Volumes on a swarm of more than one node

**Warning:** the default `local` volume driver keeps one copy per node. On a
swarm with more than one node, each node a web, worker or importer task lands
on gets its own uploads, and a Redis task that moves to another node starts
empty. "Remove volumes" removes only this (the agent's) node's copies, because
the Engine's `/volumes` is node-local. Pin the stack to one node, or put the
uploads on an NFS export (below). `GET /v1/health` reports `swarm.nodes`,
`volume_driver` and (0.2.3) `volume_nfs`; the Hub's stack panel warns when the
swarm has more than one node and volumes are local and not on an NFS export.

## Uploads on an NFS export (0.2.3)

Give the agent the export ROOT, once:

```json
{"type": "nfs", "o": "addr=nas.example.com,rw,nfsvers=4", "device": ":/volume1/nivaro"}
```

in `HUB_AGENT_VOLUME_OPTS_FILE`, and mount the same export into the agent's own
container at `HUB_AGENT_VOLUME_EXPORT_MOUNT` (`stack.example.yml` shows both).
**One export per agent:** two Hub agents (two swarms) never share an export; the
agent refuses a stack folder another swarm made (below).

Before relying on it, check that the file server lets a client mount a folder
BELOW the export (every stack folder depends on that):

```sh
docker volume create --driver local --opt type=nfs \
  --opt o=addr=nas.example.com,rw,nfsvers=4 --opt device=:/volume1/nivaro/some-folder probe
docker run --rm -v probe:/x alpine ls /x && docker volume rm probe
```

- **One folder per stack.** Each stack's uploads volume mounts
  `<export>/<stack>/uploads` (`:/volume1/nivaro/acme-prod/uploads`). Two stacks
  never share a folder: a stack whose folder is, holds or sits inside the folder a
  running service of another Hub stack mounts is refused (`409
  UPLOADS_FOLDER_TAKEN`). Volume objects left behind do not count. The volume is
  named `nvh_<stack>_uploads-<10 hex>`, a digest of its driver and options: Docker
  never changes an existing volume's options, so a new folder takes a new volume.
  The engine guard lets a stack's uploads volume name only that stack's folder.
- **The folder is made before the deploy.** Docker's NFS driver does not create
  the folder a `device` names (every task would fail to mount), so before any
  Docker write the agent checks it through its export mount. It creates `<stack>`
  (mode 0755) with a marker file `.nivaro-hub-agent` naming its swarm and the
  stack, then `<stack>/uploads`, and hands `<stack>/uploads` (only that, and only
  when this run created it) to uid 1000 through a handle opened without following
  links, after checking the handle is the very folder it checked. A `<stack>`
  folder without its marker (another system's folder, another swarm's) is never
  used: `409 UPLOADS_FOLDER_NOT_OURS`; adopt it explicitly if you mean it. The
  agent runs without capabilities, so the hand-over works only when the export
  maps the agent's writes to uid 1000 already (Synology "map all users",
  `all_squash,anonuid=1000`), or with `no_root_squash` and `cap_add: [CHOWN]` on
  the agent. Otherwise create `<stack>/uploads` on the file server yourself, owned
  by 1000:1000, and apply again. Refusals: `409 UPLOADS_FOLDER_MISSING`,
  `UPLOADS_FOLDER_NOT_WRITABLE` (uid 1000 cannot write it, by mode bits; an
  existing folder is never chowned), `UPLOADS_FOLDER_UNCHECKED` (the agent cannot
  look), `UPLOADS_FOLDER_PARENT_WRITABLE`, `409 EXPORT_MOUNT_MISSING`.
- **Links are never followed, and nobody else may write above the folder.** The
  app writes inside its folder, so every segment from the export mount down is
  read without following links; a link or a file where a folder should be is
  refused (`409 UPLOADS_FOLDER_LINK`), and the folder's real path must be exactly
  `<export>/<folder>`. Every folder ABOVE the uploads folder, the export root
  included, must not be group- or other-writable (`409
  UPLOADS_FOLDER_PARENT_WRITABLE`; `chmod go-w` on the file server). **These
  checks hold when the stack is applied.** Docker resolves the device again every
  time a task starts, on every node: keep the export root and each `<stack>`
  writable by the file server's administrators only, and let no service mount the
  export root itself once Hub stacks share it.
- **Adopt an existing folder.** A stack's `uploads_folder` (a relative path under
  the export, 1–8 parts of letters, digits, `.`, `_` and `-`, no `..`) is used as
  it is instead of `<stack>/uploads`: never created, chowned, changed or deleted.
  It must exist and uid 1000 must be able to write it. The export root itself
  cannot be adopted. `files_subfolder` says where the files sit inside the
  volume: `STORAGE_LOCAL_ROOT` becomes `/app/uploads/<files_subfolder>`; the agent
  only checks it (an adopted folder must already hold it; in the stack's own
  folder the app creates it).
- **Who runs the app.** The image starts as root and steps down to uid 1000. On
  an export with root squash root in the container is `nobody` there, so the
  step-down only works while the folder's top level holds nothing uid 1000 cannot
  write; a stray root-owned file keeps the server root, and root can then write
  nothing. A stack's `run_as: app` makes every app service run as `1000:1000`
  from the start (ContainerSpec.User; the only user the agent ever sets). The
  secret files already belong to uid 1000.
- **Redis never on NFS.** Bundled Redis gets a `local` volume (or
  `HUB_AGENT_REDIS_VOLUME_*`). It is not pinned unless you set
  `HUB_AGENT_REDIS_PIN_LABEL`: then it runs only on the nodes you labelled. An
  unpinned Redis that moves to another node starts empty (sign-ins and locks
  reset; the data is rebuildable); a pinned one waits for a labelled node. The
  agent's own node never enters a stack, so an agent that moves changes nothing.
- **Remove never touches the share.** With "Remove volumes" the agent deletes the
  stack's Redis volume but keeps every volume on the NFS export (answered as
  `kept_volumes`, listed apart as `share_volumes` in leftovers; they hold nothing
  themselves and block nothing). Its files stay on the file server. A move, its
  rollback and "Finish and stop the old home" keep volumes anyway. Delete a
  folder on the file server when you mean it; `docker volume rm` the volume
  object by hand if you want it gone.
- **Stack hashes.** An agent with an NFS `device` (or a Redis volume or pin of its
  own) hashes every stack differently from 0.2.1: apply each stack once after
  the upgrade. An agent without NFS keeps every hash.

### Upgrading from an agent before 0.2.3 with an NFS device

Older agents mounted the export ROOT itself into every stack, so their files are
there, mixed. While a stack's running service still mounts the export root, an
apply is refused (`409 UPLOADS_LAYOUT_CHANGED`) instead of starting the app on an
empty folder. For each such stack: move its files into a folder of their own on
the file server (owned by uid 1000), set the stack's uploads folder to it in the
Hub, then apply.

### Example: an app whose files are already on the NAS

EFP production mounts the NFS export itself at `/app/uploads` and reads its files
from `directus-uploads/` (owned by uid 1000). The export root cannot be adopted,
so give the agent that export as `device` and adopt the files folder directly:
`uploads_folder: directus-uploads`, no files sub-folder (the app's
`STORAGE_LOCAL_ROOT` becomes `/app/uploads`, which is that folder), and
`run_as: app`. Run the sub-folder probe above against `directus-uploads` first,
and check the export root is not group- or other-writable.

The health answer also says `uploads_network` (true when `HUB_AGENT_VOLUME_OPTS_FILE` makes the
uploads volume an NFS export). The Hub refuses SQLite apps (placements and moves) on such a
volume, on another volume driver, and on an agent that does not report it (update the agent).

## Which env keys a stack may set

A stack's settings and secrets become env vars and `/run/secrets` files, so the
agent takes only an allow-list: the config keys the Nivaro app reads (a list
generated from the API's sources and shipped inside the agent) plus keys under
`HUB_AGENT_ENV_PREFIXES`. Anything else is refused with `SPEC_INVALID`
(`ENV_NOT_ALLOWED` on the field, which names the key and never the value). The
deny rules stay as a second layer, so a prefix never opens a refused key: `PATH`,
`LD_*`, `NODE_*` (except `NODE_ENV`), the library loader paths and every
`<KEY>_FILE` stay refused, and so do `HUB_SHARED_DEPLOYMENT` and
`HUB_DEPLOYMENT_TOKEN` (a deployment's mode and identity belong to the Hub).
`HUB_TOKEN` and `HUB_CLIENT_SECRET` are taken only as secrets, never as env. The Hub reads the prefixes from `GET /v1/health`
(`env_prefixes`) and refuses the same keys when stack settings are saved; when it
cannot reach the agent, no prefix counts. To let an extension read its own
settings, add its prefix here and restart the agent.

**Warning:** never choose a prefix that loader or toolkit variables share, such as
`GIO_`, `GTK_`, `GST_`, `QT_`, `MESA_` or `LD_`. Those variables make the app or
the programs it runs (Chromium, ffmpeg) load code from a path. The agent refuses
to start (`ENV_PREFIX_DENIED`) with a prefix that is a prefix of, or starts with,
any refused key or refused prefix, and the Hub ignores such a prefix too.

## Edge modes

- **`traefik`**: the agent adds the router, service and TLS labels and attaches
  the app to `HUB_AGENT_EDGE_NETWORK`. It sets exactly **one** network label to
  that network, chosen by `HUB_AGENT_TRAEFIK_VERSION`: `traefik.swarm.network`
  for Traefik v3 (the default), `traefik.docker.network` for v2. Never both:
  Traefik v3 skips a service that carries both ("both Docker and Swarm labels
  are defined"), so it would route nothing. Hosts outside
  `HUB_AGENT_HOST_SUFFIXES` are refused. A shared deployment's host pattern is a
  v3 `HostRegexp` router, so with `HUB_AGENT_TRAEFIK_VERSION=2` a `host_pattern`
  is refused (`HOSTNAME_NOT_ALLOWED`).
  A `large` stack runs web with sockets off and a `realtime` role: the
  realtime router takes `/socket.io/`, `/api/graphql-ws`, `/api/graphql/stream`,
  `/api/events/stream` and `/api/events/views/<id>/stream` (the same paths as
  `deploy/realtime`). It uses `PathRegexp`, so it needs Traefik v3: with
  `HUB_AGENT_TRAEFIK_VERSION=2` a `realtime` role is refused
  (`ROLE_NEEDS_TRAEFIK_V3`) instead of deploying without its realtime routes.
- **`publish`**: no labels; the app publishes a host port from
  `HUB_AGENT_PUBLISH_PORTS`.

**Upgrading the agent to 0.2.0 changes every stack hash.** The Traefik version
is part of each stack's hash, so after the upgrade every existing stack reads as
another spec: Restart answers `SPEC_MISMATCH` until the stack is applied again.
Apply each stack once after upgrading the agent (Apply now on a dedicated
environment; an upgrade or re-apply at the same version on a shared
deployment). That apply is also what removes the second network label older
agents set, which Traefik 3.5 and later skip the whole service for.

**0.2.1 (Hub move "Finish and stop the old home").** `GET /v1/stacks/:name/leftovers`
also answers `tasks_active`: the stack's tasks, across the swarm, whose containers
have not ended yet (a removed service's containers that are still shutting down
count). Removing a stack now deletes the app's services first and the stack's
Redis last. Stack hashes do not change. A Hub refuses "Finish and stop the old
home" for a Docker old home whose agent is older (it cannot prove the stop).

**0.2.2.** Takes the `exporter` role and a split shared deployment.

**0.2.3 (files on an NFS export).** One uploads folder per stack under the
export, the `uploads_folder` / `files_subfolder` / `run_as` stack fields,
`HUB_AGENT_VOLUME_EXPORT_MOUNT`, `HUB_AGENT_REDIS_VOLUME_*`,
`HUB_AGENT_REDIS_PIN_LABEL`, and `volume_nfs`, `export_mount`,
`redis_volume_driver`, `redis_pin_label` in `GET /v1/health` (see Uploads on an
NFS export). The Hub sends those stack fields only to a 0.2.3 agent (else the
plan stops with `AGENT_TOO_OLD`). Hashes change only on an agent with an NFS
export or a Redis volume or pin of its own.

**0.2.4 (scaling).** `POST /v1/stacks/:name/scale` with `{spec, roles}`: `spec`
is the StackSpec the stack runs now, `roles` lists `{role, replicas?, cpus?,
memory_mb?}` for roles it already runs. The agent builds the next spec itself
(the old one with only those numbers replaced) and validates it with every apply
rule, so a scale can never add or remove a role, or change an image, an env
value, a secret, a hostname, an extension or a volume. Judged like a restart:
ownership and owner from a fresh read, it creates nothing, and the live stack
hash must be `spec`'s (`409 SPEC_MISMATCH` otherwise) — or already the scaled
spec's, which answers `200 {already: true}` and writes nothing, so a Hub that
lost the answer can send the same request again. Rules: the `worker` and `all`
roles keep their replica count (`REPLICAS_FIXED`), `web` never goes below 1
(`LAST_WEB`), `realtime` stays at 1 or more while a role runs `SOCKETS=off`
(`REALTIME_NEEDED`); limits stay inside 0.1–16 CPUs and 128–65536 MB, at most 10
replicas a role and 30 a stack (`400 SCALE_INVALID` with field codes). The
changed services are updated with bodies rendered fresh, rolling start-first
(one task at a time, rollback on failure); a replica change restarts no task.
Every service gets the new stack hash (`202 {spec_hash, changed, unchanged}`).
`GET /v1/health` answers the bounds as `scale`. The Hub refuses to scale through
an older agent (`AGENT_TOO_OLD`). Stack hashes of stacks nobody scales do not
change.

**0.2.5 (stack certificates).** A stack spec may carry `edge_tls`
(`{cert, key}`: a PEM chain and its unencrypted private key, from an ACME
certificate the Hub holds) and `GET /v1/health` answers `edge_tls` (whether
`HUB_AGENT_TRAEFIK_DYNAMIC_DIR` is set). See Stack certificates below. Stack
hashes do not change for stacks without one, so upgrading needs no re-apply.
The Hub sends `edge_tls` only to a 0.2.5 agent that answers `edge_tls: true`
(else the plan stops with `AGENT_TOO_OLD` or `EDGE_TLS_NOT_CONFIGURED`).

**0.2.6 (machines the Hub builds).** Enrol mode, Edge TLS off, Bundled Postgres
and Self-update, each below. Health answers `mode: 'enrol'` while enrolling,
`edge_tls: false` with edge TLS off, `postgres_offered` and `traefik_image`.
Stack hashes change only for a stack with `database: 'bundled'` or on an agent
running with `HUB_AGENT_EDGE_TLS=off`, so upgrading needs no re-apply.

**0.2.7 (full domains).** Redirect names and Hub zones, below. A spec without
`redirect_hostnames` validates, renders and hashes exactly as on 0.2.6, and a
hand-run agent (self-update off) never reads or takes zones, so upgrading needs
no re-apply.

## Redirect names (0.2.7)

A stack spec may carry `redirect_hostnames`: up to 4 more names that answer
`301` to `https://<hostnames[0]>`, path and query kept. App owners on the
traefik edge only, with at least one hostname; each name passes the same rule as
a hostname (a host suffix, or a Hub zone below) and is none of the stack's own
hostnames; never beside `edge_tls` (`TLS_NAME_NOT_COVERED`). The web service
gets one more router, `nvh_rd_<stack>`, with the names and a `redirectregex`
middleware of the same name; its TLS is the other routers' (the cert resolver
asks Let's Encrypt for each name; with `HUB_AGENT_EDGE_TLS=off` it sits on plain
`web` behind the load balancer and still redirects to https). The names are
claimed like hostnames: another stack routing one is `HOSTNAME_TAKEN`, and they
join `nivaro.hub.hosts`. Health answers `redirects: true`.

## Hub zones (0.2.7)

On a machine the Hub built (`HUB_AGENT_SELF_UPDATE=1`), `PUT /v1/self/zones`
with `{zones: [...]}` (at most 20 lower-case DNS names of two labels or more,
none of them a shared-hosting or public-suffix-like domain nor under one:
`amazonaws.com`, `elb.amazonaws.com`, `cloudfront.net`, `awsglobalaccelerator.com`,
`elasticbeanstalk.com`, `co.uk`, `org.uk`, `com.au`, `co.nz`, `co.jp`, `com.br`)
replaces the zones the Hub manages for the box: a name equal to a zone or under
it may be routed beside `HUB_AGENT_HOST_SUFFIXES` (the bare domain, a name in
another hosted zone). The list is written to `<HUB_AGENT_STATE_DIR>/hub-zones.json`
(0600, temp file renamed) and read at start; a file that cannot be read is no
zones. A bad body is `400 ZONES_INVALID` and writes nothing. With self-update off
the route is `404` and the file is never read: a hand-run agent routes its host
suffixes only. Health answers `hub_zones` (the list, or `null` without the route).

## Enrol mode (0.2.6)

A machine the Hub builds (an AWS deploy location) starts its agent before any
token exists. User data sets `HUB_AGENT_ENROL_HASH` (the sha256 of a one-time
code only the Hub knows), `HUB_AGENT_STATE_DIR` on a volume and
`HUB_AGENT_TOKEN_FILE=<state dir>/token`. With the hash set, no readable token
file and no `<state dir>/enrolled` marker, the agent is in enrol mode:

- `GET /v1/health` needs no token and answers only `{mode: 'enrol',
  agent_version}`: no swarm, stack or settings data.
- `POST /v1/enrol` with `{code, token, files?: {registry_auth?, ca_bundle?}}`
  enrols it. The code is checked against the hash (sha256, timing-safe); a
  wrong code answers `403 ENROL_REFUSED` and counts with bad tokens (twenty in
  60 s from one address, then `429 TOO_MANY_BAD_TOKENS`). A body without a code
  is `400 BAD_BODY`; a weak token (the `HUB_AGENT_TOKEN_FILE` rules) `400
  TOKEN_WEAK`; `registry_auth` (a docker `config.json` text) and `ca_bundle` (PEM
  text) are checked like their files (`400 REGISTRY_AUTH_BAD`, `400
  CA_BUNDLE_BAD`). Nothing is written before every check passes.
- Files go in through a temp file and a rename: the registry auth to
  `HUB_AGENT_REGISTRY_AUTH_FILE` (else `<state dir>/registry_auth.json`, mode
  600), the CA bundle to `HUB_AGENT_CA_BUNDLE_FILE` (else
  `<state dir>/ca_bundle.pem`), the token to `<state dir>/token` (600), and the
  `enrolled` marker last, so a crash half way leaves the agent in enrol mode
  and the Hub can send again.
- It answers `200 {enrolled: true}` and then exits; swarm restarts it and it
  starts in normal mode with the token. A second enrolment is `409
  ALREADY_ENROLLED`.
- In normal mode with `HUB_AGENT_ENROL_HASH` still set, an unset
  `HUB_AGENT_REGISTRY_AUTH_FILE` / `HUB_AGENT_CA_BUNDLE_FILE` defaults to the
  state-folder file enrolment wrote. A file that is not there (the Hub sent
  none) means none; one that is there but bad still refuses to start
  (`REGISTRY_AUTH_BAD`, `CA_BUNDLE_BAD`). A path the variable names stays
  required, as without enrolment.
- Every other route answers `503 ENROL_PENDING`.

Because the token and the marker live in the state folder on a volume, a
restart or a self-update keeps the agent enrolled with the same token.

## Edge TLS off (0.2.6)

`HUB_AGENT_EDGE_TLS=off` is for a box behind a load balancer that ends TLS
(an AWS location in load balancer mode). Traefik on the box serves plain
http: every app router sits on the `web` entrypoint with no `tls` and no
`certresolver` label (`HUB_AGENT_ENTRYPOINTS` and `HUB_AGENT_CERT_RESOLVER` are
not used for routers). A stack spec carrying `edge_tls` is refused
`TLS_NOT_CONFIGURED` (at validation and again at apply), and `GET /v1/health`
answers `edge_tls: false`. Stack hashes change only on an agent running with it
off. The default `on` changes nothing.

## Bundled Postgres (0.2.6)

With `HUB_AGENT_POSTGRES_IMAGE` set, a stack spec may carry
`database: 'bundled'`. The agent then adds a `<stack>_postgres` service (one
replica, stop-first so two never share the data) on its own volume
`nvh_<stack>_pgdata` (`HUB_AGENT_POSTGRES_VOLUME_*`, never NFS), and sets the
app's `DB_CLIENT=pg`, `DB_HOST=<stack>_postgres`, `DB_PORT=5432`,
`DB_DATABASE=nivaro` and `DB_USER=nivaro` itself. The spec must carry the
password as the secret `DB_PASSWORD` (`SECRET_MISSING` otherwise), which
Postgres and the app both read; those `DB_*` keys are refused from the spec
while it is bundled (`ENV_FORBIDDEN`). Without the image the field is refused
(`POSTGRES_NOT_OFFERED`); `GET /v1/health` answers `postgres_offered`. Removing
the stack removes Postgres after the app services, and its volume only with
`remove_volumes=1`. Stacks without it keep their hash.

## Self-update (0.2.6)

The Hub keeps a machine it built current without SSH: it asks the agent to move
its own swarm service, and Traefik's, to new images. Off unless the operator
sets `HUB_AGENT_SELF_UPDATE=1` with `HUB_AGENT_SELF_IMAGES`,
`HUB_AGENT_SELF_SERVICE` and (for Traefik) `HUB_AGENT_TRAEFIK_SERVICE`. A
hand-run agent keeps it off, and the route is then `404 NOT_FOUND`.

`POST /v1/self/update` with `{agent_image?, traefik_image?}` (at least one):

- Each image must be exactly `<repo>@sha256:<64 hex>` (`400 IMAGE_NOT_PINNED`
  for a tag, a missing digest or a tag next to a digest) with the repo in
  `HUB_AGENT_SELF_IMAGES` (`400 IMAGE_NOT_ALLOWED`), so a stolen token cannot
  install an arbitrary image. The repo must also be the one the service runs
  now (`400 IMAGE_NOT_ALLOWED` otherwise, checked again by the Engine guard):
  one allow-list serves both services, so the agent's image can never be put
  on Traefik's service or the other way round. Any other key or value is `400
  SELF_UPDATE_INVALID`; `traefik_image` without `HUB_AGENT_TRAEFIK_SERVICE` is
  `400 TRAEFIK_NOT_CONFIGURED`.
- Each service is found by its exact name in the service list (`409
  SELF_SERVICE_NOT_FOUND` when it is not there) and updated by its full id,
  never by name: Docker's name filter matches a name's start, and an unknown
  name falls back to an id prefix.
- The update keeps the live service spec and changes only the image and
  `UpdateConfig`: `FailureAction: rollback`, `MaxFailureRatio: 0` and a 60 s
  `Monitor` (the Engine guard refuses any other values). A new task that does
  not stay up (the image's healthcheck fails, the process exits) is rolled
  back by swarm. The Engine guard re-reads the service by id first and refuses
  a body that differs from it in anything else.
- With `HUB_AGENT_REGISTRY_AUTH_FILE` set, the update carries the same
  `X-Registry-Auth` a stack's service update sends for that registry, so a
  private image is pulled with those credentials; without it the swarm pulls
  anonymously (or with the auth already stored on the service).
- Traefik first: it is updated before the answer (an Engine failure answers
  `502 ENGINE_ERROR`). The agent last: the answer `202 {updating: [...]}` goes
  out first, then its own update is posted, which restarts it. An image that
  is already running (same repo and digest, also when the service names it
  with a tag, `repo:tag@sha256:…`) is left alone and not listed.

The Hub then waits for `GET /v1/health` to report the new `agent_version` with
the same TLS fingerprint. `traefik_image` is the image Traefik's service SPEC
names, that is the image last asked for: it changes as soon as the update is
posted and stays on it while swarm is still rolling out or after swarm has
rolled a failed Traefik task back. It is no proof that Traefik runs that image;
the Hub must also check the service's `UpdateStatus` (completed, not
`rollback_*` or `paused`). Keep the token, the enrol state and the TLS key and
certificate on a volume so they survive the update.

## Stack certificates (ACME, 0.2.5)

For names Traefik cannot get a certificate for on its own (DNS made by hand,
a CA Traefik's resolver does not speak), the Hub orders one (the
`acme.certificate` provider), binds its chain and key to the stack secrets
`EDGE_TLS_CERT` / `EDGE_TLS_KEY`, and sends them to the agent as the stack's
`edge_tls`. The app containers never get them.

What the agent does with it:

- It writes `nvh-<stack>.yml` (mode 0600) into `HUB_AGENT_TRAEFIK_DYNAMIC_DIR`,
  before any Docker write of the apply: a `tls.certificates` entry with the
  chain and key inline (Traefik's `certFile` / `keyFile` take a path or the
  PEM itself). It writes a temporary `.tmp` file (Traefik reads only `.yml`,
  `.yaml` and `.toml`) and renames it over the old one, so Traefik never sees
  a new certificate beside an old key. An unchanged certificate is not
  rewritten. The first two lines are comments naming the stack and the
  chain's sha256.
- The stack's routers get `tls=true` with **no** `tls.certresolver` (on v2 and
  v3 alike, still exactly one network label): Traefik picks the certificate
  from its store by SNI.
- **A renewal restarts nothing.** The new chain and key change the stack hash
  (it holds the chain's sha256 and a keyed digest of the key, never the key),
  so the Hub's Apply now sends them; the agent rewrites the file and only
  relabels the services with the new hash. No task template changes, so no
  task of the stack restarts, and Traefik itself is never updated: its file
  provider reloads the certificate store on the file event.
- A spec without `edge_tls` (the binding was removed) puts the routers back on
  `HUB_AGENT_CERT_RESOLVER` first, then deletes the file. Removing the stack
  deletes it after the services.
- Refusals (400 `SPEC_INVALID`, field codes only, never the PEM):
  `TLS_NOT_CONFIGURED` (no folder), `TLS_NEEDS_TRAEFIK` (publish edge),
  `TLS_NOT_FOR_SHARED` (a shared deployment's wildcard name stays on the
  resolver), `TLS_BAD` (not 1-10 `CERTIFICATE` blocks, not exactly one
  unencrypted `PRIVATE KEY` / `RSA PRIVATE KEY` / `EC PRIVATE KEY`, any text
  around the blocks, or not parseable), `TLS_KEY_MISMATCH`, and
  `TLS_NAME_NOT_COVERED` on each `hostnames[i]` the leaf does not cover, and
  `TLS_NAME_OUTSIDE_STACK` when the leaf answers for any name that is not one
  of the stack's own hostnames: every DNS SAN (or the CN when there is no SAN)
  must be a stack hostname (case-insensitive, a trailing dot ignored) and sit
  under `HUB_AGENT_HOST_SUFFIXES`; a wildcard SAN, an IP SAN or any other SAN
  kind is refused. Traefik's file-provider store is one store for every
  router and picks by SNI, so a leaf that also named another stack's host
  would take over that stack's TLS. A file
  that cannot be written is `500 EDGE_TLS_WRITE_FAILED`, before any Docker
  write.

Setting it up:

1. Make a folder on the node(s) Traefik runs on, owned by root, mode 0700, for
   example `/srv/traefik/dynamic`. Nothing else should write there.
2. Mount it into Traefik and turn on the directory provider with watching:
   ```yaml
   # traefik service
   command:
     - --providers.file.directory=/etc/traefik/dynamic
     - --providers.file.watch=true
   volumes:
     - /srv/traefik/dynamic:/etc/traefik/dynamic:ro
   ```
   Traefik reads the files as root (its default). If your Traefik runs as
   another user, it cannot read the agent's 0600 root-owned files.
3. Mount the same folder into the agent (read-write) and set
   `HUB_AGENT_TRAEFIK_DYNAMIC_DIR` to where the agent sees it (see
   `stack.example.yml`). The agent writes only `nvh-<stack>.yml` files and its
   own `.tmp` files there.
4. Restart the agent. `GET /v1/health` answers `edge_tls: true`.

Traefik reads its own copy of the folder: when Traefik runs on several nodes,
the folder must be the same on each (shared storage), or Traefik is pinned to
the agent's node.

### Upgrading the agent to 0.2.5

1. Publish/pull the 0.2.5 image and point the agent's stack at it. Nothing
   else is required: stacks without a certificate keep their hash, routers and
   labels, so no stack needs Apply now and Restart keeps working.
2. Only to serve Hub-ordered certificates: do the four setup steps above (a
   folder, Traefik's directory provider on it, the folder mounted into the
   agent, `HUB_AGENT_TRAEFIK_DYNAMIC_DIR`), then restart the agent.
3. In the Hub, bind the certificate's `fullchain` → stack secret
   `EDGE_TLS_CERT` and `private_key` → `EDGE_TLS_KEY` (Create app does it for
   its ACME part) and press Apply now. That first apply relabels the web
   (and realtime) service once (its routers drop the resolver); no task
   restarts.

## Secrets in the app

Secret files the agent creates for an app are owned by uid and gid 1000 with
mode 0400. The Nivaro image drops from root to uid 1000 before Node starts, so a
root-owned 0400 file could not be read.

## Company CA

App services call the Hub over https (sign-in through the Hub, reports, a shared
deployment's tenant list). When a company or internal CA signs the Hub's
certificate, Node in the app container rejects it. A stack cannot fix that
itself: `NODE_EXTRA_CA_CERTS` and every `*_FILE` key stay refused as stack
settings. The operator hands the CA to the agent instead:

1. Put the CA certificates (root and any intermediates, PEM) in one file and
   mount it into the agent, for example as a secret:
   `docker secret create hub_agent_ca ./company-ca.pem`, then
   `HUB_AGENT_CA_BUNDLE_FILE=/run/secrets/hub_agent_ca`.
2. Restart the agent. `GET /v1/health` answers `ca_bundle: true`.
3. Apply each stack again from the Hub. Every app service (all roles of an app
   stack and of a shared deployment; not the bundled Redis, not the extension
   unpack container) gets a swarm secret `nvh_<stack>_ca-<sha12>` (the first 12
   hex of the bundle's sha256; uid/gid 1000, mode 0400) and
   `NODE_EXTRA_CA_CERTS=/run/secrets/nvh_<stack>_ca-<sha12>`, set by the agent.

The bundle's hash is part of each stack's spec hash, so after setting or
changing the bundle the stacks show a different spec and Restart answers
`SPEC_MISMATCH` until they are applied again. A changed bundle gets a new secret
name; the old secret is removed once nothing can roll back to it, like any
rotated secret. An agent without a bundle renders and hashes stacks exactly as
before.

## TLS

Without TLS the agent only listens on loopback (anything else needs
`HUB_AGENT_INSECURE_HTTP=1`). For a remote Hub, mount a certificate and key as
secrets and set the two `HUB_AGENT_TLS_*_FILE` variables. The Hub verifies the
certificate; use one its trust store accepts.

## Rotating the token

1. Create a new secret: `docker secret create hub_agent_token_v2 ./token.txt`.
2. In the stack file, point the `hub_agent_token` entry at it
   (`name: hub_agent_token_v2`, `external: true`) and deploy. The service restarts.
3. Update the token in the Hub's agent connection at the same time.
   Between the restart and the Hub update the Hub shows the agent as unreachable;
   nothing else changes.
4. Remove the old secret: `docker secret rm hub_agent_token`.

## Shared extensions storage

The agent unpacks extensions on its own node. By default an app that uses
extensions is pinned to that node so it finds the folder. If the folder is
shared storage that every node mounts (NFS, for example), set
`HUB_AGENT_EXTENSIONS_SHARED=on` and the pin is dropped. Keep
`HUB_AGENT_EXTENSIONS_ROOT` and `HUB_AGENT_EXTENSIONS_HOST_ROOT` pointing at the
same mount.

On start the agent removes leftovers of a crash: unpack containers and `.tmp-*`
folders more than five minutes old. A younger one may still be in use.

## Registry auth

For private registries mount a docker `config.json` as a secret and set
`HUB_AGENT_REGISTRY_AUTH_FILE`. Credentials are sent only to the registry that
matches the image being pulled, never anywhere else.

From 0.2.8 the Hub can also hand credentials over per request (below); a
request's own credential beats the file for that registry.

## Pull credentials per request (0.2.8)

The Hub keeps private-registry credentials sealed and sends them only with the
write that needs them: `PUT /v1/stacks/:name`, `POST /v1/stacks/:name/restart`
and `POST /v1/stacks/:name/scale` take an optional header

```
X-Hub-Pull-Auth: base64url({"<registry host>": {"username": "…", "password": "…"}})
```

- At most 16 KB decoded and 10 registries; a host is lower-case `host[:port]`
  (`docker.io` for Docker Hub); a user name has no `:`; printable text only.
  Anything else is `400 PULL_AUTH_INVALID` and nothing reaches the Engine.
- The agent uses an entry, for its own registry only, as the `X-Registry-Auth`
  of the image pulls (app, extensions) and service writes of THAT request. This
  is the Engine API form of `docker stack deploy --with-registry-auth`: swarm
  keeps it with the service in its encrypted raft store so its nodes can pull.
- It is never written to a file, logged or answered. Health answers
  `pull_auth: true`.

## Hub images (0.2.8)

On a box the Hub built (`HUB_AGENT_SELF_UPDATE=1`), `PUT /v1/self/images
{images: [...]}` replaces the image repositories the Hub adds beside
`HUB_AGENT_IMAGES`. An entry is a whole repository
(`registry.example.com/group/app`) or a prefix ending in `/`
(`registry.example.com/group/`) that must name a registry host (a dot, a port
or `localhost`: a Docker Hub prefix such as `library/` is refused). At most 50.
The list is written to `<HUB_AGENT_STATE_DIR>/hub-images.json` (0600, temp file
renamed) and read at start; a file that cannot be read is no list. A bad body is
`400 IMAGES_INVALID` and writes nothing. With self-update off the route is
`404` and the file is never read: a hand-run agent runs its
`HUB_AGENT_IMAGES` only. Health answers `hub_images` (the list, or `null`).
Images are still pinned by digest; the list widens nothing else.

## Host reboots (0.2.8)

The agent never runs anything on the host. A box the Hub builds gets two small
systemd units from its boot script, and the agent talks to them through files
in `HUB_AGENT_HOST_DIR` (inside the state folder, so no new mount):

- `nivaro-host-status.timer` (2 minutes after boot, then every 30 minutes, and
  after every `dnf-automatic` run) writes `status.json`: whether `dnf
  needs-restarting -r` says a reboot is needed (or the default kernel differs
  from the running one), since when, the running and default kernels, the boot
  id and the boot time. The agent reads it (8 KB cap, a fixed shape; anything
  else reads as `unreadable`).
- `nivaro-reboot.path` watches `reboot.request`. Its service reads at most 512
  bytes, deletes the file, and reboots only when the request is younger than 15
  minutes and names the boot it is read in, so a request reboots the box at
  most once.

`GET /v1/health` answers `host`: `null` without `HUB_AGENT_HOST_DIR`, else
`{state, reboot_required, reboot_required_since, running_kernel,
installed_kernel, boot_id, booted_at, checked_at, reboot_requested_at}`.
`state` is `ok`, `pending` (no status yet; on a box built before 0.2.8 user data
it stays so), `unreadable`, or `stale` (older than 2 hours, or written in an
earlier boot). `boot_id` is read by the agent itself
(`/proc/sys/kernel/random/boot_id`, the host's), so the Hub can tell a new boot
from an old one without trusting the status file.

`POST /v1/host/reboot {confirm: 'reboot', boot_id}` (the boot id health
reported) writes the request (temp file renamed, 0600) at once and answers
`202 {rebooting: true, boot_id}`. It never waits behind a stack write: while
an apply, restart, scale or removal is queued or running it answers `409
AGENT_BUSY` and writes nothing. `400 REBOOT_INVALID` for
any other body, `409 BOOT_CHANGED` when the box booted again since, `409
REBOOT_PENDING` while a request younger than 15 minutes waits, `503
HOST_UNKNOWN` when the agent cannot read the boot id. The Hub then waits for
health to answer again with a new `boot_id` over the same pinned certificate.

## Health

The container healthcheck is a TCP connect to the listen port (every 30 s, 15 s
timeout, 3 retries, 30 s start period: a short timeout got the agent killed on a
loaded host). `GET /v1/health` needs the token and is what the Hub uses. It
answers `traefik_version` too, so a shared deployment's upgrade plan refuses a
host pattern on a Traefik v2 agent before anything is applied. `ca_bundle` says
whether `HUB_AGENT_CA_BUNDLE_FILE` is set (never its contents). From 0.2.4
`scale` carries the bounds the scale endpoint holds every role to. From 0.2.5
`edge_tls` says whether `HUB_AGENT_TRAEFIK_DYNAMIC_DIR` is set (never the
path; `false` with `HUB_AGENT_EDGE_TLS=off`). From 0.2.6 `postgres_offered` says
whether `HUB_AGENT_POSTGRES_IMAGE` is set and `traefik_image` is the image
`HUB_AGENT_TRAEFIK_SERVICE` names in its spec (null when not set, not found or the
Engine does not answer within 3 s; the requested image, not proof Traefik runs
it — see Self-update). From 0.2.7 `redirects` is `true` and `hub_zones` is the
Hub zones list (null on a hand-run agent). From 0.2.8 `hub_images` (the Hub's
image list, null on a hand-run agent), `pull_auth: true` and `host` (see Host
reboots). In enrol mode
health needs no token and answers only `{mode: 'enrol', agent_version}`.

## Storage health

The storage path is `HUB_AGENT_VOLUME_EXPORT_MOUNT` with NFS volume options (the
same export-root mount the volume work uses) and `HUB_AGENT_STORAGE_PATH` with
local volumes. With it set, `GET /v1/health` carries `storage`:
`{configured, kind: nfs|local, state: ok|pending|not_configured|unreadable|timeout,
total_bytes, free_bytes, used_bytes, used_pct, tree: {bytes, files, complete,
walked_at} | null, checked_at}`. The health call never waits on it: it answers
the last reading at once (`pending` before the first) and refreshes it in the
background every 30 s; a refresh still out after 5 s (a hung NFS mount) reads as
`timeout` with the last good figures, and no second one starts while it is out.
The tree (off by default on NFS) is walked in the background at most every 15
minutes, one directory at a time, links never followed, stopped at 2 million
entries or 2 minutes (`complete: false`). Figures and fixed words only: never a
path or a file name. Read-only: it creates, changes and removes nothing. For
local volumes, for example:

```yaml
    volumes:
      - type: bind
        source: /var/lib/docker/volumes
        target: /storage
        read_only: true
    environment:
      HUB_AGENT_STORAGE_PATH: /storage
```

The Hub reads it every 15 minutes (Apps hub → Storage, and each Docker driver's
page) and warns administrators and the owners of the apps on the driver at
80 % and 90 %.
