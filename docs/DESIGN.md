# amp-orb-instabox design

A dispatch program for [Amp self-hosted orbs](https://ampcode.com/docs/orbs/self-hosted) that runs each orb as an [instabox](https://instabox.sh) sandbox, with all three orb capabilities:

| Capability | How instabox provides it |
| --- | --- |
| Memory (processes survive pause) | `suspend` accounts: `pause` → `instabox suspend`; `spawn` on a suspended box → `instabox resume`. `hibernate` accounts: none |
| Disk (files survive pause) | `suspend` accounts: a suspended box keeps root disk and `/data`. `hibernate` accounts: `pause` saves both disks to a per-orb snapshot and deletes the box; `spawn` creates the box again from that snapshot |
| Project snapshots | `pause` with `ORB_SNAPSHOT_ID` → live `instabox snapshot save`; `spawn` with a known `ORB_SNAPSHOT_ID` → `instabox create --snapshot` |

Each account has a pause mode (see [Pause modes](#pause-modes)). Free accounts allow one sandbox in any state, so they `hibernate`: a paused orb gives its machine slot back instead of holding it suspended.

## Goals and non-goals

Goals:

- One program, `amp-orb-instabox`, that `amp orb provider` runs for every job.
- Every operation is idempotent and stays inside Amp's limits: 5 minutes, or 10 minutes for a `pause` that saves a snapshot.
- No local state. The instabox account is the only state store: boxes are found by name and metadata, snapshots by name prefix.
- `ORB_TYPE` maps to instabox sizes.

Non-goals:

- macOS or GPU orbs. Amp orbs are Linux; instabox macOS boxes cannot be suspended.
- ARM64. instabox sandboxes are `linux/amd64`, so only the x64 Amp image is used.
- Running the provider process itself. The repo ships a container image and service examples; where it runs is up to the operator.

## Components

```
amp orb provider ──(env: ORB_*)──▶ amp-orb-instabox dispatch ──▶ instabox CLI (--json) ──▶ api.instabox.sh
                                   amp-orb-instabox image sync    (cron / provider start)
                                   amp-orb-instabox prune         (cron)
                                   amp-orb-instabox doctor        (manual)
```

- Language: TypeScript on Node 20+, compiled to one ESM file. Node is already needed for the Amp CLI on the provider host.
- instabox access: shell out to the `instabox` CLI with `--json`. The CLI covers everything needed (`--user`, `--meta`, `exec --background`, `snapshot import`, idempotency keys); the TypeScript SDK lacks image import and the Linux user option. All calls go through one `instabox.ts` module so a later move to the HTTP API touches one file.
- Credentials: `INSTABOX_API_KEY` (scopes `machines:read machines:write machines:delete images:read images:write images:delete`), `AMP_ORB_PROVIDER_TOKEN` for the provider, optional `AMP_API_KEY` for the archived check below.

## Naming

| Amp value | instabox object |
| --- | --- |
| `ORB_ID` (`amp-<thread id>`) | Sandbox named `ORB_ID` lowercased, metadata `managed-by=amp-orb-instabox`, `orb-id=<ORB_ID>`. Names are 1–63 chars; `amp-` + a UUID fits. |
| `ORB_IMAGE` | Base snapshots `aoi-img-<first 12 hex of sha256(image ref)>-<digest12>`, imported by `image sync` |
| `ORB_SNAPSHOT_ID` | Snapshots `aoi-snap-<sanitized id>-<unix seconds>`; the newest `ready` one wins |
| Hibernated orb | Snapshots `aoi-orb-<ORB_ID lowercased>-<unix seconds>` on the account that held the box; the newest `ready` one wins |

Sanitizing maps any character outside `[A-Za-z0-9._-]` to `-` and appends 8 hex of the sha256 of the raw ID when anything was changed or the name would exceed 128 chars.

A snapshot ID gets a new timestamped name on every save because instabox snapshot names are unique and cannot be overwritten in place. After a save becomes `ready`, older snapshots with the same prefix are deleted (keep 1). A crash between the two steps leaves an extra snapshot, never a missing one.

## Operations

### spawn

1. Look up the sandbox by name.
   - `running`: go to step 3.
   - `suspended`: `instabox resume` (memory and processes come back).
   - `stopped`: `instabox start`.
   - transitional states: `instabox wait` for `creating`, `starting` and `resuming`; poll `instabox ls --json` for `suspending` and `stopping`. Re-evaluate once the state changes. CLI `wait` targets running only.
   - `error`: delete and treat as missing.
   - missing: step 2.
2. Create: source is the newest ready `aoi-snap-<ORB_SNAPSHOT_ID>-*` if one exists, else the base snapshot for `ORB_IMAGE`. If the base snapshot is missing, fail with a message telling the operator to run `image sync` (an import takes minutes and would blow the 5-minute budget).

   ```
   instabox create --name <orb> --snapshot <source> --user user
     --vcpus/--mem-mib from ORB_TYPE --auto-suspend "${AOI_AUTO_SUSPEND:-0}"
     --meta managed-by=amp-orb-instabox --meta orb-id=<ORB_ID>
     --no-vault --secrets none --ready-timeout 4m --json
   ```

   `--auto-suspend 0` because Amp drives pause; an instabox idle pause would freeze a working agent that is waiting on a model. `--no-vault --secrets none` keeps the operator's personal credentials out of orbs; Amp supplies Git credentials itself.
3. Prepare (as root via `sudo`, idempotent): `hostname localhost` (as Amp's Vercel example does) and make sure `/home/user` is the writable home Amp expects (see open question 1).
4. Start bootstrap detached as `user`:

   ```
   instabox exec <orb> --background --env ORB_TOKEN=… [--env AMP_URL=…] --
     'cd /home/user && HOME=/home/user exec amp orb bootstrap >>/home/user/.amp-bootstrap.log 2>&1'
   ```

   Every spawn starts bootstrap again, as Amp's E2B and exe.dev examples do; `ORB_TOKEN` is short-lived and new on each spawn.
5. Print each step to stdout; Amp shows spawn output in the thread's setup log.

### pause

1. Look up the sandbox. Missing: exit 0 (already hibernated, or never created).
2. Wait out transitional states, including a box with a pending `operationId`.
3. If `ORB_SNAPSHOT_ID` is set: `instabox snapshot save <orb> --name aoi-snap-<id>-<ts>` (live, no stop), poll `snapshot ls --json` for `ready` with a deadline of 8 minutes, then delete older snapshots with the same prefix. instabox refuses to save a paused box (`409`), so a box that is already `suspended` (a retried pause, or an instabox idle pause) is resumed first, saved, then suspended again. A `stopped` box is saved as it is. Then suspend (step 4, `suspend` mode) on every account: Amp follows such a pause with a spawn of the same orb, so hibernating here would only force a slow restore.
4. Otherwise, by the account's pause mode (see [Pause modes](#pause-modes)):
   - `suspend`: if the box is `running`, `instabox suspend`; if already `suspended` or `stopped`, nothing.
   - `hibernate`: [hibernate](#hibernate) the box; path `hibernated`.

Optional, with `AMP_API_KEY` and `ARCHIVED_ACTION=stop`: call `GET /api/v2/threads/T-<id>/metadata`; for an archived thread on a `suspend` account, `instabox stop` instead of suspend (a box that is already `suspended` cannot be stopped directly: use `instabox stop --discard-memory`). That drops the saved memory of a thread nobody is expected to reopen soon; disk is kept, so a later spawn still works (and runs `.agents/resume`).

### Pause modes

Measured 2026-12-04 on Free accounts (`~/WorkNote/Prompts/amp-orb-instabox/reports/exp-hibernate*.md`):

- `limits.maxMachines` counts sandboxes in any state, so a suspended orb holds the account's only slot and every other spawn there fails with exit 5.
- `limits.maxSnapshots` (5) is enforced on new saves (`429 quota_exceeded`).
- A full live snapshot (16 GiB root + 20 GiB `/data`) was `ready` in 64 s. `create --snapshot` from it took 634 s (10 min `copying`, then `downloading`) and restored the repository exactly; a create from the base snapshot took 14 s.

The account field `pause` in `accounts.json` picks the mode:

| Value | Behaviour |
| --- | --- |
| `auto` (default) | `hibernate` when the account's `usage --json` reports `org.tier` `free`, else `suspend`. Usage is read at most once per dispatch process, only when pause or eviction needs it |
| `suspend` | Keep the box suspended: memory and disk survive, the box keeps its slot |
| `hibernate` | Save the box's disks to a per-orb snapshot and delete the box: disk survives, memory does not, the slot is freed |

A hibernated orb keeps every file (root disk and `/data`), so Amp's next spawn finds the disk as it was and runs `.agents/resume`. Running processes are lost, as on a provider without memory. Restoring is slow (about 10 minutes measured); that is accepted.

### hibernate

Per-orb snapshots are named `aoi-orb-<ORB_ID lowercased>-<unix seconds>`. They live on the account that held the box; a restore must happen on the same account.

1. If the box is `suspended`, `instabox resume --no-vault` it (instabox cannot save a paused box). A `stopped` box is saved as it is.
2. Reuse: if a `ready` or `pending` `aoi-orb-<orb>-*` snapshot exists whose `createdAt` is later than the box's `runStartedAt`, the box has not run since it was taken (a retried pause): use it and skip to step 5.
3. Make room: count the account's snapshots against `limits.maxSnapshots`, keeping 1 slot free for `image sync`. If no slot is free, delete the oldest `ready` `aoi-orb-*` snapshot of another orb that has no box on this account (least recently hibernated; an orb that still has a box may be mid-hibernate and its snapshot must not be dropped), log `Dropping hibernated state of <orb>`, and recount. That orb's next spawn starts from its project or base snapshot; Amp restores its Git changes and everything else on its disk is lost. Never delete `aoi-img-*` or `aoi-snap-*` here. If nothing can be dropped, suspend the box instead (path `suspended`) and log why: never delete a box without a snapshot.
4. `instabox snapshot save <box> --name aoi-orb-<orb>-<ts> --no-wait`, then poll `snapshot ls --json` until `ready`, within the operation budget.
5. `instabox rm --yes <box>`, then delete older `aoi-orb-<orb>-*` snapshots (keep the newest `ready`).

If the snapshot is not `ready` before the budget runs out, suspend the box and exit 0 (path `suspended`): data is safe, and the next pause or eviction reuses the pending snapshot through step 2. A failed save (`error` status) is deleted and the box suspended.

### spawn: restore and eviction

Additions to [spawn](#spawn):

- Lookup treats a box with a non-null `operationId` (for example a `create` still copying a snapshot: state `stopped`, `desiredState` `running`) as transitional and waits; it never sends `start` or `resume` to such a box.
- Create source, in order: the newest `ready` `aoi-orb-<orb>-*` on any account (create on that account only; path `restored`), else the project snapshot, else the base snapshot. A restore that is still running when `--ready-timeout` expires (`create` exit 6 with `createRunning`) fails the job with `Restoring hibernated orb <orb> on <account>; it is still copying, retry to continue`. Amp's retry finds the box in its create operation and waits for it.
- When the box is `running` after a restore, delete the orb's `aoi-orb-*` snapshots: the box holds the state again and the slot is freed.
- A hibernated orb whose account has no free machine slot is not moved to another account (that would lose its disk): spawn evicts on that account (below), or fails with a limit error naming the account.

Eviction, when every candidate account for a create fails with a limit error:

1. On `hibernate` accounts only (the hibernated orb's own account when restoring), list managed sandboxes (`managed-by=amp-orb-instabox`) in `suspended` or `stopped` state with no pending operation, excluding the orb being spawned.
2. Hibernate the one with the oldest `updatedAt`, log `Evicting idle orb <name> from <account>`, and retry the create on that account once.
3. Never evict `running` or transitional boxes, unmanaged boxes, or anything on a `suspend` account. With nothing to evict, return the limit error, listing for each account which sandboxes hold its slots.

Suspended boxes on `hibernate` accounts come from instabox's own idle pause (`autoSuspend 30m`, required on Free), from a pause that saved a project snapshot, or from before this mode existed.

### delete

1. Look up the sandbox on every account. Found: `instabox rm --yes <orb>` in any state.
2. Delete the orb's `aoi-orb-<orb>-*` snapshots on every account.

Project snapshots are not deleted here; they belong to the project, not the orb.

## ORB_TYPE

`types.json` (path from `AOI_TYPES`, defaults built in) maps Amp orb type names to instabox sizes:

```json
{
  "default": { "vcpus": 4, "memMiB": 8192 },
  "small":   { "vcpus": 2, "memMiB": 4096 },
  "medium":  { "vcpus": 4, "memMiB": 8192 },
  "large":   { "vcpus": 8, "memMiB": 16384 },
  "xxlarge": { "vcpus": 16, "memMiB": 32768 }
}
```

Unset `ORB_TYPE` uses `default`; an unknown type fails spawn with the list of known types. Sizes must be in the plan (`instabox workspace ls --json` → `allowedSpecs`). A box created from a size-locked snapshot gets that snapshot's size; dispatch logs the mismatch and continues.

## Base snapshots

All plans import the pinned Linux/amd64 OCI image with the same workflow. The default is Amp’s official image. Existing template-built bases remain eligible for spawn until sync verifies the imported replacement and retires them. Project snapshots retain priority.

## Other instabox features

Used:

- **Org Secrets**: `AOI_SECRETS` (default `none`) is passed to `create --secrets`, so orbs can get API keys as instabox placeholders instead of real values on disk.
- **Network policy**: `AOI_ALLOW_DOMAINS` (unset by default) is passed as `--allow-domain`. The list must include Amp's domains (`ampcode.com`, `static.ampcode.com`, `tunnel.ampcode.com`, `storage.googleapis.com`) and the Git host; `doctor` warns when one is missing.
- **Wake on use** is irrelevant: an orb only makes outbound connections, so nothing wakes it except Amp's `spawn`.

Not used, and why:

- **Fork** copies a running or stopped box. Amp has no "copy this orb" operation, and a new thread must start from the project snapshot Amp named, which a `create --snapshot` already does.
- **Restore** rolls a box back to a snapshot in place. Amp never asks an existing orb to go back to a snapshot; a project snapshot is only used for new orbs.
- **Ports and custom domains**: Amp reaches portals, Terminal and Desktop through `tunnel.ampcode.com`.

## Supporting commands

- `image sync [--image REF]`: for the default `us-central1-docker.pkg.dev/amp-prod-0/amp-orb/amp-orb:latest` (and any configured custom image), resolve the Linux/amd64 digest with `crane digest` and import the pinned reference as `aoi-img-<hash>-<digest12>` with `--no-entrypoint`. The CLI has no snapshot alias or rename. Spawn selects the newest ready snapshot in that image family. After a successful verified import, remove previous ready snapshots. A ready legacy snapshot with the unsuffixed name is also eligible. Run at provider start and daily.
  - `snapshot import` needs a free machine slot (it boots a throwaway builder sandbox) and a free snapshot slot (hibernate keeps one reserved). On Free accounts a single suspended orb blocks it (seen 2026-12-04: both accounts `exit 5`).
  - A failed import never deletes a `ready` base snapshot: the previous base keeps spawns working on the older image. Only this run's own leftovers are removed (a non-`ready` snapshot with the target name, and a builder sandbox the import leaves behind).
  - On a limit error, on `hibernate` accounts, hibernate idle managed orbs (oldest `updatedAt` first, `suspended`/`stopped`, no pending operation; the same rule as spawn eviction) and retry the import once. Never touch `running` orbs, unmanaged sandboxes, `suspend` accounts, or `aoi-orb-*` snapshots for this.
  - Still limited: log `Deferred image sync on <account>: <reason>` and treat the account as deferred, not failed; the command exits 0 when every account is either synced or deferred, non-zero on any other error. The job runs hourly so a deferred account syncs in the next idle window; a no-op run is one digest lookup and one `snapshot ls` per account. Staleness is watched through `aoi_base_snapshot_age_seconds`.
- `prune`: delete `aoi-orb-*` snapshots of orbs whose box is `running` on the same account and whose `createdAt` is before the box's `runStartedAt` (a restore source left by a restore that finished without cleanup; a snapshot taken during the current run may be a hibernate in progress and is kept, as is one without both timestamps), `aoi-snap-*` snapshots whose `ORB_SNAPSHOT_ID` no longer appears in `amp projects snapshots list` for projects in the comma-separated `AOI_PROJECTS`, and `managed-by=amp-orb-instabox` sandboxes in `error` state.
- `doctor`: check the API key scopes when signed-in `keys ls` exposes the key inventory, plan sizes against `types.json`, base snapshot presence, and that a test box from the base snapshot has `user`, passwordless sudo, Git ≥ 2.34, `/usr/local/bin/amp`, Node, tmux. Use `doctor --check-only` to skip the temporary test sandbox.

## Failure handling

- Exit non-zero with a one-line reason on stderr; Amp records it and retries.
- Every instabox call has an explicit timeout derived from the remaining operation budget (spawn 5 min, snapshot pause 10 min, minus 20 s margin).
- `create` uses `--idempotency-key <ORB_ID>-<source snapshot>` so a retried spawn after a timeout reuses the first create instead of making a second box. Error recovery adds the failed sandbox ID hash to distinguish the replacement request. A name conflict re-runs the ownership-checked lookup.
- The key is stable across the orb's lifetime, so after its sandbox is deleted (Amp delete, idle cleanup, a `delete`-mode pause, eviction) instabox replays the old create and reports the deleted machine as `not_found` (exit 4). When `create` exits 4 and the lookup by name finds no sandbox, create is retried once with a key suffixed by a per-call unique value.
- `exit 75` (`no_capacity`) from instabox is passed through as a clear "instabox has no capacity" error.

## Metrics

`amp orb provider` runs dispatch as a short process per job, so nothing of ours lives long enough to serve `/metrics`. A separate long-running command does:

```
amp orb provider ──▶ dispatch (per job) ──POST /events (127.0.0.1, best effort)──▶ amp-orb-instabox metrics serve ──GET /metrics──▶ Prometheus / VictoriaMetrics
                                                                                         │ every AOI_METRICS_INTERVAL
                                                                                         └──▶ instabox ls / snapshot ls / usage (per account)
```

`metrics serve` stays stateless like the rest of the program: inventory is re-read from Instabox, and job counters live in memory, resetting on restart (normal for Prometheus counters).

### Listeners

- `AOI_METRICS_ADDR` (default `0.0.0.0:9464`): `GET /metrics` (Prometheus text format 0.0.4) and `GET /healthz`. Nothing else, and no writes.
- `AOI_METRICS_EVENTS_ADDR` (default `127.0.0.1:9465`): `POST /events` only. Binding it to loopback keeps other pods from forging job counters. A body that is not a valid event gets a `400` response and is not counted.
- A scrape never calls Instabox. It returns the cached result of the last collection.

### Inventory collection

Every `AOI_METRICS_INTERVAL` (default `60s`), for each account in parallel, with a 30 s deadline per account:

- `instabox ls --json`: sandboxes. Those with `managed-by=amp-orb-instabox` are orbs. All others count as unmanaged (they still use plan slots).
- `instabox snapshot ls --json`: snapshots. `aoi-img-*` = `base`, `aoi-snap-*` = `project`, `aoi-orb-*` = `orb`, anything else = `other`.
- `instabox usage --json`: `org.tier`. Fetched only on the first collection and then every 30 minutes.

If an account fails, it gets `aoi_account_up=0`, its inventory series are dropped (not kept stale), and the error is logged with the account name only. The `account` label is always `Account.name`, never the key or the proxy URL.

### Job events

When `AOI_METRICS_URL` is set (for example `http://127.0.0.1:9465`), dispatch sends one `POST $AOI_METRICS_URL/events` as it finishes, on success or failure:

```json
{ "operation": "spawn|pause|delete", "outcome": "success|failure|limited", "durationSeconds": 12.3,
  "account": "free-1", "path": "running|resumed|started|created_project|created_base|suspended|snapshot_saved|already_paused|stopped|deleted|missing|none" }
```

- `outcome=limited` when the final error is a `CommandError` with `limited` (plan or capacity limit).
- `account` is the account that held or got the box, or `""` when none did.
- `path` says what dispatch did: spawn returns `running`, `resumed`, `started`, `created_project` or `created_base`. Pause returns `snapshot_saved` (a snapshot was saved, whatever the final state), `suspended`, `already_paused`, `stopped` (archived stop) or `hibernated`. Spawn adds `restored` (created from the orb's own `aoi-orb-*` snapshot). A spawn that evicted another orb still reports its own path; the eviction is logged. Delete returns `deleted` or `missing`. Any operation that failed before choosing a path returns `none`.
- Best effort: a 1 s timeout and all errors ignored. The event never carries tokens, keys or `ORB_ID`, and it never changes the exit code or the stdout/stderr Amp sees. When the URL is unset, dispatch does nothing.

### Metric contract

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `aoi_build_info` | gauge | `version` | Always 1 |
| `aoi_accounts_configured` | gauge | — | Number of accounts in `accounts.json` / `AOI_ACCOUNTS` |
| `aoi_account_up` | gauge | `account` | 1 if the last collection for the account succeeded |
| `aoi_account_info` | gauge | `account`, `tier`, `proxy` (`true`/`false`) | Always 1. `tier` is `unknown` until usage was read |
| `aoi_account_last_success_timestamp_seconds` | gauge | `account` | Unix time of the last successful collection |
| `aoi_collect_duration_seconds` | gauge | `account` | Duration of the last collection |
| `aoi_sandboxes` | gauge | `account`, `state` | Managed orbs by Instabox state. `running`, `suspended`, `stopped` and `error` are always emitted (0 when empty); any other state is emitted as seen |
| `aoi_sandboxes_unmanaged` | gauge | `account` | Sandboxes without `managed-by=amp-orb-instabox` |
| `aoi_snapshots` | gauge | `account`, `kind` (`base`/`project`/`orb`/`other`), `status` | Snapshot count |
| `aoi_base_snapshot_age_seconds` | gauge | `account` | Age of the newest ready base snapshot for `ORB_IMAGE` (default image). Absent when there is none |
| `aoi_jobs_total` | counter | `operation`, `outcome`, `account`, `path` | Dispatch jobs reported by events |
| `aoi_job_duration_seconds` | histogram | `operation`, `outcome` | Buckets 1, 5, 10, 30, 60, 120, 180, 300, 450, 600 |
| `aoi_events_rejected_total` | counter | — | Invalid `/events` bodies |

The server uses Node's built-in `http` module. No metrics library is needed.

### Deployment

Kubernetes runs `metrics serve` as a second container in the provider pod, from the same image (`command: ["/app/dispatch.mjs", "metrics", "serve"]`), with the same Secret. The provider container gets `AOI_METRICS_URL=http://127.0.0.1:9465`. The pod carries `prometheus.io/scrape: "true"`, `prometheus.io/port: "9464"`, `prometheus.io/job: amp-orb-instabox`. Docker Compose adds the same sidecar as a second service that shares the provider's network namespace.

## Deployment

- `Dockerfile`: Node + `amp` CLI + `instabox` CLI, entrypoint `amp orb provider /app/dispatch.mjs`.
- Examples for systemd and a Kubernetes Deployment (1 replica; Amp allows one provider per token unless `--allow-multiple`).
- Env: `AMP_ORB_PROVIDER_TOKEN`, `INSTABOX_API_KEY`, optional `AOI_TYPES`, `AMP_API_KEY`, `ARCHIVED_ACTION`, `AOI_AUTO_SUSPEND` (default `0`), `AOI_SECRETS` (default `none`), `AOI_ALLOW_DOMAINS`.

## Open questions (Phase 0 spike, before writing the dispatch)

1. **User and home.** instabox boxes run as their login user with `HOME=/data/home`. After `snapshot import` of the Amp image, does `--user user` give the image's `user` with passwordless sudo, and is `/home/user` the real home or must it be bound to `/data/home`? The answer decides step 3 of spawn and whether project snapshots must include `/data` (they do by default).
2. **Bootstrap after resume.** With memory restored, the previous `amp orb bootstrap` is still running with an expired token. Confirm a second bootstrap takes over cleanly; if not, spawn kills the old one first (`pkill -u user -f 'amp orb bootstrap'`).
3. **Pause budget.** Measure live `snapshot save` time for a box with a typical repo and `node_modules`; it must stay under 8 minutes.
4. **Image import.** Confirm `snapshot import` keeps `/usr/local/bin/amp`, `/opt/amp-wayland`, and the glibc loader, and that the Desktop and Terminal features work from the imported snapshot.
5. **Idle detection.** The free plan requires `AOI_AUTO_SUSPEND=30m`. A free orb can suspend itself while idle. A subsequent spawn resumes it.
6. **CLI responses and errors.** Read-only Instabox 0.8.496 responses confirmed machine `state`, snapshot `status` / `createdAt` / `defaultSpec` / optional `sizeLocked`, workspace `{orgs}` / `allowedSpecs`, and usage `org.tier`. Snapshot creation is assumed to appear as `pending` or `creating` before `ready`; name-conflict recognition uses the error code/message returned by the CLI. Confirm these write-path responses, snapshot save support on paused boxes, and whether the import reports the pinned manifest digest.
7. **Amp inventory.** The Amp CLI confirms `projects snapshots list --json <project>`. Confirm the assumed array of objects with a `snapshotId` property against a populated project before scheduling prune. An unexpected shape aborts before deletion.
8. **Key scopes.** `keys ls --json` exposes the scope set and an eight-character prefix with a signed-in operator account. Doctor assumes the key prefix is the first eight characters after `ibk_`; confirm matching with a scoped key. A key-only deployment may need dashboard verification.

## Phases

0. Spike the open questions by hand with the CLI; write results back here.
1. `dispatch` for spawn, pause, delete with memory and disk; `image sync`; `types.json`.
2. Project snapshots on pause/spawn; `prune`.
3. `doctor`, Dockerfile, service examples, README, CI (typecheck, unit tests with a fake `instabox` on `PATH`).
4. Optional: archived-thread stop, `setup-url` button pointing at the box's instabox page.
