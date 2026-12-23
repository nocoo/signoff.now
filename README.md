<p align="center">
  <img src="assets/brand/icon-rounded.png" width="128" alt="signoff.now logo" />
</p>
<h1 align="center">SignOff</h1>
<p align="center">一眼看清每个项目的 PR 状态、卡点和下一步。</p>
<p align="center">
  <a href="https://signoff.hexly.ai">站点</a> ·
  <a href="docs/README.en.md">English</a>
</p>

## 这是什么

SignOff 为大型项目维护者提供跨项目 PR 工作台。用户添加 Azure DevOps 项目后，可以查看各仓库的 PR、必需 policy、评审、多个 build 和每个 build 的 stage，知道哪里失败、谁需要处理、下一步做什么。第一期专注 PR，issue / ADO work item 放在后续阶段。

**当前支持本地真实 ADO PR 采集**：本机 Azure CLI 提供登录令牌，采集器读取 ADO API，将统一后的 PR、policy、build 和 stage 快照写入本地 SQLite（`.data/signoff.sqlite`，线上部署使用 Cloudflare D1）。工作台显示采集队列、进度和登录状态。全局 Live / Sample 切换分别查看真实数据与 5 个项目、13 个仓库、46 个 PR 的示例；示例同时包含 ADO 和 GitHub。GitHub 的真实采集后续通过 `gh` 接入同一数据契约。

| 能力 | Azure DevOps | GitHub |
| --- | --- | --- |
| 项目增删改查 | 已实现 | 后续开放 |
| PR / policy / build / stage 展示 | 已接入真实数据，保留示例预览 | 已有示例预览，真实采集待接入 |
| 真实 PR 快照采集 | 本地 `az` 登录 + ADO API | 后续接入 `gh` |

网页和外部 CLI 共用持久关注清单，通过 API 显式加入 / 移出 PR。查询只读已发布缓存，后台独立刷新关注项，确认 merged / closed 后自动停止刷新。首次启用该架构时关注清单为空，后续升级保留已有关注项与 PR 缓存；打开页面和查询均不产生源站采集，daemon 只执行已保存任务与关注刷新。详见[采集、关注清单与缓存查询架构](docs/14-collector-architecture.md)。

## 功能

- **项目管理**：添加、编辑、删除多个 organization 下的 ADO 项目，配置仓库范围，查看任务历史。
- **跨项目 PR 队列**：按 Organization → Project → Repository 筛选，默认排除 Draft，作者可多选。表头可排序，默认按项目的 Readiness 顺序将最就绪的 PR 放在前面；筛选和排序方向保存在 URL 与 localStorage，每页 20 个 PR。
- **明确合并条件**：冲突、必需检查失败、评审意见、部署审批、未知检查分别显示；可选检查失败不会误挡合并。
- **构建阶段详情**：每个 PR 可展开多个 build，逐项查看 stage 状态、时长、说明和负责人。
- **共享关注清单**：标题前独立的眼睛按钮可切换单个 PR 的关注状态；复选框支持当前页多选、批量加入 / 移出，快捷筛选已关注和未关注 PR。点击后立即反馈，后台提交，失败只回滚相应项，不阻塞其他行或整表刷新。网页与 CLI 操作同一份清单，完整身份区分 provider、组织、项目、仓库与 PR 编号；Draft 也可以关注。
- **Background collection**: Project discovery fully refreshes accessible PR lists and states every 10 minutes after completion. Each watched PR independently collects state, checks, builds and stages, then cools down for 5 minutes. Both intervals are configured in Collector details; manual requests also respect cooldown. The dialog groups attempt history, phases, returned snapshots and next-run countdowns by PR/project. Collection continues when the webpage closes.
- **PR 阅读与操作**：描述支持 Markdown、表格和任务清单；PR 编号和真实 PR 标题旁的链接可在新标签页打开源 PR。人名前显示圆形双字母头像。
- **项目 Readiness**：从实际 Policy 和 PR 快照读取全部合并要求，拖动或用键盘箭头定义处理顺序、颜色和名称。第一个未完成要求决定主要卡点，只剩靠后条件的 PR 排在前面；PoP 无内置特例。设置保存在项目数据库中。
- **页面结构**：统一主标题、次标题和顶栏面包屑；PR 页以仓库路径作为次标题，筛选结果的状态统计集中展示。
- **成员与团队**：从 PR 作者发现并关注成员，显式关联跨组织账号，维护团队及标签，Live / Sample 完全隔离。
- **仓库与贡献统计**：Repos 汇总仓库 PR；Insights 按合并日期、成员、团队、标签和仓库筛选；仅合并时间落在所选区间的 PR 计入贡献。每个模块独立手动计算，超过 24 / 72 小时分别标黄 / 红。默认不含 Draft。详见 [成员目录与贡献统计](docs/13-成员目录与PR贡献统计.md)。

