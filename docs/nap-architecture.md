# NAP 源码导读：从一轮对话看 Agent Platform

参考版本：本地 `../agent-platform`，上游 `neutree-ai/agent-platform@21a7476`。除最后一节外，源码路径均相对 **agent-platform**，不是 agent-hub。本报告合并了控制面、Agent 运行时、执行环境、客户端与部署四组只读调研；描述的是该提交的实现，不是生产运行验证。

## 1. 平台管理什么

NAP 不实现一个新的模型核心。它让不同 Agent 在受管理的工作区里运行，同时对用户提供一致的会话、权限、历史和工具。理解系统的关键，是分清三个生命周期：**workspace** 是有配置和存储的长期资源；**session** 是可续聊的对话；**turn** 是一次输入到本轮结束的执行。浏览器断开不等于 turn 结束，turn 结束也不等于工作区应被删除。

```text
Web / 应用后端 ──聊天 API────────────────┐
渠道网关 / 定时任务 ──作业队列 → scheduler ─┤
                                        ↓
                                  control-plane ←→ PostgreSQL
                                  │          ↑         │
                     选副本、发 /chat     SSE 事件    工作区期望状态
                                  ↓          │         ↓
                                Agent Pod / bridge   env-runner → Kubernetes
                                      │
                                      └─ 按会话获准使用的 MCP 工具、技能与挂载
```

这里有两条不同的路径：**控制面向已就绪的 Agent 发聊天请求；runner 把期望状态落实为就绪的工作负载**。`scheduler` 消费后台作业，既不是 Kubernetes 调度器，也不是每次交互聊天都必须经过的中转站。仓库自带全局图：`docs/architecture.svg`。

## 2. 跟踪一次聊天：从请求到历史记录

| 步骤 | 谁处理、做什么 | 源码入口 |
|---|---|---|
| 1. 授权 | `POST /api/workspaces/:id/chat` 解析输入，确认调用者能访问工作区。Agent Pod 不代替平台做用户授权。 | `control-plane/src/routes/workspaces/chat.ts` |
| 2. 选返回形式 | `stream` 返回 SSE；`sync` 等结束再返回聚合结果；`async` 拿到会话 ID 后返回 202。三者共享执行链，不是三套 Agent。 | `control-plane/src/services/chat/dispatchChatTurn.ts` |
| 3. 准入与寻址 | 按需唤醒工作区，结合就绪副本和容量选择去向；已有会话受租约保护。控制面向 Agent 的 `/chat` 发请求，执行不绑定浏览器连接的取消信号。 | `control-plane/src/services/chat/{executeChat,turn-gate,session-turn}.ts`、`control-plane/src/services/replica-router.ts` |
| 4. 执行 | Agent 容器内的 HTTP 服务创建或复用对应会话的桥，将输入交给实际核心，把核心更新转为 `UniversalEvent`。 | `internal/acp-adapter/{acp-server,acp-bridge,universal-events}.ts`、`internal/types/events.ts` |
| 5. 回传与落库 | 控制面消费 Agent SSE，更新会话、消息和统计，并向客户端广播。`item.delta` 用于实时显示；`item.completed` 携带可写入历史的完整内容。 | `control-plane/src/lib/sse.ts`、`control-plane/migrations/` |
| 6. 断线与取消 | 客户端可重新接上控制面；上游流断开时控制面也可尝试重新接上 Agent。显式中断才请求取消核心执行。 | `control-plane/src/services/chat/executeChat.ts`、`internal/acp-adapter/acp-server.ts`、`internal/ui-sdk/src/session/sse.ts` |

**数据库历史不是 SSE 录像。** 上层可回读完成的消息，但不能假设任意一帧文本增量都能从数据库逐帧重放。Agent 进程内的桥、暂存事件和实时广播也不是持久化保证。仅验证“页面收到了字”不足以验收复刻：至少要区分刷新页面、显式取消、Agent 进程消失三种情况。

### 三种容易混淆的并发控制

