# amp-orb-instabox

Run [Amp self-hosted orbs](https://ampcode.com/docs/orbs/self-hosted) on Instabox Linux/amd64 sandboxes. Instabox suspension keeps memory and disk. Project snapshots copy the filesystem for new orbs.

## Setup

Build on Node 22.12 or newer on the Node 22 line, or on Node 24 or 26+. The bundled executable runs on Node 20+.

```sh
npm ci
npm run typecheck
npm test
npm run build
```

Install the Amp and Instabox CLIs and put them on `PATH`. Install [crane](https://github.com/google/go-containerregistry/tree/main/cmd/crane) for image sync. The Docker image includes all three.

Set `AMP_ORB_PROVIDER_TOKEN` to the token from Amp’s Orbs settings and `INSTABOX_API_KEY` to a workspace key with these scopes.

- `machines:read`, `machines:write`, `machines:delete`
- `images:read`, `images:write`, `images:delete`

Import the base image, run the preflight checks, then start the provider.

```sh
./dist/amp-orb-instabox.mjs image sync
./dist/amp-orb-instabox.mjs doctor --check-only
amp orb provider "$PWD/dist/amp-orb-instabox.mjs"
```

The provider invokes the executable without arguments. Amp supplies `ORB_OPERATION`, `ORB_ID` and the job-specific environment. Keep one provider process per token.

## Configuration

| Variable | Purpose |
| --- | --- |
| `AOI_TYPES` | Path to a JSON size map. The built-in map is [types.json](types.json). Keep only sizes allowed by your plan, including a `default` entry. |
| `AOI_AUTO_SUSPEND` | Instabox idle timeout. Defaults to `0` so Amp controls pauses. The Free plan requires `30m` and may suspend idle orbs between Amp-issued jobs. |
| `AOI_BASE_TEMPLATE` | Template `image sync` rebuilds Amp's image on. Defaults to `minimal` (Pro plan and up): no desktop, VNC or Docker daemon from the builder, 8 GiB root. `none`, the free plan, or an image whose distribution differs from the template's falls back to `instabox snapshot import`. |
| `AOI_SECRETS` | instabox org Secrets to select on each orb (`all`, `none`, or `NAME,NAME`). Defaults to `none`. |
| `AOI_ALLOW_DOMAINS` | Comma-separated outbound allow list for orbs (instabox network policy). Unset: no restriction. Must include Amp's domains and your Git host; `doctor` checks Amp's. |
| `AOI_PROJECTS` | Comma-separated list of every Amp project whose snapshots may exist in this Instabox workspace. Used by `prune`. |
| `AMP_API_KEY` | Amp credentials for the project snapshot inventory when running `prune` in an unattended environment. |

The Free plan allows only 4 vCPUs and 8192 MiB. Use a custom size map for Free with `default` and any configured Amp type names all mapped to that size. Image import and the full doctor check each need room for a temporary sandbox.

## Maintenance

- Run `image sync` at startup and schedule it daily. Use `image sync --image REF` for each custom `ORB_IMAGE`. Run one sync per image reference at a time. The import is pinned to the Linux/amd64 OCI digest. A refreshed copy becomes eligible for spawn only when it is ready.
- `prune` removes failed sandboxes owned by this provider and project snapshots absent from the configured projects. Set `AOI_PROJECTS` only when it covers the full workspace inventory. Without it, prune only removes failed sandboxes.
- `doctor` checks configuration, base snapshot presence and the guest toolchain on a temporary sandbox. Use `doctor --check-only` for the read-only checks. If the CLI cannot list key scopes, compare the configured key with the required scopes in the Instabox dashboard.

## Deployment

Build the image with `docker build -t amp-orb-instabox .`. Its entrypoint starts the provider. For a standalone container, run an initial sync with `docker run --rm --env-file provider.env --entrypoint /app/dispatch.mjs amp-orb-instabox image sync`.

- [systemd unit](examples/amp-orb-instabox.service). Install the executable and CLI tools at the paths in the unit, create the `amp-orb` service user, and keep `/etc/amp-orb-instabox/provider.env` readable only by administrators.
- [Kubernetes Deployment](examples/kubernetes.yaml). Replace the image references and provide a Secret named `amp-orb-instabox` with the two required credentials. The init container syncs the default image and the single provider starts after it succeeds.

See the [design](docs/DESIGN.md) for lifecycle behavior and open live validation items.
