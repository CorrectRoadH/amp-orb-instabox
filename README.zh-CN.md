# amp-orb-instabox

[English](README.md) | [简体中文](README.zh-CN.md)

在 [Instabox](https://instabox.sh) Linux/amd64 沙箱上运行 [Amp 自托管 Orbs](https://ampcode.com/docs/orbs/self-hosted)。

- **暂停与恢复**：挂起（suspend）保留内存和磁盘。休眠（hibernate）将磁盘保存为 Instabox 快照并释放沙箱名额。
- **项目快照（Project Snapshots）**：支持将 Amp 项目快照保存为 Instabox 快照，新建 Orb 时直接基于快照启动。
- **原生多账户**：统一使用 `accounts.json` 数组，1 个账号（付费）或多个账号（免费/付费/混用，可选独立代理）完全同一套写法。
- **无本地状态**：所有状态保存在你的 Instabox 工作区中，无需额外数据库。

### 工作原理一览

你的电脑（或 Docker 容器）只运行一个轻量级的 **provider 守护进程**（`amp orb provider`），负责接收 Amp 下发的 `spawn` / `pause` / `delete` 指令并调用 Instabox CLI。真正的编码沙箱运行在 **Instabox 云端**，不占用你本机的容器资源。

Instabox 中会自动维护三类快照：
- **基础镜像快照（`aoi-img-*`）**：由 `image sync` 从 Amp 容器镜像同步生成，作为新建 Orb 的启动底包。
- **项目快照（`aoi-snap-*`）**：在 Amp 触发 `pause` 并要求保存快照时自动生成，同一项目下次新建 Orb 时直接复用。
- **Orb 休眠快照（`aoi-orb-*`）**：按 Orb 保存，并在原账号恢复。

---

## 1. 准备工作与配置（唯一写法）

只需要准备 **两个配置文件**（均已在 `.gitignore` 中，不会被提交到 Git）：

1. **`.env`**：存放 Amp 的 `AMP_ORB_PROVIDER_TOKEN` 及可选全局配置。
2. **`accounts.json`**：存放 Instabox 账号数组（1 个 Key 就写 1 项，多个 Key 就写多项，可选独立代理与 `autoSuspend`）。

### 1.1 获取 `AMP_ORB_PROVIDER_TOKEN`（从 Amp）

1. 打开 Amp，进入 **Settings → Orbs**。
2. 添加 / 创建一个 **自托管 Orb Provider（Self-hosted orb provider）**。
3. 复制生成的 Provider Token（通常以 `aop_live_...` 开头）。

> **重要提示：** 同一个 `AMP_ORB_PROVIDER_TOKEN` 同时只能运行 **一个** provider 进程。

### 1.2 获取 Instabox API Key（从 Instabox）

创建一个包含以下 **全部 6 个权限（scopes）** 的 Instabox 工作区 API Key：

- `machines:read`、`machines:write`、`machines:delete`
- `images:read`、`images:write`、`images:delete`

可以在 Instabox 控制台（Dashboard → API Keys）中创建，也可以用 `instabox` CLI 一键生成：

```sh
instabox keys create --name amp-orb \
  --scope machines:read,machines:write,machines:delete,images:read,images:write,images:delete
```

> **注意：** `instabox keys create` 默认 **不包含** `images:write` 和 `images:delete`，请务必显式加上上述全部 6 个 scope，否则 `image sync` 和保存快照会失败。

### 1.3 创建 `.env` 和 `accounts.json`

```sh
cp .env.example .env
cp accounts.example.json accounts.json
```

填写 `.env`：

```dotenv
AMP_ORB_PROVIDER_TOKEN=aop_live_...
```

填写 `accounts.json`（单账号写 1 项即可；`name`、`proxy`、`autoSuspend`、`pause` 均为可选）：

```json
[
  {
    "name": "paid-1",
    "apiKey": "ibk_..."
  }
]
```

多账号 / 独立代理 / 混用免费与付费账号，直接在同一个数组里追加即可：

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

不同部署方式的文件放置位置：

| 运行方式 | `.env`（`AMP_ORB_PROVIDER_TOKEN`） | `accounts.json`（Instabox Key） |
| --- | --- | --- |
| **Docker Compose（推荐）** | 仓库根目录 `.env` | 仓库根目录 `accounts.json`（`compose.yaml` 自动挂载） |
| **本地 Node.js 运行** | 仓库根目录 `.env`（`set -a; source .env; set +a`） | 当前目录 `./accounts.json`（自动读取，或用 `AOI_ACCOUNTS` 指定路径） |
| **单独运行 Docker** | `--env-file provider.env` | `-v "$PWD/accounts.json:/app/accounts.json:ro" -e AOI_ACCOUNTS=/app/accounts.json` |
| **systemd 服务** | `/etc/amp-orb-instabox/provider.env`（`chmod 600`） | `/etc/amp-orb-instabox/accounts.json`（`chmod 600`） |
| **Kubernetes** | Secret `amp-orb-instabox`（`AMP_ORB_PROVIDER_TOKEN`） | 同一个 Secret 中写入 `AOI_ACCOUNTS`（内联 JSON 数组） |

---

## 2. 快速开始

### 方式一：Docker Compose（推荐，最省事）

本机只需要 Docker，无需安装 Node.js、`amp`、`instabox` 或 `crane`（镜像内已全部打包好）。

```sh
git clone https://github.com/CorrectRoadH/amp-orb-instabox.git
cd amp-orb-instabox

# 1. 创建 .env 和 accounts.json 并填入 Key
cp .env.example .env
cp accounts.example.json accounts.json
$EDITOR .env accounts.json

# 2. 构建镜像、自动同步基础镜像并启动 provider
docker compose up -d

# 3. 查看日志（首次同步基础镜像大约需要几分钟）
docker compose logs -f
```

`compose.yaml` 内置了两个串联服务：`image-sync`（一次性初始化，确保基础快照就绪）和 `provider`（在 `image-sync` 成功后以 `restart: unless-stopped` 常驻运行 `amp orb provider`），两个服务都会自动只读挂载根目录的 `./accounts.json`。

随时可以运行只读自检验证配置是否正确：

```sh
docker compose run --rm --entrypoint /app/dispatch.mjs provider doctor --check-only
```

### 方式二：本地 Node.js 运行

**前置依赖：**

- **Node.js**：构建需要 Node 22.12+（22 系列）或 Node 24+；打包后的可执行文件支持 Node 20+ 运行。
- **在 `PATH` 中安装以下 CLI**：
  - [`amp`](https://ampcode.com)（`npm i -g @ampcode/cli`）
  - [`instabox`](https://instabox.sh)（`npm i -g instabox`）
  - [`crane`](https://github.com/google/go-containerregistry/tree/main/cmd/crane)（`image sync` 用于解析镜像 digest）

```sh
git clone https://github.com/CorrectRoadH/amp-orb-instabox.git
cd amp-orb-instabox

# 1. 安装依赖并构建 dist/amp-orb-instabox.mjs
npm ci
npm run build

# 2. 创建 .env 和 accounts.json，填入 Key 并加载 .env
cp .env.example .env
cp accounts.example.json accounts.json
$EDITOR .env accounts.json
set -a && source .env && set +a

# 3. 首次同步基础镜像（启动前必须先执行一次）
./dist/amp-orb-instabox.mjs image sync

# 4. 运行只读自检
./dist/amp-orb-instabox.mjs doctor --check-only

# 5. 启动 provider
amp orb provider "$PWD/dist/amp-orb-instabox.mjs"
```

> `amp orb provider` 会无参数调用该可执行文件，并自动注入 `ORB_OPERATION`、`ORB_ID` 等任务环境变量。

---

## 3. 多账号调度与 Free 免费套餐说明

### 多账号如何调度

- **付费账号（`accounts.json` 只写 1 项）**：单个付费 Key 即可同时开多个 Orb，无需配置代理。
- **多账号（付费、免费或混用）**：新建 Orb 时，会优先选择已有对应项目快照（`ORB_SNAPSHOT_ID`）的账号，其次选择当前沙箱数最少的账号；当某个账号触发正常平台限制（例如 Free 套餐单实例上限、配额满、`no_capacity`）时，顺延尝试下一个账号；所有候选账号都受限时，会尝试休眠启用了休眠模式的账号上最早进入空闲状态的合格 Orb，然后在该账号重试一次。
- **已有 Orb（恢复 / `pause` / `delete`）**：自动路由回创建该沙箱的那个账号（并使用该账号对应的代理）。
- **运维命令**：`image sync`、`doctor`、`prune` 都会自动遍历 `accounts.json` 中的所有账号。

> **说明：** 项目快照保存在创建它的那个 Instabox 工作区中；如果该账号满额顺延到其他账号，会退回从基础镜像快照冷启动。

### 账号暂停模式

在 `accounts.json` 中将 `pause` 设为 `auto`、`suspend` 或 `hibernate`。默认的 `auto` 在 Free 账号上休眠，在其他套餐上挂起。Amp 要求保存项目快照时，所有账号都先保存快照，再挂起沙箱。

休眠保存根磁盘和 `/data`，运行中的进程会结束。实测在原账号恢复约需 10 分钟，因此首次 `spawn` 可能超时，而 Instabox 仍会继续复制。程序给镜像同步预留一个快照名额。名额不足时，可能删除其他休眠 Orb 最旧的就绪快照，该 Orb 下次将从项目或基础快照启动。若休眠未能取得就绪快照，程序会保留沙箱并回退到挂起。

### Instabox Free 免费套餐说明

如果账号（或部分账号）是 **Free（免费）套餐**，有两个套餐限制需要注意：

1. 空闲自动挂起时间必须设为 `30m`（在 `accounts.json` 中为对应账号设 `"autoSuspend": "30m"`，或在 `.env` 中全局设 `AOI_AUTO_SUSPEND=30m`）。
2. 仅支持 **4 vCPUs / 8192 MiB** 一种规格。

纯 Free 账号配置可直接取消注释 `.env` 中的以下两行（项目已内置 [`types.free.json`](types.free.json)）：

```dotenv
AOI_AUTO_SUSPEND=30m
# Docker / Docker Compose 使用：
AOI_TYPES=/app/types.free.json
# 本地 Node.js 运行使用：
# AOI_TYPES=./types.free.json
```

> 提示：`image sync` 和完整版 `doctor` 在执行时各自需要临时创建一个沙箱，请确保账号下有足够的沙箱配额。

---

## 4. 环境变量说明

| 变量名 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `AMP_ORB_PROVIDER_TOKEN` | 是 | — | Amp 控制台 **Settings → Orbs** 生成的 Provider Token。每个 Token 只运行一个进程。 |
| `AOI_ACCOUNTS` | 否 | `./accounts.json` | Instabox 账号 JSON 文件路径（见 [`accounts.example.json`](accounts.example.json)）或内联 JSON 数组，每项支持 `{ name?, apiKey, proxy?, autoSuspend?, pause? }`。 |
| `AOI_TYPES` | 否 | 内置 [`types.json`](types.json) | `ORB_TYPE` → `{ vcpus, memMiB }` 规格映射 JSON 文件路径。必须包含 `default` 项，且所有规格须在套餐允许范围内。Free 套餐请用 [`types.free.json`](types.free.json)。 |
| `AOI_AUTO_SUSPEND` | 否 | `0` | 默认空闲自动挂起时长（`0` 表示由 Amp 控制暂停），可在 `accounts.json` 中按账号覆盖。**Free 套餐必须设为 `30m`。** |
| `AOI_SECRETS` | 否 | `none` | 注入到运行中 Orb 沙箱**内部**的 Instabox 组织 Secrets（`none`、`all` 或 `NAME1,NAME2`）。默认 `none` 以避免把个人密钥带入沙箱（Git 凭证由 Amp 自行注入）。 |
| `AOI_ALLOW_DOMAINS` | 否 | 未设置（不限制） | Orb 出站域名白名单（逗号分隔）。启用时必须包含 Amp 域名（`ampcode.com`、`static.ampcode.com`、`tunnel.ampcode.com`、`storage.googleapis.com`）以及你的 Git 托管域名；`doctor` 会校验 Amp 域名。 |
| `AOI_PROJECTS` | 否 | 未设置 | 该 Instabox 工作区中可能存在快照的 **所有** Amp 项目 ID（逗号分隔），仅用于 `prune`。 |
| `AMP_API_KEY` | 否 | 未设置 | 可选的 Amp API Key（注意不同于 `AMP_ORB_PROVIDER_TOKEN`）。仅在无人值守环境（如 cron/CI）配合 `AOI_PROJECTS` 运行 `prune` 时需要。 |

---

## 5. 日常维护命令

### 同步基础镜像快照（`image sync`）

`image sync` 负责把 Amp 的基础容器镜像同步为 Instabox 工作区里的**基础快照**（命名格式 `aoi-img-<镜像hash>-<digest前12位>`），供之后每次新建 Orb 沙箱作为底包启动：

- **幂等不重复导入**：先用 `crane` 解析最新的 `linux/amd64` OCI digest；如果账号里已有对应 digest 且状态为 `ready` 的快照，会直接跳过，几秒内结束（因此每次重启执行也很安全）。
- **无中断更新**：当 Amp 发布新版 Orb 镜像时，会先构建/导入新版本基础快照，等新快照 `ready` 之后才会删除旧的基础快照。
- **多账号同步**：自动为 `accounts.json` 中的每一个 Instabox 账号各同步一份。
- **不影响项目快照**：只管理基础镜像快照（`aoi-img-*`），不会动你的项目快照（`aoi-snap-*`）。

如果导入遇到 Instabox 配额限制，`image sync` 会尝试在 hibernate 模式账号休眠最久未更新且符合条件的空闲 Orb，然后重试一次。若配额仍不足，则延后该账号的同步，已就绪的基础快照仍可使用。其他导入错误会使这条命令失败。

建议在启动时执行一次，并配置每小时的定时任务，让延后的账号能在下一次空闲时段同步。

```sh
# 本地运行
./dist/amp-orb-instabox.mjs image sync
./dist/amp-orb-instabox.mjs image sync --image <自定义_ORB_IMAGE>

# Docker Compose
docker compose run --rm image-sync
docker compose run --rm --entrypoint /app/dispatch.mjs provider image sync --image <自定义_ORB_IMAGE>
```

> 同一个镜像引用请不要并发执行多次 `image sync`。

### 健康检查（`doctor`）

- `doctor --check-only`：只读检查，遍历所有账号校验套餐限制、`AOI_TYPES`、`AOI_ALLOW_DOMAINS`、基础快照是否就绪以及 API Key 权限。
- `doctor`：除上述检查外，还会临时拉起一个沙箱验证 `user` 用户、免密 `sudo`、`git >= 2.34`、`amp`、`node`、`tmux`，验证完成后自动删除。

```sh
# 本地运行
./dist/amp-orb-instabox.mjs doctor --check-only
./dist/amp-orb-instabox.mjs doctor

# Docker Compose
docker compose run --rm --entrypoint /app/dispatch.mjs provider doctor --check-only
```

### 清理残留资源（`prune`）

- **始终清理**：归属本 provider（`managed-by=amp-orb-instabox`）且处于失败状态（`error`）的沙箱。
- **配置了 `AOI_PROJECTS` 时**：额外清理已不再被这些 Amp 项目引用的项目快照（`aoi-snap-*`；无人值守环境还需配 `AMP_API_KEY`）。
- **绝不触碰**：运行中/挂起中的 Orb、非本 provider 创建的沙箱，以及基础镜像快照（`aoi-img-*`）。

> **警告：** 只有当 `AOI_PROJECTS` 包含共享当前 Instabox 工作区的 **全部** Amp 项目时才可设置，否则未列出的项目快照会被误删。未设置 `AOI_PROJECTS` 时，`prune` 仅清理失败沙箱。

```sh
# 本地运行
./dist/amp-orb-instabox.mjs prune

# Docker Compose
docker compose run --rm --entrypoint /app/dispatch.mjs provider prune
```

---

## 6. 生产环境部署

### 单独运行 Docker

```sh
docker build -t amp-orb-instabox .

# 首次同步基础镜像
docker run --rm --env-file provider.env \
  -v "$PWD/accounts.json:/app/accounts.json:ro" -e AOI_ACCOUNTS=/app/accounts.json \
  --entrypoint /app/dispatch.mjs amp-orb-instabox image sync

# 启动 provider
docker run -d --name amp-orb-instabox --restart unless-stopped \
  --env-file provider.env \
  -v "$PWD/accounts.json:/app/accounts.json:ro" -e AOI_ACCOUNTS=/app/accounts.json \
  amp-orb-instabox
```

### systemd

参考 [`examples/amp-orb-instabox.service`](examples/amp-orb-instabox.service)：

1. 将构建产物放到 `/opt/amp-orb-instabox/amp-orb-instabox.mjs`，并确保 `amp`、`instabox`、`crane` 在 `PATH` 中（如 `/usr/local/bin`）。
2. 创建 `amp-orb` 系统用户。
3. 将 `AMP_ORB_PROVIDER_TOKEN`（及可选 `AOI_*`）写入 `/etc/amp-orb-instabox/provider.env`（`chmod 600`），将 Instabox 账号数组写入 `/etc/amp-orb-instabox/accounts.json`（`chmod 600`，`amp-orb` 可读）。
4. 安装 unit 文件后执行 `systemctl enable --now amp-orb-instabox`。

### Kubernetes

参考 [`examples/kubernetes.yaml`](examples/kubernetes.yaml)：

1. 构建并推送 Docker 镜像，替换 YAML 中的 `image:` 地址。
2. 创建名为 `amp-orb-instabox` 的 Secret，填入 `AMP_ORB_PROVIDER_TOKEN` 和 `AOI_ACCOUNTS`（内联 JSON 数组，以及其他可选 `AOI_*` 配置）。
3. 应用 Deployment。其中的 `initContainer` 会在启动前同步默认镜像，随后启动单副本 `provider`（`strategy: Recreate` 确保同一 Token 不会并发运行多个实例）。

---

### 监控指标

Compose 和 Kubernetes 通过 `metrics serve` 启动 sidecar，与 provider 共用 Instabox 账号配置。Prometheus 从 `AOI_METRICS_ADDR`（默认 `0.0.0.0:9464`）采集 `GET /metrics`，同一端口也提供 `GET /healthz`。sidecar 每隔 `AOI_METRICS_INTERVAL`（默认 `60s`）刷新账号库存。

在 provider 上设置 `AOI_METRICS_URL=http://127.0.0.1:9465`，即可上报任务结果和耗时。`AOI_METRICS_EVENTS_ADDR` 默认监听 `127.0.0.1:9465`，接收 `POST /events`。指标名和标签见[指标契约](docs/DESIGN.md#metrics)。

## 7. 常见问题排查

- **报错 `accounts.json not found`**：在工作目录执行 `cp accounts.example.json accounts.json` 并填入 Key，或通过 `AOI_ACCOUNTS` 指定路径/内联 JSON。
- **启动 Orb 时报错 `No ready base snapshot`**：还没有同步基础镜像，先运行 `image sync`（自定义镜像请加 `--image REF`）。
- **报错 `ORB_TYPE ... is unavailable on the current plan` 或 `Set AOI_AUTO_SUSPEND=30m`**：当前是 Instabox Free 套餐，请按 [第 3 节](#3-多账号调度与-free-免费套餐说明) 配置。
- **`image sync` 或 `pause` 时报权限 / 403 错误**：Instabox API Key 缺少 `images:write` 或 `images:delete` 权限，请按 [第 1.2 节](#12-获取-instabox-api-key从-instabox) 的命令重新创建。
- **Orb 状态异常或重复响应**：检查是否对同一个 `AMP_ORB_PROVIDER_TOKEN` 启动了多个 provider 进程。

---

## 开发与架构设计

```sh
npm ci
npm run typecheck
npm test
npm run build
```

生命周期细节、命名规则和完整设计说明请参见 [docs/DESIGN.md](docs/DESIGN.md)。
