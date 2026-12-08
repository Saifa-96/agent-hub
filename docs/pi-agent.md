# pi-agent 中文源码导读

从网页发出一句“你好”，再用同一个 ID 发一句“继续”。两次请求各创建一个 SDK 会话对象，第二次从磁盘读回第一次的历史。沿着这两轮看三个文件，就能跟到网页收到的最后一个事件。

```text
网页 → Next.js /api/chat → server.ts 收到 POST /chat
                               ↓
                       pi-agent.ts 建立本轮会话
                       新聊用默认 manager，续聊先 findById → open
                               ↓ subscribe 后调用 prompt
                       SDK 事件 → universal-events.ts 翻译
                               ↓
网页 ← SSE message（data 为 JSON）← server.ts 按序写回
```

## 新聊：从“你好”到最后一帧

1. **接收请求。** 网页发送 `{"message":"你好"}`，省略 `session_id`。[index.ts](../agents/pi/src/index.ts) 启动 Hono 应用，默认端口 3001。[server.ts](../agents/pi/src/server.ts) 的 `POST /chat` 先检查请求，缺少消息或消息为空串返回 HTTP 400，显式传入的 ID 若不是非空字符串也返回 400。通过检查后，路由打开 SSE 流，为这一轮创建翻译器，调用 `chat`。
2. **建立会话并订阅。** [pi-agent.ts](../agents/pi/src/pi-agent.ts) 调用 `createAgentSession`，首轮由 SDK 选择默认 session manager。会话就绪后，`onStarted` 把原生 ID 记入活动集合，并先写出 `session.started`。随后 `session.subscribe` 注册回调，`session.prompt` 才派发这条消息，这样连第一个增量也能经回调送回路由。每个请求至多调用一次 prompt。如果附有图片，原图以 SDK image block 传入，成功写入 `<cwd>/.attachments/<sessionId>/` 的文件路径也附在提示文本里。
3. **把增量写回网页。** 路由在订阅回调中调用 [universal-events.ts](../agents/pi/src/universal-events.ts) 的 `translate`。首个文本增量产生 `item.started` 和 `item.delta`，后续增量共用同一 `item_id`。推理与正文分成不同条目，类型切换时先结束前一条。工具开始时发出调用条目，工具结束时分别发出完成的调用条目和结果条目，两者用 `call_id` 对应。每个 SDK 事件可产生零到多个对外事件。路由将这些事件的写入串行排队，每帧的 SSE 事件名都是 `message`，网页解析 `data` 里的 JSON，按其中的 `type` 分派。
4. **结束本轮。** prompt 结束后，`chat` 在 `finally` 中退订并执行 `session.dispose()`。路由移除活动 ID，等排队的写入完成，由 `finalize()` 为尚未关闭的文本或推理条目补发 `item.completed`，最后发出 `session.ended`。正常结束时 `reason` 为 `completed`。网页可保留 `session.started` 给出的 ID，供下一次请求使用。

## 续聊：用原生 ID 找回“你好”

收到轮末事件后，网页点“复用上次会话”，发送 `{"message":"继续","session_id":"<上轮 ID>"}`。路由先占用这个 ID，同一服务实例中，若已有该 ID 的轮次正在打开或执行，重叠请求在开流前得到 HTTP 409。

新会话、续聊和附件写入共用服务启动时确定的工作目录（cwd）。`pi-agent.ts` 调用 `SessionManager.findById(WORKSPACE_DIR, id)` 在 SDK 默认会话目录查找日志，用 `SessionManager.open(path, undefined, WORKSPACE_DIR)` 打开并核对 ID，再把 manager 交给 `createAgentSession`。新对象带着上一轮历史进入相同的订阅、prompt 和翻译流程，`session.started` 仍携带原 ID。[对话测试](../agents/pi/test/chat.test.mjs)用离线模型把两轮输入回显为 `one|hold`，并检查两轮分别退订和释放了不同的 SDK 对象。

