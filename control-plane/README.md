# 控制面 · 第一课：创建和查询工作区

这不是完整 NAP 的副本。它是一份新的、独立的学习包，以 `neutree-ai/agent-platform@21a7476` 的普通用户、内置环境、static 工作区这条路径为参照。目前只实现 HTTP → PostgreSQL；不创建 Pod、不调用 pi，也不会把状态自动改成 `running`。

## 用一笔创建请求读懂它

1. [app.ts](src/app.ts)：认证入口。中间件调用 [verifyToken](src/services/auth.ts) 验签，再用 [getUser](src/services/db/users.ts) 查询身份。调用者必须提供签名有效、带过期时间的 HS256 Bearer JWT，`sub` 对应 `users.id` 中已存在的普通业务身份（不接受 `system` 账户）。请求体不能指定所有者，也不能用一个可伪造的用户请求头代替认证。
2. [write.ts](src/routes/workspaces/write.ts)：用 [共享 API 契约](../internal/types/api.ts) 校验创建请求，然后调用 [chooseEnvironment](src/services/placement-decision.ts)。默认选 `builtin`，核对已登记且调用者可见的内置环境。未知、不可访问或尚不支持的远端目标返回 400，不创建工作区。
3. [db/workspaces.ts](src/services/db/workspaces.ts)：`createWorkspace` 在自己的事务里写业务表和 `workspace_config`，一起提交或回滚。工作区的所有者来自认证身份，而不是聊天的 `session_id`。
4. [placement.ts](src/services/placement.ts)：`buildWorkspaceSpec` 从已提交的工作区配置构造 static 规格，`placeWorkspace` 给同一个 `workspace_id` 写一份期望。首次是 `desired_phase='running'`、`spec_version=1`、`observed_version=0`，`observed_phase` 和 `endpoint` 都为空。static 的 `spec` 形如 `{"agentType":"pi","resources":{},"version":1,"runtimeMode":"static"}`，**不带 `replicas`**。再写已有 placement 时原子递增版本，不能覆盖 runner 的观测列。
5. placement 成功后，写路由调用 `updateWorkspace(id, { status: "starting" })`，再 `getWorkspace(id)` 读回，返回 `201` 和工作区对象（`id`、`name`、`owner`、`status`、`created_at` 等）。**这里的 `starting` 是已受理，不是 Ready。** [read.ts](src/routes/workspaces/read.ts) 的 `GET /api/workspaces` 给当前用户列出自己的记录，可按 `search` 和 `limit` 筛选；异用户的私有工作区不出现在列表里。本阶段按上游的列表读取路径设计，不冒充已实现 K8s 实例状态查询。

## 与 NAP 的对应和取舍

| 概念 | 上游参照 | 这一课的边界 |
|---|---|---|
| 数据访问 | `services/db/pool.ts`、`services/db/workspaces.ts` | `pg.Pool`、参数化原生 SQL、版本化 migration；没有 ORM、外部 Store Adapter 或内存数据库。 |
| 创建 | `routes/workspaces/write.ts`、`services/placement-decision.ts` | 只接受 `builtin`，因此不用选择远端环境，也不要求 K8s 在线。新工作区是私有的，核心为 pi。 |
| 放置 | `services/placement.ts`、`migrations/120_byoi_environments.sql` | 保留配置表与期望/观测分界，放置记录一工作区一行。按上游边界，业务记录与初始配置先提交。之后放置或更新状态失败会返回 500，不会撤销先前已提交的记录；没有 placement 的记录也不会被 runner 自动接手。POST 不是幂等重试接口。 |
| 查询与访问 | `routes/workspaces/read.ts`、`lib/workspace-access.ts` | 仅实现所有者列表，不开放团队、系统、管理或跨用户查询。不伪造上游完整响应中的标签、运行统计和会话摘要。 |

开发阶段用一份[初始迁移](migrations/001_basic_workspaces.sql)描述空库的完整结构。与上游一致，`workspaces.status` 的列默认值是 `running`，它不是现场观测。已记录旧 `001` 的数据库不会因重启而重跑它；验证新基线请使用空数据库或新卷。成功创建仍在返回前显式标记 `starting`。五张业务表不是五套功能：`users` 和 `environments` 为所有者、运行位置提供真实外键；`workspaces`、`workspace_config`、`workspace_placements` 对应业务记录、配置和交接单。内置环境由 `system` 所有；它不是所有新工作区共用的用户。这里使用独立迁移编号、少量列和不透明 UUID，**不是可无缝套用上游全量 SQL 的既有数据库**。