- **同一会话能否并行写？** 控制面用可续期的数据库租约保护 turn。已有会话正被占用会返回 409；新会话待 `session.started` 给出 ID 后再绑定。
- **工作区还能接几轮？** `turn-gate.ts` 按就绪副本数和每副本容量做准入，超容量可等待。这是控制面进程内的门控，不应直接当作跨所有控制面副本的全局硬上限。
- **后台任务能同时跑多少？** 定时任务经 `control-plane/src/lib/jobs.ts` 写入 PostgreSQL 的 pg-boss `agent-session` 队列；`scheduler/src/handler.ts` 复核计划、申请数据库作业槽，再调用聊天 API。一条普通 Web 对话不需要先变成后台作业。

## 3. Agent 运行时：统一外层，保留不同核心

| 核心 | 接入方式 |
|---|---|
| Codex | `agents/codex/src/index.ts` 加载配置与技能、注册桥工厂，`server.ts` 装配公共 HTTP 服务。聊天到来时按会话启动 `codex-acp` 子进程；公共桥在标准输入输出上以 NDJSON 交换 ACP 消息。 |
| Goose | `agents/goose/src/` 同样复用 ACP 桥；核心相关配置和启动留在各自镜像。 |
| DSH | `agents/dsh/` 与 `internal/dsh-adapter/` 使用自己的 `DshBridge`，复用公共 HTTP 服务，而不要求内部协议也完全相同。 |
| Claude Code | `agents/claude-code/src/agent.ts` 直接调用 SDK 的 `query()`；不是每种核心都要包装成 ACP 子进程。 |

**两个协议边界不要照错。** 在这条生产聊天链上，控制面到 Agent 是 HTTP `/chat` + SSE；在 Codex 等适配器内，桥到核心才是 ACP。统一的是上层看到的事件和会话操作，不是要求 UI 用 ACP 直连所有核心。复刻 pi 时可以替换核心一侧，不必照搬子进程。

公共服务优先复用活桥；续聊时也可从已有会话记录重建。复用失败且还未输出时可重试一次，已经输出则不会透明重跑。显式中断走 `POST /sessions/:id/interrupt`，回执不等于执行已停，最终看 `session.ended` 的 `interrupted`。超时清理还要确认是原来的轮次，防止旧定时器销毁下一轮。可对照 `internal/acp-adapter/acp-server.test.ts`。

## 4. 工作区如何落到集群

1. **控制面写期望状态。** 工作区创建和配置在 `control-plane/src/routes/workspaces/`。不要把数据库中的工作区记录等同于正在运行的 Pod。
2. **runner 周期核对并执行差异。** `internal/env-runner-core/reconcile.ts` 分别处理规格版本和启停状态；watch 用来回报变化，周期核对用来执行动作和补漏。停止保留部署记录，删除才进入销毁和清理。
3. **提供者构造 K8s 资源。** `internal/k8s-provider/static-workload.ts` 用单副本 Deployment、ClusterIP Service 和 RWO 卷；`auto-scaling-workload.ts` 用 StatefulSet、headless Service 和共享 RWX 卷。后者需要稳定副本地址和共享存储，不是简单地改一个 `replicas` 数字。
4. **同集群与远程集群共用收敛逻辑。** `env-runner-k8s/src/index.ts` 装配 provider 和传输层。内置模式可直连数据库；远程模式经 `/env/v1` 同步状态，由 runner 主动连回控制面，`internal/env-tunnel/mux.ts` 在一个隧道上复用双向流。部署远端 runner 的入口是 `charts/env-runner-k8s/`。

## 5. 工具与内容服务：哪些不是聊天的前提

| 模块 | 责任、边界和入口 |
|---|---|
| MCP 工具 | `control-plane/src/mcp/server.ts`、`tools.ts` 根据请求上下文注册可用工具，`internal/mcp-forward/` 提供转发能力。工具集合不是所有 Agent 共用的一张无限权限清单。 |
| 技能 | 控制面授权，`skills-content-service/` 负责包内容和浏览。发布包由 `skills.active_version_id` 指向 `skill_versions.package`，草稿单存；解包缓存可由数据库重建。Agent 侧由 `internal/agent-skills/` 安装，仓库内示例与平台自带技能在 `skills/`。 |
| 用量与提示 | `internal/agent-usage/` 从核心记录提取用量，`internal/platform-prompt/` 组织平台提示；这类公共能力不需要在每个入口各实现一份。 |
| 代码沙箱 | `sandbox-service/` 经 OpenSandbox 创建有有效期的独立实例，提供命令、文件和端口访问；`packages/sandbox/` 只是客户端。沙箱可先于工作区回收，启动历史也不是存活证明。 |
| 远程浏览器 | `browser-service/src/services/{sandbox,pool}.ts` 通过沙箱服务申请浏览器，可预热或按需创建；上层提供 CDP 控制、实时画面和录像。这条路径需要可用的沙箱后端。 |
| 记忆文件系统 | `memory-fuse/cmd/memory-fuse/main.go` 是可选 Go 边车，把控制面的记忆路径呈现成文件系统并同步变更。不要把它与工作区 PVC 或控制面消息表混为一谈。 |