**错误看哪一层？** 未知 ID 通过了 HTTP 参数检查，因此响应是 HTTP 200 的 SSE。查找失败时尚未创建会话或调用 prompt，流里只有带原 ID 的 `error` 和 `session.ended`（`reason: "error"`）。若 prompt 抛错，或最后一条助手消息的 `stopReason` 为 `error`，服务同样按失败收尾：等已排队的事件写完，关闭剩余文本或推理条目，写出 `error`，再写结束事件。模型在首个增量前失败也不会触发服务重发 prompt。[冷恢复与失败测试](../agents/pi/test/persistence.test.mjs)核对了原生文件、事件顺序和模型调用次数。

**断线后会怎样？** 写回前会检查请求和流的中止状态，断线后跳过后续输出，模型仍可运行到本轮结束。按 ID 续聊会发起新一轮，服务没有中断、重连、事件补领、闲置会话池或超时强停机制。`GET /health` 返回存活状态，`GET /info` 只将 `streaming_deltas` 声明为支持的能力。[types.ts](../agents/pi/src/types.ts) 虽预留了 `session_token`，当前路由未使用它。NAP 的控制面、会话租约和跨副本管理属于平台参考设计，见 [NAP 架构](nap-architecture.md)。

## 配置与冷恢复

- **目录配置。** [config.ts](../agents/pi/src/config.ts) 在模块加载时导出 `WORKSPACE_DIR`，未设置或为空时使用 `/workspace`。修改工作目录需重启进程。会话目录由 pi SDK 按工作目录及其原生配置确定，读取应用配置时不会创建会话。
- **模型和凭证。** 创建应用时必须提供 `PI_API_KEY`。服务读取该值用于模型调用，不改动进程环境。[model.ts](../agents/pi/src/model.ts) 用内存凭证创建模型运行时。`PI_MODEL_PROVIDER` 默认为 `anthropic`，未设置或留空 `PI_MODEL_ID` 时取该提供商的首个可用模型。
- **工作区资源。** SDK 默认发现工作目录及祖先目录的 `AGENTS.md`，并可加载配置的技能、扩展和资源包。内置工具和扩展以服务进程的权限运行。[资源测试](../agents/pi/test/resources.test.mjs)检查了两级指令和内置读取工具。HTTP 接口未提供逐请求配置技能、MCP、系统提示、提问或权限交互的能力。
- **挂载约定：容器内路径固定，卷由部署指定。** 应用代码位于 `/app`；镜像以 `node` 用户运行，使用 `WORKSPACE_DIR=/workspace`、`HOME=/workspace/.home` 和 `PI_CODING_AGENT_DIR=/workspace/.home/.pi/agent`。本地 Docker 通过 `-v pi-workspace:/workspace` 选择卷；以后部署到 Kubernetes 时，用 `volumes[].persistentVolumeClaim.claimName` 选择该工作区的 PVC，并把对应的 `volumeMounts[].mountPath` 设为 `/workspace`。两者只是卷来源不同，均须保证 `node` 用户可写；后端不需要知道卷名或 PVC 名。完整的本地命令见 [pi 镜像说明](../agents/pi/README.md)。
- **重启后找回历史。** pi SDK 1.5.2 将会话写到 `$PI_CODING_AGENT_DIR/sessions/<按 cwd 生成的目录>/`，也就是挂载卷内。重建容器或 Pod 时，把**原工作区的卷**重新挂到 `/workspace`，再传原 `session_id`，即可恢复已保存的会话。只保留相同的挂载路径、却换成空卷，不能恢复历史；以前以宿主绝对路径创建的日志也不会自动迁移。

## 验证

仓库根目录可运行 `pnpm typecheck`、`pnpm test`、`pnpm lint`。pi 的进程内测试用临时 HOME 和工作目录，通过 Hono 请求、真实 SDK 和离线模型读取 SSE。[翻译器测试](../agents/pi/test/universal-events.test.mjs)可单独对照推理、文本和工具条目的生命周期。
