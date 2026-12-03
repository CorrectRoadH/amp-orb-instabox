# amp-orb-instabox design

A dispatch program for [Amp self-hosted orbs](https://ampcode.com/docs/orbs/self-hosted) that runs each orb as an [instabox](https://instabox.sh) sandbox, with all three orb capabilities:

| Capability | How instabox provides it |
| --- | --- |
| Memory (processes survive pause) | `pause` → `instabox suspend`; `spawn` on a suspended box → `instabox resume` |
| Disk (files survive pause) | A suspended box keeps root disk and `/data`; a stopped box keeps its disks too |
| Project snapshots | `pause` with `ORB_SNAPSHOT_ID` → live `instabox snapshot save`; `spawn` with a known `ORB_SNAPSHOT_ID` → `instabox create --snapshot` |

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
| `ORB_IMAGE` | Base snapshots `aoi-img-<first 12 hex of sha256(image ref)>-<digest12>` (image mode) or `…-<digest12>-t-<template>` (template mode), built by `image sync`; spawn takes the newest ready one of either kind |
| `ORB_SNAPSHOT_ID` | Snapshots `aoi-snap-<sanitized id>-<unix seconds>`; the newest `ready` one wins |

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

1. Look up the sandbox. Missing: exit 0.
2. If `ORB_SNAPSHOT_ID` is set: `instabox snapshot save <orb> --name aoi-snap-<id>-<ts>` (live, no stop), poll `snapshot ls --json` for `ready` with a deadline of 8 minutes, then delete older snapshots with the same prefix. instabox refuses to save a paused box (`409`), so a box that is already `suspended` (a retried pause, or an instabox idle pause) is resumed first, saved, then suspended again. A `stopped` box is saved as it is.
3. If the box is `running`: `instabox suspend`. If already `suspended` or `stopped`: nothing.

Optional, with `AMP_API_KEY` and `ARCHIVED_ACTION=stop`: call `GET /api/v2/threads/T-<id>/metadata`; for an archived thread, `instabox stop` instead of suspend (a box that is already `suspended` cannot be stopped directly: use `instabox stop --discard-memory`). That drops the saved memory of a thread nobody is expected to reopen soon; disk is kept, so a later spawn still works (and runs `.agents/resume`).

### delete

1. Look up the sandbox. Missing: exit 0.
2. `instabox rm --yes <orb>` in any state.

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

An orb that has no project snapshot starts from a base snapshot. There are two ways to build one; `image sync` picks per image:

| Mode | Used for | How | Trade-off |
| --- | --- | --- | --- |
| `template` (default for Amp's default image) | `ORB_IMAGE` is Amp's default `amp-orb` image and the plan allows `AOI_BASE_TEMPLATE` (default `minimal`, Pro plan and up) | Create a builder box from the template with `--user user`, run `base/setup.sh` in it, `snapshot save --root-only`, delete the builder | Smaller root disk (8 GiB vs 16) and no desktop, VNC or Docker daemon running in every orb, so more of the box's memory is left for the agent |
| `image` | A custom `ORB_IMAGE`, or a plan that cannot create from the template (the free plan) | `instabox snapshot import` of the pinned image, as before | Exactly Amp's image, but laid over the `agent-browser` builder's root |

`base/setup.sh` (checked into the repo, run as root by the builder):

Amp's image (checked 2026-12-03, digest `04de30ec…`) is Debian 13 trixie, 3.9 GB, 806 dpkg packages, with `/usr/local` (amp, node, bun, pnpm, gh, git, agent-browser, …), `/opt/amp-wayland`, `/opt/git`, `/nix`, a populated `/home/user`, `amp-*.slice` / `amp-headless*` systemd units and `sudoers.d` entries. `minimal` is also Debian 13, so the image can be replayed on it:

1. `crane export` the pinned image to `/data` (the root disk is only 8 GiB). If the image's `os-release` differs from the template's, exit 3 and let `image sync` fall back to import.
2. Add the image's third-party apt sources and keyrings (Docker's), then `apt-get install --no-install-recommends` every package installed in the image's `var/lib/dpkg/status` that apt knows, one by one if the bulk install fails; log the rest.
3. Extract `usr/local`, `opt` and `nix` over the template; extract `etc` with `--skip-old-files`, so the image adds its units, sudoers and profile files while the template keeps its passwd, hosts, ssh and instabox config.
4. Extract the image's `home/user` into `/data/home` (skip existing files), remap uid/gid 1000 to `user`'s if they differ, and bind `/data/home` onto `/home/user` with a `home-user.mount` unit.

Template-mode snapshots are named `aoi-img-<hash>-<digest12>-t-<template>` and follow the same keep-newest rule as image-mode ones. The builder is named `aoi-build-<digest12>`, so a builder left by a crashed sync is found and deleted by the next one. Setup runs as an `exec --background` job (it can take longer than `exec`'s 10-minute cap) and `image sync` waits for it with `jobs wait`; the builder is stopped before `snapshot save` and deleted afterwards, also on failure. The snapshot is a full one (not `--root-only`) because the image's home (`.nix-profile`, `.config`, `.amp`, …) lives in `/data/home`. The builder runs at the `default` type's size so orbs of that size get instabox's fast start from a booted copy; other sizes boot from disk, a few seconds slower.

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
- `prune`: delete `aoi-snap-*` snapshots whose `ORB_SNAPSHOT_ID` no longer appears in `amp projects snapshots list` for projects in the comma-separated `AOI_PROJECTS`, and `managed-by=amp-orb-instabox` sandboxes in `error` state.
- `doctor`: check the API key scopes when signed-in `keys ls` exposes the key inventory, plan sizes against `types.json`, base snapshot presence, and that a test box from the base snapshot has `user`, passwordless sudo, Git ≥ 2.34, `/usr/local/bin/amp`, Node, tmux. Use `doctor --check-only` to skip the temporary test sandbox.

## Failure handling

- Exit non-zero with a one-line reason on stderr; Amp records it and retries.
- Every instabox call has an explicit timeout derived from the remaining operation budget (spawn 5 min, snapshot pause 10 min, minus 20 s margin).
- `create` uses `--idempotency-key <ORB_ID>-<source snapshot>` so a retried spawn after a timeout reuses the first create instead of making a second box. Error recovery adds the failed sandbox ID hash to distinguish the replacement request. A name conflict re-runs the ownership-checked lookup.
- `exit 75` (`no_capacity`) from instabox is passed through as a clear "instabox has no capacity" error.

## Deployment

- `Dockerfile`: Node + `amp` CLI + `instabox` CLI, entrypoint `amp orb provider /app/dispatch.mjs`.
- Examples for systemd and a Kubernetes Deployment (1 replica; Amp allows one provider per token unless `--allow-multiple`).
- Env: `AMP_ORB_PROVIDER_TOKEN`, `INSTABOX_API_KEY`, optional `AOI_TYPES`, `AMP_API_KEY`, `ARCHIVED_ACTION`, `AOI_AUTO_SUSPEND` (default `0`), `AOI_BASE_TEMPLATE` (default `minimal`; `none` forces image mode), `AOI_SECRETS` (default `none`), `AOI_ALLOW_DOMAINS`.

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