## 独立镜像

CP 没有加入根 pnpm workspace。使用仓库根目录作为构建上下文，按 Dockerfile 的白名单读取 CP 和 `internal/types/api.ts`。构建阶段在容器内用 npm 安装依赖、编译 TypeScript；最终镜像以 `node` 用户运行，包含生产依赖、编译产物和 SQL 迁移，不含前端、pi 或数据库。无需在宿主为 CP 安装 Node 包。本阶段直接依赖版本已固定，尚未提交本包的 `package-lock.json`，因此不能保证不同日期重建时传递依赖完全相同。

从仓库根目录单独构建：

```sh
docker build -f control-plane/Dockerfile -t agent-hub/cp .
```

已有**专用** PostgreSQL 时，容器需要 `DATABASE_URL` 和 `JWT_SECRET`。数据库地址必须能从 CP 容器访问；`localhost` 通常指容器自己。没有专用数据库可以用下方的本地实验环境。

## 启动前提
- 准备**本项目专用的空 PostgreSQL 数据库**，注入 `DATABASE_URL`、足够强的 `JWT_SECRET` 和可选的 `PORT`（默认 3000）。第一版没有注册/登录/发 token 的接口；一次真实请求需要预先存在的用户和可信签发方的 token。不要把本迁移指向原版 NAP 或任何现有业务库。
- 将来启动时，[index.ts](src/index.ts) 先校验配置并执行迁移，再开始监听。当前不启用 runner，因此不会出现观测回报、Pod 就绪、自动停启或聊天代理。后续按各自的业务入口添加，不改工作区 ID 的含义，也不把 K8s 创建逻辑塞进 `/api/workspaces`。
- [集成测试](test/workspaces.test.mjs) 是供日后运行的验收凭据：仅在显式提供 `CP_TEST_DATABASE_URL` 时才会创建随机临时 schema，用完只删除该 schema；没有这个变量则跳过。不读取或删除已有工作区数据。

## 在网页验证（本地实验）

以下均从仓库根目录执行。实验 Compose 只启动 CP 和独立 PostgreSQL，不启动 pi 或网页。数据库不对宿主发布端口，CP 只发布 `127.0.0.1:3000`。首次启动前在同一 shell 设置两个不同的随机值；保管好数据库密码，在已有卷上重启时沿用它，不要每次重新生成。

```sh
export CP_LAB_DB_PASSWORD="$(openssl rand -hex 32)"
```

```sh
export CP_LAB_JWT_SECRET="$(openssl rand -hex 32)"
```

```sh
docker compose --env-file /dev/null -f control-plane/compose.yaml up -d --build
```

确认 CP 已开始监听（启动前会对实验库执行迁移），再往实验库写入两个普通用户：

```sh
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/api/workspaces
```

应看到 `401`，表示服务已接收请求而且没有绕过鉴权。以下初始化只用于上面的专用实验数据库，不是网页登录流程：

```sh
docker compose --env-file /dev/null -f control-plane/compose.yaml exec -T db psql -v ON_ERROR_STOP=1 -U cp -d agent_hub_cp -c "INSERT INTO users(id,username,display_name) VALUES ('cp-demo-a','cp-demo-a','A'),('cp-demo-b','cp-demo-b','B') ON CONFLICT (id) DO NOTHING"
```

用 CP 容器签发一个 15 分钟有效的测试 JWT。命令最后的 `cp-demo-a` 换成 `cp-demo-b` 可取得另一个用户的 token。只将输出粘贴到本机测试页，不要分享 token；浏览器不需要知道 `JWT_SECRET`。

```sh
docker compose --env-file /dev/null -f control-plane/compose.yaml exec -T cp node --input-type=module -e 'import {sign} from "hono/jwt"; console.log(await sign({sub:process.argv[1],exp:Math.floor(Date.now()/1000)+900},process.env.JWT_SECRET,"HS256"))' cp-demo-a
```

通过 `make ui-dev` 在宿主启动网页，打开 [工作区测试页](http://localhost:3100/cp)。先留空 token 点查询应得 401；用 A 创建应得 201，查询应返回含相同 ID、状态为 `starting` 的记录；换 B 查询不应包含 A 的 ID。网页保留最近一次创建和查询的实际响应，不假装已经有 Pod。

结束时停止实验服务（保留命名卷）：

```sh
docker compose --env-file /dev/null -f control-plane/compose.yaml down
```

[回到图文教程](../docs/nap-control-plane.html)。
