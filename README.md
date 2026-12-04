# amp-orb-instabox

[English](README.md) | [简体中文](README.zh-CN.md)

Run [Amp self-hosted orbs](https://ampcode.com/docs/orbs/self-hosted) on [Instabox](https://instabox.sh) Linux/amd64 sandboxes.

- **Pause and restore**: Suspend preserves memory and disk. Hibernate keeps the disks in an Instabox snapshot and frees the sandbox slot.
- **Project snapshots**: Amp project snapshots are saved as Instabox snapshots so new orbs start warm.
- **Multi-account native**: Configure 1 account (e.g. a paid workspace) or multiple accounts (e.g. multiple free or paid workspaces, with optional per-key proxy) using the exact same `accounts.json` format.
- **Stateless provider**: All state lives in your Instabox workspace(s)—no local database required.

### How It Works

Your machine (or Docker container) only runs a lightweight **provider daemon** (`amp orb provider`), which listens to Amp for `spawn`, `pause`, and `delete` jobs and calls the Instabox CLI. The actual coding sandboxes run **in the cloud on Instabox**, not on your machine.

The provider uses three kinds of Instabox snapshots.
- **Base image snapshots (`aoi-img-*`)**: Built/imported by `image sync` from Amp's OCI image; used as the starting image for new orbs.
- **Project snapshots (`aoi-snap-*`)**: Saved automatically during `pause` when Amp requests a project snapshot; reused when spawning new orbs for the same project.
- **Hibernated orb snapshots (`aoi-orb-*`)**: Saved per orb and restored on the same account.

---

## 1. Prerequisites & Configuration (One Way)

There are only **two config files** (both ignored by Git):

1. **`.env`** → holds your Amp provider token (`AMP_ORB_PROVIDER_TOKEN`) and optional global settings.
2. **`accounts.json`** → holds your Instabox account(s) (1 entry for a single key, or multiple entries for multi-account scheduling and optional per-key proxies).

### 1.1 Get `AMP_ORB_PROVIDER_TOKEN` (from Amp)

1. Open Amp → **Settings → Orbs**.
2. Add/create a **self-hosted orb provider**.
3. Copy the generated token (starts with `aop_live_...`).

> **Important:** Run only **one** provider process per `AMP_ORB_PROVIDER_TOKEN`.

### 1.2 Get Instabox API Key(s) (from Instabox)

Create an Instabox workspace API key with **all 6 scopes**:

- `machines:read`, `machines:write`, `machines:delete`
- `images:read`, `images:write`, `images:delete`

Create it in the Instabox Dashboard or via CLI:

```sh
instabox keys create --name amp-orb \
  --scope machines:read,machines:write,machines:delete,images:read,images:write,images:delete
```

> **Note:** `instabox keys create` omits `images:write` and `images:delete` by default—include all 6 scopes above, or `image sync` and snapshot saving will fail.

### 1.3 Create `.env` and `accounts.json`

```sh
cp .env.example .env
cp accounts.example.json accounts.json
```

Fill in `.env`:

```dotenv
AMP_ORB_PROVIDER_TOKEN=aop_live_...
```

Fill in `accounts.json` (single account or multiple accounts—same format; `name`, `proxy`, `autoSuspend`, and `pause` are optional):

```json
[
  {
    "name": "paid-1",
    "apiKey": "ibk_..."
  }
]
```

Multiple accounts with optional per-key proxies and `autoSuspend` (e.g. mixing Free and Paid, or multiple Free accounts):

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

Where the two files go for each deployment method:

| Deployment method | `.env` (`AMP_ORB_PROVIDER_TOKEN`) | `accounts.json` (Instabox keys) |
| --- | --- | --- |
| **Docker Compose (recommended)** | `.env` in repo root | `accounts.json` in repo root (mounted automatically by `compose.yaml`) |
| **Local Node.js CLI** | `.env` (`set -a; source .env; set +a`) | `./accounts.json` (auto-loaded, or set `AOI_ACCOUNTS=/path/to/accounts.json`) |
| **Standalone Docker** | `--env-file provider.env` | `-v "$PWD/accounts.json:/app/accounts.json:ro" -e AOI_ACCOUNTS=/app/accounts.json` |
| **systemd** | `/etc/amp-orb-instabox/provider.env` (`chmod 600`) | `/etc/amp-orb-instabox/accounts.json` (`chmod 600`) |
| **Kubernetes** | Secret `amp-orb-instabox` (`AMP_ORB_PROVIDER_TOKEN`) | Same Secret (`AOI_ACCOUNTS` as inline JSON array) |

---

## 2. Quick Start

### Option A: Docker Compose (Recommended)

No local Node.js, `amp`, `instabox`, or `crane` installation required—the Docker image bundles everything.

```sh
git clone https://github.com/CorrectRoadH/amp-orb-instabox.git
cd amp-orb-instabox

# 1. Create .env and accounts.json, then fill in your keys
cp .env.example .env
cp accounts.example.json accounts.json
$EDITOR .env accounts.json

# 2. Build, sync the base image, and start the provider
docker compose up -d

# 3. Watch logs (initial image sync takes a few minutes)
docker compose logs -f
```

`compose.yaml` defines two chained services: `image-sync` (one-shot init that ensures the base snapshot is ready) and `provider` (runs `amp orb provider` with `restart: unless-stopped` after `image-sync` succeeds). Both mount `./accounts.json` read-only automatically.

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

# 2. Create .env and accounts.json, fill in your keys, and load .env
cp .env.example .env
cp accounts.example.json accounts.json
$EDITOR .env accounts.json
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

## 3. Multi-Account Scheduling & Instabox Free Plan

### How Multi-Account Scheduling Works

- **Paid account (1 entry in `accounts.json`)**: A single paid key can run multiple concurrent orbs; no proxy required.
- **Multiple accounts (paid, free, or mixed)**: When creating a new orb, the provider prefers accounts that already hold the project snapshot (`ORB_SNAPSHOT_ID`), then picks the account with the fewest existing sandboxes. If an account hits a normal platform limit (e.g. Free plan's 1-instance limit, quota exceeded, or `no_capacity`), it moves on to the next account. If every candidate is at its limit, the provider tries to hibernate the oldest eligible idle orb on a hibernate account and retries that account once.
- **Existing orbs (`spawn` resume, `pause`, `delete`)**: Automatically routed back to the exact account (and proxy) that owns the sandbox.
- **Maintenance commands**: `image sync`, `doctor`, and `prune` run across every account in `accounts.json`.

> **Note:** Project snapshots belong to the Instabox workspace where they were saved. If that account is full when spawning a new orb, another account starts from its base snapshot instead.

### Account pause mode

Set `pause` in `accounts.json` to `auto`, `suspend`, or `hibernate`. The default, `auto`, hibernates on Free accounts and suspends on other plans. When Amp requests a project snapshot, the provider saves it and suspends the sandbox on every plan.

Hibernation saves the root disk and `/data` and ends running processes. Restore on the same account took about 10 minutes in testing, so the first spawn may time out while Instabox continues copying. The provider reserves one snapshot slot for image sync. When space runs low, it can drop the oldest ready snapshot of another hibernated orb. That orb then starts from its project or base snapshot. If a hibernation cannot obtain a ready snapshot, the provider keeps the sandbox and falls back to suspend.

### Instabox Free Plan Notes

If your account(s) are on the **Free** plan, two plan limits apply:

1. Idle timeout must be `30m` (set `"autoSuspend": "30m"` per account in `accounts.json`, or globally via `AOI_AUTO_SUSPEND=30m` in `.env`).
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
| `AOI_ACCOUNTS` | No | `./accounts.json` | Path to the Instabox accounts JSON file (see [`accounts.example.json`](accounts.example.json)) or an inline JSON array of `{ name?, apiKey, proxy?, autoSuspend?, pause? }`. |
| `AOI_TYPES` | No | Built-in [`types.json`](types.json) | Path to a JSON map of `ORB_TYPE` → `{ vcpus, memMiB }`. Must include a `default` entry and only sizes allowed by your plan. Use [`types.free.json`](types.free.json) for Free. |
| `AOI_AUTO_SUSPEND` | No | `0` | Default Instabox idle auto-suspend duration (`0` lets Amp control pauses). Can be overridden per account in `accounts.json`. **Must be `30m` on the Free plan.** |
| `AOI_SECRETS` | No | `none` | Instabox org Secrets injected *inside* orb sandboxes (`none`, `all`, or `NAME1,NAME2`). Kept `none` by default so personal secrets stay out of orbs (Amp supplies Git credentials itself). |
| `AOI_ALLOW_DOMAINS` | No | Unset (unrestricted) | Comma-separated outbound domain allow list for orbs. Must include Amp domains (`ampcode.com`, `static.ampcode.com`, `tunnel.ampcode.com`, `storage.googleapis.com`) and your Git host; `doctor` validates Amp's domains. |
| `AOI_PROJECTS` | No | Unset | Comma-separated list of **all** Amp projects whose snapshots may exist in this Instabox workspace. Used only by `prune`. |
| `AMP_API_KEY` | No | Unset | Optional Amp API key (distinct from `AMP_ORB_PROVIDER_TOKEN`). Only needed when running `prune` with `AOI_PROJECTS` in an unattended environment (e.g. cron/CI). |

---

## 5. Maintenance & Operations

### Sync Base Images (`image sync`)

`image sync` turns Amp's OCI orb image into a ready **base snapshot** (`aoi-img-<image-hash>-<digest12>`) inside your Instabox workspace(s), so every new orb boots from it quickly:

- **Idempotent**: Resolves the latest `linux/amd64` OCI digest via `crane`. If a `ready` base snapshot for that digest already exists, it exits immediately without re-importing.
- **Zero-downtime updates**: When Amp publishes a newer orb image, `image sync` imports the new base snapshot first and deletes the previous base snapshot only after the new one is `ready`.
- **Multi-account**: Syncs every account in `accounts.json` automatically.
- **Does not touch project snapshots**: Only manages base image snapshots (`aoi-img-*`), never project snapshots (`aoi-snap-*`).

If an import hits an Instabox limit, `image sync` can hibernate the oldest eligible idle orb on a hibernate account and retry once. If it still cannot import due to the limit, the account is deferred and its ready base snapshots remain available. Other import errors fail the command.

Run `image sync` on startup and schedule it hourly so deferred accounts can sync during the next idle window.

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

- `doctor --check-only`: Read-only check of plan limits, `AOI_TYPES`, `AOI_ALLOW_DOMAINS`, base snapshot readiness, and API key scopes across all accounts.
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
  -v "$PWD/accounts.json:/app/accounts.json:ro" -e AOI_ACCOUNTS=/app/accounts.json \
  --entrypoint /app/dispatch.mjs amp-orb-instabox image sync

# Run the provider
docker run -d --name amp-orb-instabox --restart unless-stopped \
  --env-file provider.env \
  -v "$PWD/accounts.json:/app/accounts.json:ro" -e AOI_ACCOUNTS=/app/accounts.json \
  amp-orb-instabox
```

### systemd

See [`examples/amp-orb-instabox.service`](examples/amp-orb-instabox.service):

1. Place the built `amp-orb-instabox.mjs` at `/opt/amp-orb-instabox/amp-orb-instabox.mjs` and ensure `amp`, `instabox`, and `crane` are on `PATH` (e.g. `/usr/local/bin`).
2. Create the `amp-orb` service user.
3. Put `AMP_ORB_PROVIDER_TOKEN` (and optional `AOI_*`) in `/etc/amp-orb-instabox/provider.env` (`chmod 600`), and your Instabox accounts in `/etc/amp-orb-instabox/accounts.json` (`chmod 600`, readable by `amp-orb`).
4. Install and enable the unit with `systemctl enable --now amp-orb-instabox`.

### Kubernetes

See [`examples/kubernetes.yaml`](examples/kubernetes.yaml):

1. Build and push the Docker image, then update the `image:` fields in `examples/kubernetes.yaml`.
2. Create a Secret named `amp-orb-instabox` containing `AMP_ORB_PROVIDER_TOKEN` and `AOI_ACCOUNTS` (inline JSON array, plus any optional `AOI_*` keys).
3. Apply the Deployment. Its `initContainer` syncs the default image before starting the single `provider` replica (`strategy: Recreate` ensures only one provider runs per token).

---

### Metrics

Compose and Kubernetes start a `metrics serve` sidecar with the same Instabox accounts as the provider. Prometheus scrapes `GET /metrics` on `AOI_METRICS_ADDR` (default `0.0.0.0:9464`). The same listener serves `GET /healthz`. The sidecar refreshes account inventory every `AOI_METRICS_INTERVAL` (default `60s`).

Set `AOI_METRICS_URL=http://127.0.0.1:9465` on the provider to report job outcomes and durations. `AOI_METRICS_EVENTS_ADDR` defaults to `127.0.0.1:9465` and accepts `POST /events`. See the [metrics contract](docs/DESIGN.md#metrics) for names and labels.

## 7. Troubleshooting

- **`accounts.json not found`**: Copy `accounts.example.json` to `accounts.json` in the working directory, or set `AOI_ACCOUNTS` to the file path / inline JSON.
- **`No ready base snapshot` on spawn**: Run `image sync` (or `image sync --image REF` for custom images) before spawning orbs.
- **`ORB_TYPE ... is unavailable on the current plan` or `Set AOI_AUTO_SUSPEND=30m`**: You are on the Instabox Free plan—see [Section 3](#3-multi-account-scheduling--instabox-free-plan).
- **Permission / 403 error during `image sync` or `pause`**: Your Instabox API key is missing `images:write` or `images:delete`. Recreate it with all 6 scopes listed in [Section 1.2](#12-get-instabox-api-keys-from-instabox).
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