## 使用

### 连接线上站点（Connector）

在 `https://signoff.hexly.ai` 打开 **Workspace → Connectors**，页面按步骤显示进度。命令如下：

```bash
npm install -g @nocoo/signoff            # 需要 Node.js 26+
signoff connector login                  # 浏览器弹窗登录，token 保存在 ~/.config/signoff/connector.json
az login --scope 499b84ac-1321-427f-aa17-267ca6975798/.default
signoff daemon                           # 保持运行，心跳到达后页面变绿
```

管理员在 **Projects** 为项目选择 Data owner；只有该成员的 Connector 会刷新这个项目。`signoff connector status` 检查 token，`signoff daemon --local` 仍连接本机 Worker。

### 本地开发与采集


按下方[开发](#开发)步骤启动 Worker 和 Web，在 **Projects** 添加 ADO organization、project 和可选的仓库范围，再启动本地采集器：

```bash
az login --scope 499b84ac-1321-427f-aa17-267ca6975798/.default
bun run dev:collector
```

已有有效 Azure CLI 登录时直接启动即可。先在网页点击 **Discover PRs**，再勾选候选 PR 并点击 **Add to watch list**。关注清单默认为空，添加关注后才持续拉取检查；**Refresh watched** 只对关注项入队。登录过期会先尝试静默续期；需要交互登录时，按页面或 CLI 提示重新运行 `az login`，采集器随后恢复。

同一流程也可通过 CLI 完成（示例地址和 PR 编号请替换为自己的仓库）：

```bash
bun run signoff repo add 'https://dev.azure.com/acme/Platform/_git/web-app'
bun run signoff discover --repo 'https://dev.azure.com/acme/Platform/_git/web-app'
# 等 discovery 任务完成后读取候选；查询命令不调用 ADO
bun run signoff pr list --state all --draft include --all
bun run signoff watch add 'https://dev.azure.com/acme/Platform/_git/web-app/pullrequest/123'
bun run signoff watch list --all
bun run signoff pr get 'https://dev.azure.com/acme/Platform/_git/web-app/pullrequest/123'
```

短命 CLI 无需源站认证，只连接回环地址上的本地服务（默认 `http://127.0.0.1:7042`）；daemon 执行任务时才使用 `az`。外部消费者接入见 [CLI / HTTP 契约](docs/18-cli-query-contract.md)，启动和恢复见 [11 — 真实 PR 采集](docs/11-真实PR采集与本地工作台.md)。

开发期无需发布 CLI，其他 App 可直接调用 `bun /Users/nocoo/workspace/personal/signoff.now/apps/collect/src/main.ts watch list --all`。完整路径和进程调用示例见 [CLI 接入说明](docs/18-cli-query-contract.md#6-其他项目接入示例)，agent 可使用随仓库维护的 [signoff-cli skill](skills/signoff-cli/SKILL.md)。

### Service Token

自动化管理实体时，创建 Cloudflare Access Service Token，并在保护 `signoff.hexly.ai` 的 Access Application 中添加包含该 token 的 **Service Auth** 策略。只创建 token、未添加策略时，请求仍可能被重定向到登录页。

将客户端凭据保存在 `.env` 的 `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET`，请求携带对应的两个头：

```bash
curl -H "CF-Access-Client-Id: <id>" \
     -H "CF-Access-Client-Secret: <secret>" \
     https://signoff.hexly.ai/api/query/v1/repos
```

这组凭据用于请求管理入口，不是 Worker secret。Access 验证后签发的 JWT 由 Worker 校验；服务身份通过 `common_name` 识别，并在 `/api/me` 标记为 `service: true`。

## 开发

准备 Bun 1.5+、Node.js 26.x LTS（CI 固定 26.15.1）和 Git。

**从旧版 Miniflare D1 升级**（已有 `packages/worker/.cloudflare/state` 数据时）：

```bash
# 1. 先停止正在运行的旧本地服务
# 2. 一次性只读备份并迁移到 .data/signoff.sqlite（原文件保持不变）
bun run db:adopt-local
# 3. 启动单进程本地服务与采集器
bun run start:all
```

**全新本地安装**：

```bash
git clone https://github.com/nocoo/signoff.now.git
cd signoff.now
bun install --frozen-lockfile
bun run db:migrate:local
bun run db:seed:local --directory-only
bun run dev:all
```

通过 Caddy 打开 **https://signoff.dev.hexly.ai**。`dev:all` 以单进程运行 `scripts/serve.ts --dev --collector`（Bun 1.5 原生构建 + `fs.watch` + SSE 自动刷新 + 同进程 Worker API + 嵌入式本地采集器）。如需拆分，使用 `bun run dev` 与 `bun run dev:collector`（`daemon --local`）。

本地生产模式：

```bash
bun run start:all
```

先构建前端静态产物，再以单进程运行 `scripts/serve.ts --prod --collector`（不开启文件监听，使用同一 `.data/signoff.sqlite`）。开发与本地生产模式均监听 `127.0.0.1:7042`（由 Caddy 反代至 `https://signoff.dev.hexly.ai`），切换模式前请先停止已有进程；该命令不会部署到 Cloudflare 或连接生产 D1。

数据位于 `.data/signoff.sqlite`（可通过 `SIGNOFF_LOCAL_DB_PATH` 覆盖）。若存在尚未迁移的旧版 `.cloudflare/state` 数据库，写入命令默认拒绝创建空白库以防分叉，需先运行 `bun run db:adopt-local`。表结构见 `packages/db/migrations/`，本地与 Cloudflare D1 共用同一套 `d1_migrations` 迁移记录。

`bun run build:web` 先做前端类型检查，再通过 `apps/web/build.ts` 生成 `apps/web/dist`；`bun run build:worker` 通过 `cf build` 输出 Cloudflare Workers Build Output v1。代码检查使用 `bun run check`（`bun fmt` + `bun lint` + 全仓 `bun check`）；`bun run security` 使用 `osv-scanner` 和 `gitleaks`。

| 路径 | 职责 |
| --- | --- |
| `apps/web` | React 页面、客户端 model 与 viewmodel、Bun 原生构建 |
| `apps/collect` | ADO PR 采集、共享观察 CLI 与远程 Connector daemon |
| `packages/connector-cli` | `@nocoo/signoff` Node.js 单文件 CLI 发布包 |
| `packages/domain` | 统一 PR 契约、状态机、就绪判定与示例场景 |
| `packages/worker` / `packages/db` | Hono API、`bun:sqlite` D1 适配器与 SQL migrations |

### 部署配置

当前部署约定使用 Cloudflare Workers Paid plan、D1 和 Cloudflare Access。自托管时先调整 [packages/worker/cloudflare.config.ts](packages/worker/cloudflare.config.ts) 的 D1 数据库 ID 与域名，应用远端 migrations 并通过 `bun run build:worker` 与 `bun run deploy:check` 验证。

为 Web 域名配置整域 Access Application；机器域名 `signoff-ingest` 专供 Connector token（`sfc_`）使用。Worker 需要以下 secrets：

```bash
bunx cf workers secrets update CF_ACCESS_AUD --worker signoff
bunx cf workers secrets update CF_ACCESS_TEAM_DOMAIN --worker signoff
```

两项分别来自 Access Application 的 AUD 与完整 team domain（如 `example.cloudflareaccess.com`，不含协议）。受保护 API 缺任意一项会返回 `500`；`/api/live` 为唯一公开健康检查端点。

## 测试

| 层次 | 运行方法 | 前提 |
| --- | --- | --- |
| 单元与 API handler | `bun run test` | 已安装依赖；全仓统一使用 Bun test |
| 覆盖率（L1 90/90 门禁） | `bun run test:coverage` | 同上；合并 LCOV 至 `coverage/lcov.info` |
| 浏览器 + Worker + CLI E2E | `bun run test:e2e` | Playwright Chromium；支持 `--runtime=bun` 与 `--runtime=workerd`，无需 Azure 登录 |

PR 工作台的模型、HTTP 契约、ViewModel、CLI 认证、采集归一化和 SQLite 并发写入测试包含在上述测试中。浏览器 E2E 使用真实 Worker HTTP、独立临时 SQLite 和 CLI 子进程，仅 provider 边界使用 fixture；不会访问 Azure 或改动日常数据库。

## 技术栈

| 技术 | 用途 |
| --- | --- |
| ![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white) ![Bun](https://img.shields.io/badge/Bun-000000?logo=bun&logoColor=white) | 应用逻辑、CLI、本地单进程运行与原生构建/测试/检查 |
| ![React](https://img.shields.io/badge/React-149ECA?logo=react&logoColor=white) ![Basalt](https://img.shields.io/badge/Basalt-222222) | 控制台页面、设计 token 与交互组件 |
| ![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-06B6D4?logo=tailwindcss&logoColor=white) | 界面样式与主题（Tailwind v4 oxide） |
| ![Hono](https://img.shields.io/badge/Hono-E36002?logo=hono&logoColor=white) ![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-F38020?logo=cloudflareworkers&logoColor=white) | API 路由、中间件与云端部署 |
| ![Cloudflare D1](https://img.shields.io/badge/Cloudflare_D1-F38020?logo=cloudflare&logoColor=white) | 实体、配置、PR 快照、关注清单与贡献统计存储 |
| ![Cloudflare Access](https://img.shields.io/badge/Cloudflare_Access-F38020?logo=cloudflare&logoColor=white) | Web 入口和管理 API 身份认证 |
| ![Azure DevOps](https://img.shields.io/badge/Azure_DevOps-0078D7) | PR、评审与构建策略数据来源 |

## 文档

- [文档索引](docs/README.md) · [当前关注与查询架构](docs/14-collector-architecture.md)。
- 实现契约：[网页与多选观察](docs/15-web-query-contract.md) · [刷新状态机与淘汰](docs/16-scheduler-state-machine.md) · [Query 周期](docs/17-query-cadence.md) · [CLI 对外契约](docs/18-cli-query-contract.md)。
- 当前实现：[真实 PR 工作台](docs/11-真实PR采集与本地工作台.md) · [成员与贡献统计](docs/13-成员目录与PR贡献统计.md) · [Mock 场景](docs/10-PR工作台与Mock预览.md)。
- [采集命令、落盘与游标](docs/07-CLI命令矩阵与ADO落盘.md) · [Activity 与 Score 规则](docs/06-Activity重建与Score算法.md)。
- [上线与 Dashboard 统计](docs/08-真实数据上线与Dashboard统计.md)：部署、查询和对账说明。
- [辅助 CLI](docs/cli/README.md) · [Logo 使用](docs/09-logo-usage.md) · [品牌展示](https://hexly.ai/logos/signoff-now)。

## 许可证

[MIT](LICENSE)