## 6. 用户入口、部署与测试怎么读

- **Web**：`web/src/main.tsx` 启动 React 界面。开发时 Vite 默认端口 15173；`web/vite.config.ts` 将 `/api` 和 `/_cg` 先送控制面。生产镜像由 `control-plane/Dockerfile` 打包前端，控制面可直接提供静态页面。共享客户端与会话 UI 在 `internal/client/`、`internal/ui-sdk/`。
- **渠道**：`channel-gateway/` 接 Slack、企业微信、Webhook 等。以 `src/connectors/slack.ts` 为例，渠道事件匹配路由，以路由所有者身份提交工作区作业；调度器处理后经网关回到原线程。与交互 Web 共用平台执行能力，但入口、身份、交付方式不同。
- **应用集成**：`packages/server-sdk/` 面向应用后端，包括用户与工作区配置、会话流转发及 MCP 调用者识别；`src/session-relay.ts` 是阅读入口。它与直接操作临时容器的 sandbox SDK 不可互换。
- **自托管**：`self-host/get.sh` 提供单机 Linux/k3s 引导；已有集群可从 `self-host/README.md`、`values.env.example` 和 `install.sh` 入手。安装器渲染 `self-host/manifests/` 并初始化数据。沙箱和远程浏览器按需启用；`charts/env-runner-k8s/` 不是整个平台的安装 chart。
- **构建与验证**：`.github/workflows/build-images.yml` 按服务构建镜像；`.github/workflows/ci.yml` 是实际检查矩阵。读聊天行为看 `internal/acp-adapter/acp-server.test.ts`；读跨服务场景看 `control-plane/e2e/README.md`。用户文档在 `docs-site/`。某个包有测试文件，不代表 CI 或本报告执行过它。

## 7. 对 agent-hub 复刻的建议

以下是对照结论，**不是已实现清单**。agent-hub 的计划见 [阶段路线图](roadmap/ROADMAP.md)，现有聊天实现见 `agents/pi/src/pi-bridge.ts`、`internal/acp-adapter/src/acp-server.ts` 和 `ui-dev/next.config.ts`。

| 顺序 | 先复刻的边界 | 建议验收 |
|---|---|---|
| 1. 单 Agent 契约 | 保留 pi SDK；先对齐 HTTP/SSE 的事件、会话 ID、中断语义。当前 hub 是 `/interrupt`、`/reconnect`，NAP 则用会话级路径。路线图里的编辑器 ACP/WebSocket 是另一个接口目标，不应当成 NAP 聊天链已经兼容的证据。 | 一轮正常结束；同会话能续聊；显式取消能结束该轮，且不误伤下一轮。 |
| 2. 单工作区生命周期 | 先做单副本和期望状态收敛，再考虑远程集群、共享卷和弹性副本。 | 重启 runner 不重复建资源；能区分停止与删除，能解释数据保留在哪里。 |
| 3. 控制面聊天 | 在 Agent 前加入授权、会话租约、事件消费与消息持久化。历史读取与实时重连分别设计。 | 刷新页面不取消任务；已完成消息可回读；同会话并发写不会生成两轮冲突历史。 |
| 4. 扩展能力 | 先接一个确有需求的 MCP 工具，再按需求加技能、后台作业、渠道、浏览器或沙箱。 | 新入口复用同一授权与执行链，不为渠道或工具另造会话系统。 |

**暂不下结论的地方：** 本次没有安装依赖、调用模型或启动集群。多控制面副本下的准入上限、进程失效后的租约接管、跨集群重连、沙箱回收和 FUSE 挂载，均需集成环境验证后才能作为兼容性承诺。
