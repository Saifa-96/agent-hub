# Agent Hub 路线图：分阶段实现一个 agent platform

> 原则：每阶段只加一层，交付能跑、能验收的东西；下一阶段被本阶段的真实缺口驱动，而不是被规划驱动。
> NAP（neutree-ai/agent-platform）是参考实现：每阶段先读它的对应模块，再决定抄设计 / 直接用 / fork，并把决策记录在本文件末尾。

## 阶段 0 · 底座 ✅

本地 k3d 实验集群（`k3d cluster create`），随时可重建。

## 阶段 1 · 能聊天的 agent runtime（当前阶段）

当前交付为网页通过 Hono `POST /chat` 调用进程内 pi SDK，逐轮释放会话，按原生 ID 从同一工作目录恢复历史。部署、平台控制面、中断与重连均在本阶段范围外。实现与验收见[pi-agent 中文源码导读](../pi-agent.md)。

## 阶段 2 · 期望状态接管

**缺口**：agent 的生灭靠 kubectl 手工管理，没有账本。

**交付**：workspace 期望表 + 收敛脚本（create/wait/destroy 管理 agents/pi）；PVC 挂 /workspace，会话文件活过 pod 重启。

**参考**：NAP `control-plane/src/routes/workspaces/write.ts`（Control inversion 注释）、`env-runner-k8s/`。

## 阶段 3 · 平台骨架：chat API 与会话真身

**缺口**：会话日志在工作区内；入口裸奔，多会话并发无治理。

**交付**：自研 chat API——SSE 拦截器（流式响应穿平台、消息落 PG）、会话租约、副本寻址。

**参考**：NAP `services/chat/executeChat.ts`、`lib/sse.ts`、`turn-gate.ts`。

## 阶段 4 · 能力插座：工具层

**缺口**：agent 需要沙箱、文件共享等能力，而平台不该把它们焊进 agent 容器。

**交付**：MCP 工具服务器（沙箱或文件操作先行），agent 侧接入；工具按请求注册。

**参考**：NAP `mcp/tools.ts`、`internal/mcp-forward/`。

## 阶段 5 · 生产化

**缺口**：成本（闲置烧钱）、多入口、隔离。

**交付**：static / auto-scaling 两种 serving（StatefulSet + RWX + headless 的完整链条在需要多副本时引入）；channels（webhook / 定时）；容量门与唤醒。

**参考**：NAP `internal/k8s-provider/{static,auto-scaling}-workload.ts`、`workspace-autostart.ts`、`channel-gateway/`。

---

## 待做的独立学习实验（暂缓）

- **工作区存储与隔离**：单独做一个 Kubernetes 小实验，用同一个文件观察「两个私有工作区各挂自己的 PVC」与「同一工作区的两个 Pod 共用一个 RWX PVC」的区别。记录两个 Pod 所在节点、各自能看到哪些文件、重建后文件是否还在，以及网页通过 dufs 访问的是哪份文件。区分 RWO 的单节点限制和 RWOP 的单 Pod 限制，不把工作目录或会话 ID 当作用户隔离。本阶段不部署、不改 pi 运行时。

## 历史决策记录

以下 ACP / WebSocket 方案已由当前阶段的 HTTP/SSE 方案取代。

- 2026-11-11：路线确立。重建对象为自有 agent platform，NAP 为参考实现。`agents/codex` 预留，待 `agents/pi` 验证后再实现。
- 2026-11-12：**对外协议选定 ACP**（对齐 NAP：`@agentclientprotocol/sdk` + ws）。放弃自研 UniversalEvent。收益：生态互操作（Zed 等编辑器可直连）；代价：阶段 1 需理解 session/permission 回调。验收方式随之升级：用 ACP 客户端（如 Zed）直连 agents/pi 对话。
- 2026-11-13：**ws 传输层自研，依照 NAP 的手搓实现；SDK 仅用 types**。理由：SDK 官方对 Hono 集成路径无文档，upgrade 阶段的 Acp-Connection-Id 头协议在第三方框架内难以对齐；NAP 手搓版生产验证充分。未来若切换 SDK 传输层，首选官方 Streamable HTTP 面（`AcpServer.handleRequest` 是 fetch 风格，可直接被 Hono 路由委托）。架构要求：ws 层留在独立模块，保证可整体替换。
