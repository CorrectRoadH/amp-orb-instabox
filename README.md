# amp-orb-instabox

[English](README.md) | [简体中文](README.zh-CN.md)

Run [Amp self-hosted orbs](https://ampcode.com/docs/orbs/self-hosted) on [Instabox](https://instabox.sh) Linux/amd64 sandboxes.

- **Pause & resume with memory and disk**: Instabox suspension preserves both RAM and filesystem state across Amp orb pauses.
- **Project snapshots**: Amp project snapshots are saved as Instabox snapshots so new orbs start warm.
- **Stateless provider**: All state lives in your Instabox workspace—no local database required.

### How It Works

Your machine (or Docker container) only runs a lightweight **provider daemon** (`amp orb provider`), which listens to Amp for `spawn`, `pause`, and `delete` jobs and calls the Instabox CLI. The actual coding sandboxes run **in the cloud on Instabox**, not on your machine.

Two kinds of snapshots are managed in Instabox:
- **Base image snapshots (`aoi-img-*`)**: Built/imported by `image sync` from Amp's OCI image; used as the starting image for new orbs.
- **Project snapshots (`aoi-snap-*`)**: Saved automatically during `pause` when Amp requests a project snapshot; reused when spawning new orbs for the same project.

---

## 1. Prerequisites & API Keys

You need **two credentials** before starting:

### 1.1 `AMP_ORB_PROVIDER_TOKEN` (from Amp)

1. Open Amp → **Settings → Orbs**.
2. Add/create a **self-hosted orb provider**.
3. Copy the generated provider token (starts with `aop_live_...`).

> **Important:** Run only **one** provider process per `AMP_ORB_PROVIDER_TOKEN`.

### 1.2 `INSTABOX_API_KEY` (from Instabox)

Create an Instabox workspace API key with **all 6 scopes**:

- `machines:read`, `machines:write`, `machines:delete`
- `images:read`, `images:write`, `images:delete`

You can create it in the Instabox Dashboard, or with the `instabox` CLI:

```sh
instabox keys create --name amp-orb \
  --scope machines:read,machines:write,machines:delete,images:read,images:write,images:delete
```

> **Note:** `instabox keys create` omits `images:write` and `images:delete` by default—make sure all 6 scopes above are included, or `image sync` and snapshot saving will fail.

### 1.3 Where to Put Your Keys

Copy [`.env.example`](.env.example) to `.env` (already ignored by Git) and fill in the two keys:

```sh
cp .env.example .env
```

```dotenv
AMP_ORB_PROVIDER_TOKEN=aop_live_...
INSTABOX_API_KEY=ibk_...
```

Where the credentials live depends on how you run the provider:

| Deployment method | Where to put the keys |
| --- | --- |
| **Docker Compose (recommended)** | `.env` in the repo root (loaded automatically by `compose.yaml`) |
| **Local Node.js CLI** | `.env` in the repo root (`set -a; source .env; set +a`) or `export` in your shell |
| **Standalone Docker** | `provider.env` passed via `--env-file provider.env` |
| **systemd** | `/etc/amp-orb-instabox/provider.env` (`chmod 600`, root-owned) |
| **Kubernetes** | Secret named `amp-orb-instabox` (see [`examples/kubernetes.yaml`](examples/kubernetes.yaml)) |

---

## 2. Quick Start

### Option A: Docker Compose (Recommended)

No local Node.js, `amp`, `instabox`, or `crane` installation required—the Docker image bundles everything.

```sh
git clone https://github.com/CorrectRoadH/amp-orb-instabox.git
cd amp-orb-instabox

# 1. Create .env and fill in AMP_ORB_PROVIDER_TOKEN and INSTABOX_API_KEY
cp .env.example .env
$EDITOR .env

# 2. Build, sync the base image, and start the provider
docker compose up -d

# 3. Watch logs (initial image sync takes a few minutes)
docker compose logs -f
```

`compose.yaml` defines two chained services: `image-sync` (one-shot init that ensures the base snapshot is ready) and `provider` (runs `amp orb provider` with `restart: unless-stopped` after `image-sync` succeeds).

Run a read-only health check anytime:

```sh
docker compose run --rm --entrypoint /app/dispatch.mjs provider doctor --check-only
```

### Option B: Run Locally with Node.js

**Requirements:**

- **Node.js**: 22.12+ (on Node 22) or 24+ to build; Node 20+ to run the bundled executable.
- **CLIs on `PATH`**:
  - [`amp`](https://ampcode.com) (`npm i -g @ampcode/cli`)
  - [`instabox`](https://instabox.sh) (`npm i -g instabox`)
  - [`crane`](https://github.com/google/go-containerregistry/tree/main/cmd/crane) (used by `image sync` to resolve image digests)

```sh
git clone https://github.com/CorrectRoadH/amp-orb-instabox.git
cd amp-orb-instabox

# 1. Install dependencies and build dist/amp-orb-instabox.mjs
npm ci
npm run build

# 2. Create .env, fill in your keys, and load them into your shell
cp .env.example .env
$EDITOR .env
set -a && source .env && set +a

# 3. Import the base image (required once before first spawn)
./dist/amp-orb-instabox.mjs image sync

# 4. Run preflight checks
./dist/amp-orb-instabox.mjs doctor --check-only

# 5. Start the provider
amp orb provider "$PWD/dist/amp-orb-instabox.mjs"
```

> `amp orb provider` invokes the executable with no arguments and passes `ORB_OPERATION`, `ORB_ID`, and job-specific environment variables automatically.

---

## 3. Instabox Free Plan & Multi-Key Auto-Fallback

### Single Paid Key vs. Multi-Key Pool

- **Paid account (single key)**: One `INSTABOX_API_KEY` can run multiple concurrent orbs—no extra setup or proxy needed.
- **Multiple keys (paid or free, with automatic fallback)**: You can configure a pool of Instabox keys. When creating a new orb, the provider prefers accounts that already have the project snapshot, then picks the least-loaded account; if an account hits a normal platform limit (e.g., Free plan's 1-instance limit, quota exceeded, or `no_capacity`), it automatically falls back to the next account. If every account is at its limit, the normal limit error is returned.
- **Proxies are optional**: Leave `proxy` unset if you don't need per-key proxies, or assign a different HTTP/HTTPS/SOCKS5 proxy to each key.

#### Option 1: Simple Multi-Key in `.env` (no per-key proxy)

```dotenv
INSTABOX_API_KEYS=ibk_key1,ibk_key2,ibk_key3
```

#### Option 2: Multi-Key with Per-Key Proxy / `autoSuspend` (`AOI_ACCOUNTS`)

Copy [`accounts.example.json`](accounts.example.json) to `accounts.json` (already ignored by Git):

```json
[
  {
    "name": "free-1",
    "apiKey": "ibk_...",
    "proxy": "http://user:pass@proxy1.example.com:8080",
    "autoSuspend": "30m"
  },
  {
    "name": "free-2",
    "apiKey": "ibk_...",
    "proxy": "socks5://127.0.0.1:1081",
    "autoSuspend": "30m"
  },
  {
    "name": "paid-1",
    "apiKey": "ibk_..."
  }
]
```

Then point `AOI_ACCOUNTS` to the file path (for local runs) or pass the JSON array inline in `.env`:

```dotenv
# Local Node.js:
AOI_ACCOUNTS=./accounts.json

# Docker / Docker Compose (inline JSON works without adding volume mounts):
# AOI_ACCOUNTS=[{"name":"free-1","apiKey":"ibk_...","proxy":"http://user:pass@proxy1.example.com:8080","autoSuspend":"30m"}]
```

> **Note:** If you prefer a file in Docker Compose, mount `- ./accounts.json:/app/accounts.json:ro` on both services in `compose.yaml` and set `AOI_ACCOUNTS=/app/accounts.json`. `image sync`, `doctor`, and `prune` automatically run across all configured accounts. Project snapshots (`ORB_SNAPSHOT_ID`) belong to the Instabox workspace where they were saved; if that account is full when spawning, another account falls back to its base snapshot.

### Instabox Free Plan Notes

If any Instabox workspace is on the **Free** plan, there are two plan limits:

1. Idle timeout must be `30m` (`AOI_AUTO_SUSPEND=30m` globally, or `"autoSuspend": "30m"` per account in `accounts.json`).
2. Only **4 vCPUs / 8192 MiB** is allowed.

For Free-only setups, uncomment these lines in `.env` (using the ready-made [`types.free.json`](types.free.json)):

```dotenv
AOI_AUTO_SUSPEND=30m
# For Docker / Docker Compose:
AOI_TYPES=/app/types.free.json
# For local Node.js runs:
# AOI_TYPES=./types.free.json
```

> Note: `image sync` and the full `doctor` check each temporarily create one sandbox, so make sure your plan has room for one sandbox during setup.

---

## 4. Configuration Reference

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `AMP_ORB_PROVIDER_TOKEN` | Yes | — | Provider token from Amp (**Settings → Orbs**). Keep one provider process per token. |
| `INSTABOX_API_KEY` | One of the 3 | — | Single Instabox workspace API key with `machines:{read,write,delete}` and `images:{read,write,delete}`. |
| `INSTABOX_API_KEYS` | One of the 3 | — | Comma-separated list of Instabox API keys for multi-account auto-fallback (no per-key proxy). Overrides `INSTABOX_API_KEY`. |
| `AOI_ACCOUNTS` | One of the 3 | — | Path to a JSON file (see [`accounts.example.json`](accounts.example.json)) or inline JSON array of `{ name?, apiKey, proxy?, autoSuspend? }` for multi-account fallback and optional per-key proxies. Overrides `INSTABOX_API_KEYS` and `INSTABOX_API_KEY`. |
| `AOI_TYPES` | No | Built-in [`types.json`](types.json) | Path to a JSON map of `ORB_TYPE` → `{ vcpus, memMiB }`. Must include a `default` entry and only sizes allowed by your plan. Use [`types.free.json`](types.free.json) for Free. |
| `AOI_AUTO_SUSPEND` | No | `0` | Instabox idle auto-suspend duration. `0` lets Amp control pauses. **Must be `30m` on the Free plan.** |
| `AOI_BASE_TEMPLATE` | No | `minimal` | Instabox template used by `image sync` to rebuild Amp's image (Pro plan and up: lean 8 GiB root, no desktop/VNC/Docker). Falls back to `instabox snapshot import` when set to `none`, on the Free plan, or if the image OS differs. |
| `AOI_SECRETS` | No | `none` | Instabox org Secrets injected *inside* orb sandboxes (`none`, `all`, or `NAME1,NAME2`). Kept `none` by default so personal secrets stay out of orbs (Amp supplies Git credentials itself). |
| `AOI_ALLOW_DOMAINS` | No | Unset (unrestricted) | Comma-separated outbound domain allow list for orbs. Must include Amp domains (`ampcode.com`, `static.ampcode.com`, `tunnel.ampcode.com`, `storage.googleapis.com`) and your Git host; `doctor` validates Amp's domains. |
| `AOI_PROJECTS` | No | Unset | Comma-separated list of **all** Amp projects whose snapshots may exist in this Instabox workspace. Used only by `prune`. |
| `AMP_API_KEY` | No | Unset | Optional Amp API key (distinct from `AMP_ORB_PROVIDER_TOKEN`). Only needed when running `prune` with `AOI_PROJECTS` in an unattended environment (e.g. cron/CI). |

---

## 5. Maintenance & Operations

### Sync Base Images (`image sync`)

`image sync` turns Amp's OCI orb image into a ready **base snapshot** (`aoi-img-<image-hash>-<digest12>`) inside your Instabox workspace(s), so every new orb boots from it quickly:

- **Idempotent**: Resolves the latest `linux/amd64` OCI digest via `crane`. If a `ready` base snapshot for that digest already exists, it exits immediately without re-importing.
- **Zero-downtime updates**: When Amp publishes a newer orb image, `image sync` builds/imports the new base snapshot first and deletes the previous base snapshot only after the new one is `ready`.
- **Multi-account**: Syncs every configured Instabox account automatically.
- **Does not touch project snapshots**: Only manages base image snapshots (`aoi-img-*`), never project snapshots (`aoi-snap-*`).

Run `image sync` on startup and schedule it daily to stay up to date with new Amp orb images.

```sh
# Local
./dist/amp-orb-instabox.mjs image sync
./dist/amp-orb-instabox.mjs image sync --image <CUSTOM_ORB_IMAGE>

# Docker Compose
docker compose run --rm image-sync
docker compose run --rm --entrypoint /app/dispatch.mjs provider image sync --image <CUSTOM_ORB_IMAGE>
```

> Run one `image sync` per image reference at a time.

### Health Checks (`doctor`)

- `doctor --check-only`: Read-only check of plan limits, `AOI_TYPES`, `AOI_ALLOW_DOMAINS`, base snapshot readiness, and API key scopes.
- `doctor`: Everything above, plus launches a temporary sandbox to verify the `user` account, passwordless `sudo`, `git >= 2.34`, `amp`, `node`, and `tmux`, then deletes it.

```sh
# Local
./dist/amp-orb-instabox.mjs doctor --check-only
./dist/amp-orb-instabox.mjs doctor

# Docker Compose
docker compose run --rm --entrypoint /app/dispatch.mjs provider doctor --check-only
```

### Clean Up (`prune`)

- **Always cleans**: Failed (`error`) sandboxes owned by `amp-orb-instabox` (`managed-by=amp-orb-instabox`).
- **When `AOI_PROJECTS` is set**: Also removes unreferenced project snapshots (`aoi-snap-*`) that no longer belong to any listed Amp project (set `AMP_API_KEY` if running unattended).
- **Never touches**: Running/suspended orbs, sandboxes not created by this provider, or base image snapshots (`aoi-img-*`).

> **Warning:** Only set `AOI_PROJECTS` when it lists **every** Amp project sharing this Instabox workspace; otherwise snapshots from unlisted projects would be pruned. Without `AOI_PROJECTS`, `prune` only removes failed sandboxes.

```sh
# Local
./dist/amp-orb-instabox.mjs prune

# Docker Compose
docker compose run --rm --entrypoint /app/dispatch.mjs provider prune
```

---

## 6. Production Deployment

### Standalone Docker

```sh
docker build -t amp-orb-instabox .

# Initial base image sync
docker run --rm --env-file provider.env \
  --entrypoint /app/dispatch.mjs amp-orb-instabox image sync

# Run the provider
docker run -d --name amp-orb-instabox --restart unless-stopped \
  --env-file provider.env amp-orb-instabox
```

### systemd

See [`examples/amp-orb-instabox.service`](examples/amp-orb-instabox.service):

1. Place the built `amp-orb-instabox.mjs` at `/opt/amp-orb-instabox/amp-orb-instabox.mjs` and ensure `amp`, `instabox`, and `crane` are on `PATH` (e.g. `/usr/local/bin`).
2. Create the `amp-orb` service user.
3. Copy `.env.example` to `/etc/amp-orb-instabox/provider.env`, fill in your keys, and lock down permissions (`chmod 600 /etc/amp-orb-instabox/provider.env`).
4. Install and enable the unit with `systemctl enable --now amp-orb-instabox`.

### Kubernetes

See [`examples/kubernetes.yaml`](examples/kubernetes.yaml):

1. Build and push the Docker image, then update the `image:` fields in `examples/kubernetes.yaml`.
2. Create a Secret named `amp-orb-instabox` containing `AMP_ORB_PROVIDER_TOKEN` and `INSTABOX_API_KEY` (plus any optional `AOI_*` keys).
3. Apply the Deployment. Its `initContainer` syncs the default image before starting the single `provider` replica (`strategy: Recreate` ensures only one provider runs per token).

---

## 7. Troubleshooting

- **`No ready base snapshot` on spawn**: Run `image sync` (or `image sync --image REF` for custom images) before spawning orbs.
- **`ORB_TYPE ... is unavailable on the current plan` or `Set AOI_AUTO_SUSPEND=30m`**: You are on the Instabox Free plan—see [Section 3](#3-instabox-free-plan--multi-key-auto-fallback).
- **Permission / 403 error during `image sync` or `pause`**: Your `INSTABOX_API_KEY` is missing `images:write` or `images:delete`. Recreate it with all 6 scopes listed in [Section 1.2](#12-instabox_api_key-from-instabox).
- **Duplicate/conflicting orb events**: Ensure only **one** provider process is running for a given `AMP_ORB_PROVIDER_TOKEN`.

---

## Development & Architecture

```sh
npm ci
npm run typecheck
npm test
npm run build
```

See [docs/DESIGN.md](docs/DESIGN.md) for lifecycle details, naming conventions, and design notes.
