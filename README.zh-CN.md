# amp-orb-instabox

[English](README.md) | [简体中文](README.zh-CN.md)

在 [Instabox](https://instabox.sh) Linux/amd64 沙箱上运行 [Amp 自托管 Orbs](https://ampcode.com/docs/orbs/self-hosted)。

- **保留内存与磁盘的暂停/恢复**：通过 Instabox 挂起（suspend）保留进程内存与文件系统，恢复时秒级续跑。
- **项目快照（Project Snapshots）**：支持将 Amp 项目快照保存为 Instabox 快照，新建 Orb 时直接基于快照启动。
- **无本地状态**：所有状态保存在你的 Instabox 工作区中，无需额外数据库。

### 工作原理一览

你的电脑（或 Docker 容器）只运行一个轻量级的 **provider 守护进程**（`amp orb provider`），负责接收 Amp 下发的 `spawn` / `pause` / `delete` 指令并调用 Instabox CLI。真正的编码沙箱运行在 **Instabox 云端**，不占用你本机的容器资源。

Instabox 中会自动维护两类快照：
- **基础镜像快照（`aoi-img-*`）**：由 `image sync` 从 Amp 容器镜像同步生成，作为新建 Orb 的启动底包。
- **项目快照（`aoi-snap-*`）**：在 Amp 触发 `pause` 并要求保存快照时自动生成，同一项目下次新建 Orb 时直接复用。

---

## 1. 准备工作与 Key 获取

启动前只需要准备 **两个 Key**：

### 1.1 `AMP_ORB_PROVIDER_TOKEN`（从 Amp 获取）

1. 打开 Amp，进入 **Settings → Orbs**。
2. 添加 / 创建一个 **自托管 Orb Provider（Self-hosted orb provider）**。
3. 复制生成的 Provider Token（通常以 `aop_live_...` 开头）。

> **重要提示：** 同一个 `AMP_ORB_PROVIDER_TOKEN` 同时只能运行 **一个** provider 进程。

### 1.2 `INSTABOX_API_KEY`（从 Instabox 获取）

创建一个包含以下 **全部 6 个权限（scopes）** 的 Instabox 工作区 API Key：

- `machines:read`、`machines:write`、`machines:delete`
- `images:read`、`images:write`、`images:delete`

可以在 Instabox 控制台（Dashboard → API Keys）中创建，也可以直接用 `instabox` CLI 一键生成：

```sh
instabox keys create --name amp-orb \
  --scope machines:read,machines:write,machines:delete,images:read,images:write,images:delete
```

> **注意：** `instabox keys create` 默认 **不包含** `images:write` 和 `images:delete`，请务必显式加上上述全部 6 个 scope，否则 `image sync` 和保存快照会失败。

### 1.3 Key 填在哪里、怎么放？

复制 [`.env.example`](.env.example) 为 `.env`（已在 `.gitignore` 中，不会被提交到 Git），填入两个 Key：

```sh
cp .env.example .env
```

```dotenv
AMP_ORB_PROVIDER_TOKEN=aop_live_...
INSTABOX_API_KEY=ibk_...
```

不同运行方式对应的 Key 放置位置：

| 运行方式 | Key 放置位置 |
| --- | --- |
| **Docker Compose（推荐）** | 项目根目录的 `.env`（`compose.yaml` 会自动读取） |
| **本地 Node.js 运行** | 项目根目录的 `.env`（执行 `set -a; source .env; set +a` 加载），或在终端中直接 `export` |
| **单独运行 Docker** | 写入 `provider.env`，启动时传入 `--env-file provider.env` |
| **systemd 服务** | `/etc/amp-orb-instabox/provider.env`（`chmod 600`，仅管理员可读） |
| **Kubernetes** | 名为 `amp-orb-instabox` 的 Secret（见 [`examples/kubernetes.yaml`](examples/kubernetes.yaml)） |

---

## 2. 快速开始

### 方式一：Docker Compose（推荐，最省事）

本机只需要 Docker，无需安装 Node.js、`amp`、`instabox` 或 `crane`（镜像内已全部打包好）。

```sh
git clone https://github.com/CorrectRoadH/amp-orb-instabox.git
cd amp-orb-instabox

# 1. 创建 .env 并填入 AMP_ORB_PROVIDER_TOKEN 和 INSTABOX_API_KEY
cp .env.example .env
$EDITOR .env

# 2. 构建镜像、自动同步基础镜像并启动 provider
docker compose up -d

# 3. 查看日志（首次同步基础镜像大约需要几分钟）
docker compose logs -f
```

`compose.yaml` 内置了两个串联服务：`image-sync`（一次性初始化，确保基础快照就绪）和 `provider`（在 `image-sync` 成功后以 `restart: unless-stopped` 常驻运行 `amp orb provider`）。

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

# 2. 创建 .env、填入两个 Key 并加载到当前终端环境
cp .env.example .env
$EDITOR .env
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

## 3. 多 Key 自动切换、独立代理与 Free 套餐配置

### 单 Key（付费）与多 Key 池（付费/免费通用）

- **付费账号（单 Key）**：只需配置一个 `INSTABOX_API_KEY` 即可同时开多个 Orb 实例，无需配置代理或额外文件。
- **多 Key 自动 Fallback（付费、免费或混用均支持）**：可以配置多个 Instabox Key。新建 Orb 时，会优先选择已有该项目快照的账号、再优先选择当前沙箱数最少的账号；当某个账号触发正常平台限制（例如 Free 套餐单实例上限、配额满、`no_capacity`）时，自动顺延尝试下一个 Key；所有 Key 都受限时正常返回限制错误。
- **代理完全可选**：不需要代理时直接不填 `proxy` 即可；有需要时可为每个 Key 单独指定不同的 HTTP/HTTPS/SOCKS5 代理。

#### 方式 1：在 `.env` 中直接填多个 Key（无需独立代理）

```dotenv
INSTABOX_API_KEYS=ibk_key1,ibk_key2,ibk_key3
```

#### 方式 2：使用 `AOI_ACCOUNTS` 为每个 Key 单独配代理 / `autoSuspend`

复制 [`accounts.example.json`](accounts.example.json) 为 `accounts.json`（已在 `.gitignore` 中，不会被提交）：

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

然后在 `.env` 中指向该文件路径（本地运行）或直接内联写入 JSON 数组：

```dotenv
# 本地 Node.js 运行：
AOI_ACCOUNTS=./accounts.json

# Docker / Docker Compose（直接内联 JSON，无需改 compose.yaml 挂载文件）：
# AOI_ACCOUNTS=[{"name":"free-1","apiKey":"ibk_...","proxy":"http://user:pass@proxy1.example.com:8080","autoSuspend":"30m"}]
```

> **说明：** 如果希望在 Docker Compose 中挂载文件，在 `compose.yaml` 的两个服务下都加上 `- ./accounts.json:/app/accounts.json:ro` 并设置 `AOI_ACCOUNTS=/app/accounts.json`。`image sync`、`doctor`、`prune` 都会自动遍历所有已配置的账号。项目快照（`ORB_SNAPSHOT_ID`）属于保存它的那个 Instabox 工作区；若该账号满额顺延到其他账号，会退回从基础镜像冷启动。

### Instabox Free 免费套餐说明

如果账号（或部分账号）是 **Free（免费）套餐**，有两个套餐限制需要注意：

1. 空闲自动挂起时间必须设为 `30m`（全局设 `AOI_AUTO_SUSPEND=30m`，或在 `accounts.json` 中为对应账号设 `"autoSuspend": "30m"`）。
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
| `INSTABOX_API_KEY` | 三选一 | — | 单个 Instabox 工作区 API Key，需包含 `machines:{read,write,delete}` 和 `images:{read,write,delete}`。 |
| `INSTABOX_API_KEYS` | 三选一 | — | 逗号分隔的多个 Instabox API Key（自动 Fallback，不配独立代理）。优先于 `INSTABOX_API_KEY`。 |
| `AOI_ACCOUNTS` | 三选一 | — | 多账号 JSON 文件路径（见 [`accounts.example.json`](accounts.example.json)）或内联 JSON 数组，每项支持 `{ name?, apiKey, proxy?, autoSuspend? }`。优先于 `INSTABOX_API_KEYS` 和 `INSTABOX_API_KEY`。 |
| `AOI_TYPES` | 否 | 内置 [`types.json`](types.json) | `ORB_TYPE` → `{ vcpus, memMiB }` 规格映射 JSON 文件路径。必须包含 `default` 项，且所有规格须在套餐允许范围内。Free 套餐请用 [`types.free.json`](types.free.json)。 |
| `AOI_AUTO_SUSPEND` | 否 | `0` | Instabox 空闲自动挂起时长。默认 `0` 表示由 Amp 控制暂停。**Free 套餐必须设为 `30m`。** |
| `AOI_BASE_TEMPLATE` | 否 | `minimal` | `image sync` 重建 Amp 镜像时使用的 Instabox 模板（Pro 及以上套餐默认 `minimal`：8 GiB 精简根分区，无桌面/VNC/Docker）。设为 `none`、处于 Free 套餐、或镜像发行版不匹配时会自动回退到 `instabox snapshot import`。 |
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
- **多账号同步**：配置多个 Key 时，会自动为每一个 Instabox 账号各同步一份。
- **不影响项目快照**：只管理基础镜像快照（`aoi-img-*`），不会动你的项目快照（`aoi-snap-*`）。

建议在启动时执行一次，并配置每日定时任务以跟进最新的 Amp Orb 镜像。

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

- `doctor --check-only`：只读检查，校验套餐限制、`AOI_TYPES`、`AOI_ALLOW_DOMAINS`、基础快照是否就绪以及 API Key 权限。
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
  --entrypoint /app/dispatch.mjs amp-orb-instabox image sync

# 启动 provider
docker run -d --name amp-orb-instabox --restart unless-stopped \
  --env-file provider.env amp-orb-instabox
```

### systemd

参考 [`examples/amp-orb-instabox.service`](examples/amp-orb-instabox.service)：

1. 将构建产物放到 `/opt/amp-orb-instabox/amp-orb-instabox.mjs`，并确保 `amp`、`instabox`、`crane` 在 `PATH` 中（如 `/usr/local/bin`）。
2. 创建 `amp-orb` 系统用户。
3. 复制 `.env.example` 到 `/etc/amp-orb-instabox/provider.env`，填入 Key 并收紧权限（`chmod 600 /etc/amp-orb-instabox/provider.env`）。
4. 安装 unit 文件后执行 `systemctl enable --now amp-orb-instabox`。

### Kubernetes

参考 [`examples/kubernetes.yaml`](examples/kubernetes.yaml)：

1. 构建并推送 Docker 镜像，替换 YAML 中的 `image:` 地址。
2. 创建名为 `amp-orb-instabox` 的 Secret，填入 `AMP_ORB_PROVIDER_TOKEN` 和 `INSTABOX_API_KEY`（以及其他可选 `AOI_*` 配置）。
3. 应用 Deployment。其中的 `initContainer` 会在启动前同步默认镜像，随后启动单副本 `provider`（`strategy: Recreate` 确保同一 Token 不会并发运行多个实例）。

---

## 7. 常见问题排查

- **启动 Orb 时报错 `No ready base snapshot`**：还没有同步基础镜像，先运行 `image sync`（自定义镜像请加 `--image REF`）。
- **报错 `ORB_TYPE ... is unavailable on the current plan` 或 `Set AOI_AUTO_SUSPEND=30m`**：当前是 Instabox Free 套餐，请按 [第 3 节](#3-多-key-自动切换独立代理与-free-套餐配置) 配置 `.env`。
- **`image sync` 或 `pause` 时报权限 / 403 错误**：`INSTABOX_API_KEY` 缺少 `images:write` 或 `images:delete` 权限，请按 [第 1.2 节](#12-instabox_api_key从-instabox-获取) 的命令重新创建。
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
