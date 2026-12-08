# Agent Hub

网页通过 HTTP/SSE 与后端对话。HTTP 服务进程直接运行 pi SDK，按工作目录在本地保存会话。

`网页 → Hono POST /chat → chat → AgentSession.subscribe/prompt → UniversalEvent → SSE`

首轮省略 `session_id`。收到 `session.ended` 后，下一轮传回 `session.started` 中的 ID 即可加载历史。每轮结束时服务退订并释放 SDK 会话。同 ID 的重叠请求返回 409，未知 ID 通过 SSE 返回错误。当前范围不含中断、断线重连、事件补领和旧数据迁移。

## 启动

宿主使用 Node 26、pnpm 12.21.0。在根目录用 `pnpm install --frozen-lockfile` 安装依赖。在当前 shell 导出所选提供商的 `PI_API_KEY`。宿主运行 pi 时，显式传入已有且可写的工作目录的绝对路径。例如，在仓库根目录运行 `WORKSPACE_DIR="${WORKSPACE_DIR:-$PWD/agents/pi}" make dev` 选择服务。此示例沿用已设置的非空路径，否则使用原先 `make dev` 启动 pi 时所在的 `agents/pi` 目录，以便续聊。`make ui-dev` 可单独启动网页（<http://localhost:3100>）。网页的 `/api/*` 会转发到宿主 3001。

pi 独立镜像的构建、运行与卷挂载见 [agents/pi/README.md](agents/pi/README.md)。

根目录的 `pnpm lint`、`pnpm typecheck`、`pnpm test` 可在宿主运行。对话流程和会话布局见 [pi-agent 中文源码导读](docs/pi-agent.md)。
