# acp-adapter 完整工作原理

> 一页讲清：它是什么、里面有什么、一条消息怎么流过它、为什么这样设计。
> 读完后你应该能回答：每个文件干什么、每个路由被谁调用、bridge 是什么、事件怎么翻译。

## 一句话定位

acp-adapter 是一栋**建好的服务楼**。任何 agent core（pi、codex、dsh）搬进来就能对外营业——不用自己盖楼、不用自己管水电。

- **楼**=  HTTP 服务器 + 会话管理 + 并发控制 + 断线恢复 + 文件代理
- **搬进来** = 实现一个接口（AgentBridge），注册一个工厂函数
- **营业** = cp / Zed / 浏览器通过 HTTP / WebSocket / SSE 调用楼里的路由

## 房间布局（文件清单）

```
internal/acp-adapter/src/
│
├── types.ts               ← 入口数据形状：ChatRequest（POST /chat 的 body）
│
├── acp-bridge.ts          ← 合同（接口）
│   ├── AgentBridge          服务器能对 core 下什么命令（8 个方法）
│   └── AcpSessionHandler    core 能向服务器上报什么事件（2 个回调）
│
├── universal-events.ts    ← 出口翻译：ACP 事件 → 平台 SSE 事件
│
├── acp-server.ts          ← 楼本体（createAcpAgentApp 工厂函数）
│   ├── 12 个路由            HTTP 端点
│   ├── TurnTracker          busy 计数 + 代数守护
│   ├── BridgeMgr            桥缓存 + LRU 逐出
│   ├── InterruptCoordinator cancel + 宽限 + 强拆
│   ├── activeSinks          SSE 写出器（可换头、可缓冲）
│   └── switchToBufferMode   断线时把 write 切换成攒 buffer
│
└── index.ts               ← 导出
```

## 三个参与者

```
┌──────────────┐         ┌───────────────────┐         ┌─────────────┐
│   调用方       │ ──────→ │   acp-adapter（楼） │ ──────→ │  core（桥）   │
│              │         │                   │         │             │
│ · cp         │  HTTP/  │ · 路由（12 个端点）   │  接口    │ · PiBridge  │
│ · Zed 编辑器   │  SSE/WS │ · 会话治理          │  调用    │ · (未来)     │
│ · 浏览器      │         │ · 事件翻译          │         │             │
│              │         │ · 文件/终端代理      │         │ 实现了       │
│              │         │                   │         │ AgentBridge │
└──────────────┘         └───────────────────┘         │ 接口的      │
                                                    │ 真实 agent  │
                                                    └─────────────┘
```

**调用方**通过楼的路由进来；**core** 通过 AgentBridge 接口接入。楼是中间人——它对上服务调用方，对下驱动 core，两侧永远不直接见面。

## 合同（acp-bridge.ts）

### 下行：AgentBridge 接口（服务器 → core）

```ts
interface AgentBridge {
    start(): Promise<void>                        // 桥就绪
    createSession(opts?): Promise<string>         // 新建会话，返回 sessionId
    loadSession(id, opts?): Promise<string>       // 恢复会话（失败必须抛错）
    registerHandler(id, handler): void            // 挂事件回调
    unregisterHandler(id): void                   // 摘事件回调
    waitForMcpReady(timeout?): Promise<void>      // 等 MCP 服务器启动
    prompt(id, text, images?): Promise<PromptResponse>  // 执行一个 turn
    cancel(id): Promise<void>                     // 中断正在跑的 turn
    isAlive(): boolean                            // 桥还活着吗
    destroy(): void                               // 销毁桥
}
```

### 上行：AcpSessionHandler 接口（core → 服务器）

```ts
interface AcpSessionHandler {
    onUpdate(update: SessionUpdate): void         // 流式事件（文字碎片、工具调用等）
    onPermissionRequest(params): Promise<Response> // "允许我执行这个工具吗？"
}
```

**所有 core 的桥都实现下行接口、通过上行接口报告事件。** 到 handler 这一层，事件已经翻成了 ACP 的 SessionUpdate 方言——不管 pi/codex/dsh 各自原生说什么。

## 一条消息的完整旅程

场景：用户在 web UI 里对 agent 说"帮我写个排序函数"。

### 第 1 步：cp 把消息发给楼

```
POST /chat
{ "message": "帮我写个排序函数", "session_id": "abc-123" }
```

cp 已经做过四关检查（租约→容量→唤醒→选副本），现在拿着 session_id 找到这个 agent pod 的地址，POST 进来。

**如果没有 session_id**（新对话的第一条消息）：
```
{ "message": "帮我写个排序函数" }
// session_id 字段缺席或为 null
```
→ 跳过复用/加载分支，直接走 createSession 路径（见下方流程图）。
→ 服务器内部铸造一个草稿 UUID（`randomUUID()`）传给工厂——工厂可能采纳或忽略它。
→ createSession 返回 core 自己的 sessionId，后续 SSE 事件中的 session.started 携带此 ID。
→ cp 从 SSE 流中读到 session.started 里的 session_id，下次对话带上它。

### 第 2 步：楼找到（或创建）桥

完整决策流程图：

**路径 A：有 session_id（恢复或复用已有对话）**

```mermaid
sequenceDiagram
    participant CP as cp
    participant S as acp-server
    participant F as 工厂函数
    participant B as Bridge

    CP->>S: POST /chat {message, session_id: "abc"}

    S->>S: 查 sessionBridges

    alt 有活桥且 isAlive()
        Note over S,B: 路径：复用（最快，零开销）
        Note over B: 桥还在内存里，上下文完整
    else 有条目但桥死了
        S->>B: 旧桥.destroy()
        S->>S: 删除旧条目
        S->>F: 工厂(sessionId="abc")
        F->>B: new Bridge + start()
        F-->>S: 返回新桥
        S->>B: bridge.loadSession("abc")
        Note over B: 从磁盘加载历史
        B-->>S: sessionId（成功）
    else 没有条目（新对话但带 id）
        S->>F: 工厂(sessionId="abc")
        F->>B: new Bridge + start()
        F-->>S: 返回新桥
        S->>B: bridge.loadSession("abc")
        Note over B: 从磁盘加载历史
        alt 加载成功
            B-->>S: sessionId
        else 加载失败 ⚠
            B-->>S: 抛错
            Note over S: 不降级到 createSession！
            S-->>CP: SSE error + session.ended
        end
    end

    S-->>CP: SSE session.started
    Note over S: 继续：注册 handler → prompt → turn
```

**路径 B：无 session_id（全新对话）**

```mermaid
sequenceDiagram
    participant CP as cp
    participant S as acp-server
    participant F as 工厂函数
    participant B as Bridge

    CP->>S: POST /chat {message}
    Note over CP: session_id 缺席或 null

    S->>S: 草稿 UUID = randomUUID()
    Note over S: 在桥存在之前就铸造

    S->>F: 工厂(sessionId=草稿UUID)
    F->>B: new Bridge + start()
    F-->>S: 返回新桥

    S->>B: bridge.createSession()
    Note over B: 全新对话，无历史
    B-->>S: 返回 core 的 sessionId
    Note over S: 可能采纳草稿 UUID，也可能自铸

    S-->>CP: SSE session.started(session_id)
    Note over CP: cp 从这里拿到 session_id，
    后续消息都带上它

    Note over S: 继续：注册 handler → prompt → turn
```

三条路径的含义：
- **createSession**（无 session_id）：全新对话，无历史上下文
- **loadSession**（有 session_id、无活桥）：恢复旧对话——bridge 从磁盘加载持久化的历史
  - **失败必须抛错**，不能悄悄落到 createSession（否则用户消息落在旧 session、agent 回复落在新 session，对话被劈成两半）
- **复用**（有 session_id、有活桥）：桥还活着，上下文在内存里，直接用

工厂是 agent 的 index.ts 注册的（`setBridgeFactory`），它知道怎么构造 DshBridge/PiBridge。

### 第 3 步：楼注册事件回调

```ts
const handler: AcpSessionHandler = {
    onUpdate(update) {
        // 翻译 ACP 事件 → UniversalEvent → 写进 SSE 流
        for (const evt of translator.translateUpdate(update)) {
            sink.write("message", JSON.stringify(evt))
        }
    },
    onPermissionRequest(req) {
        return { outcome: { outcome: "selected", optionId: "allow-once" } }  // 自动允许
    },
}
bridge.registerHandler(sessionId, handler)
```

从这一刻起，core 产生的每个事件都会流经这个回调，被翻译后写进 SSE。

### 第 4 步：楼让桥执行这个 turn

```ts
turns.enterTurn(sessionId)     // busy 计数 +1（并发守护）
try {
    result = await bridge.prompt(sessionId, "帮我写个排序函数")
    //                                         ↑
    //  这行代码执行的期间，agent 内部：
    //  1. 调 LLM 生成回复
    //  2. LLM 说"我要用 git diff" → 触发 onUpdate(tool_call)
    //  3. 执行工具 → 触发 onUpdate(tool_call_update)
    //  4. 继续生成文字 → 触发 onUpdate(agent_message_chunk) × N
    //  5. 最终说完了 → prompt() 的 Promise resolve
} finally {
    turns.exitTurn(sessionId)  // busy 计数 -1
}
```

**prompt() 阻塞期间，事件已经在流了**——onUpdate 回调被 core 反复触发，每次都经过翻译器变成 SSE 事件推给 cp。

### 第 5 步：事件翻译（universal-events.ts 的战场）

```
core 上报的 ACP 事件                翻译后的 SSE 事件
─────────────────────              ─────────────────────
agent_message_chunk("好")    →     item.started(item_1, text)
                                   item.delta(item_1, "好")
agent_message_chunk("的，")  →     item.delta(item_1, "的，")
tool_call(git diff)          →     item.completed(item_1)
                                   item.started(item_2, tool_call)
tool_call_update(completed)  →     item.updated(item_2, completed)
agent_message_chunk("结果")  →     item.started(item_3, text)
                                   item.delta(item_3, "结果")
(prompt resolve)             →     item.completed(item_3)
                                   session.ended(completed, stats)
```

翻译器是**有状态的**：它追踪"当前开着的 item 是谁"，保证 started 永远先于 delta、completed 收尾。turn 结束时 `finalize()` 补上漏掉的 completed。

### 第 6 步：SSE 写出（sink 机制）

```
sink.write("message", JSON.stringify(event))
    │
    ├── 正常状态：chatWriter → 直接写进 Hono 的 SSE 流 → cp 收到
    │
    ├── 客户端断线：switchToBufferMode → 事件攒进 sink.buffer
    │                                        ↓
    │              POST /sessions/abc/reconnect（客户端回来了）
    │              冲刷 buffer → 接新流 → 继续写
    │
    └── 15 秒没写任何东西：写一行注释帧 ":\n\n" 保活
                            （防中间层掐 TCP，cp 看不见注释行）
```

sink 是一个**可换头的插座**——`sink.write` 字段可以被替换（chatWriter → bufferMode → reconnectWriter），事件流不中断。

### 第 7 步：turn 收尾

```ts
// 正常结束：
translator.finalize()                    // 关闭未完成的 item
translator.buildStats(result)            // 汇总 turn 统计
sink.write(session.ended)               // 告诉 cp "完了"

// 异常结束（中断 / 预算超限 / 桥崩溃）：
catch (err) {
    if (是强制中断)  → session.ended(interrupted)
    if (预算超限)    → error + session.ended(error)
    else            → error + session.ended(error)
}

// 清理：
bridge.unregisterHandler(sessionId)
sink 处置（活着→删除，断了→保留等 reconnect）
排空延迟销毁（如果 reload/逐出在 turn 中途标记了这个桥）
```

## 治理三件套（守护这栋楼不塌）

### TurnTracker：busy 计数 + 代数

```
busyTurns: Map<sessionId, 引用计数>
  · enterTurn +1, exitTurn -1, 归零清理
  · 用途：桥销毁/重载前检查——忙碌中的桥不能拆
  · 并发 turn 可共享一个桥（页面刷新开新 turn，旧 turn 还在排空）

latestTurn: Map<sessionId, 全局递增号码>
  · 每个 turn 开始时发号（++counter）
  · 用途：中断宽限定时器拿着旧号码回来时，
    检查 isCurrentTurn(sid, 号码) —— 不是最新就闭嘴
  · 自愈：下一个 enterTurn 会覆盖旧号码
```

### BridgeMgr：桥缓存 + LRU 逐出

```
sessionBridges: Map<sessionId, AgentBridge>
  · 1 桥 : 1 会话
  · 每个桥子进程占 ~127 MB；容器 2 GiB 上限 → ~15 个会话就满
  · 定期清扫：TTL 超时逐出、超上限逐最旧
  · 忙碌的桥进 pendingDestroy，等 turn 结束再拆
```

### InterruptCoordinator：cancel + 宽限 + 强拆

```
interruptTurn(sessionId)
  1. bridge.cancel(sessionId)       ← 请求 core 停下
  2. 等 15 秒（INTERRUPT_GRACE_MS）
  3. core 没回应？→ forceEndTurn:
     a. isCurrentTurn 检查（代数守护：别杀新 turn）
     b. destroyBridge               ← 强拆
     c. forcedInterrupts.add        ← 让 /chat 报 interrupted 不报 error
```

## 12 个路由总表

| 路由 | 谁调 | 干什么 | 阶段 1 |
|---|---|---|---|
| `GET /health` | cp 冷启动探活 | 200=就绪 / 503=core 未接入 | **必须** |
| `GET /info` | cp | 自报家门（类型/模型/能力） | **必须** |
| `POST /chat` | cp | **主力**：一个 turn 的完整生命周期（SSE 回复） | **必须** |
| `POST /sessions/:id/interrupt` | cp 停止按钮 | 中断正在跑的 turn | **必须** |
| `POST /sessions/:id/reconnect` | cp 断线重连 | 冲刷 buffer + 接续 SSE | 可延后 |
| `POST /reload-config` | cp 改配置后 | 热更新 + 销毁桥让下次用新 env | 可延后 |
| `GET .../pending-question` | — | 存根（ACP 用 permissions） | 跳过 |
| `POST .../respond` | — | 存根 | 跳过 |
| `GET /terminal/ws` | 浏览器终端 | 代理到 ttyd | 跳过 |
| `ALL /files/*` | 文件面板 | 代理到 dufs :8000 | 跳过 |
| `ALL /afs-files/*` | 共享目录面板 | 代理到 dufs :8001 | 跳过 |
| `GET /local/reset` | 重置按钮 | 清空工作区（保留 keepFiles） | 跳过 |

## 为什么需要 universal-events（不是直接透传 ACP 事件）

```
ACP SessionUpdate（SDK 的类型）           UniversalEvent（平台的类型）
─────────────────────────               ─────────────────────────
为 Zed 编辑器设计                        为 cp / web 前端设计
没有 session 开始/结束事件                 有 session.started / session.ended
没有 error 事件                          有 error
没有 item 概念（碎片流）                   有 item 生命周期（started/delta/completed）
没有 turn 汇总                           有 buildStats（工具数/token数）
有编辑器专属概念（plan/mode/commands）      没有（cp 不需要）
                                          ↑
                                    ACP 是外部草案协议——
                                    把 cp 焊死在它上面 = 防腐层缺失
```

**翻译器是防腐层（anti-corruption layer）**：ACP 怎么变只改这一个文件；cp/web 那边一个字不动。

## 启动顺序（为什么 setBridgeFactory 是 setter 不是 config）

```mermaid
sequenceDiagram
    participant Pod as Pod 启动
    participant S as acp-server
    participant F as 工厂函数
    participant C as Core

    Pod->>S: ① createAcpAgentApp(config)
    Note over S: /health → 503（工厂未注册）
    Note over S: HTTP 开始监听

    Pod->>Pod: ② loadConfig()（异步）
    Pod->>Pod: ③ loadSkills()（异步）
    Pod->>Pod: ④ loadCredentials()（异步）

    Pod->>S: ⑤ setBridgeFactory(factory)
    Note over S: /health → 200
    Note over F: 工厂已注册，但尚未执行
    Note over S: 此后每次新 session 到来时：<br/>S->>F: 调用工厂(sessionId)<br/>F->>C: new DshBridge / PiBridge
    Note over C: 每次调用产出新桥，<br/>旧桥 10 分钟闲置被逐出
```

```ts
// index.ts 的执行流（全部同步顺序，只跑一次）：
const { app, setBridgeFactory } = createAcpAgentApp({...})  // 造楼
await loadConfig()      // 从 cp 拉配置
await loadSkills()      // 拉技能
await loadCredentials() // 拉凭证

setBridgeFactory(async (sessionId) => {
    // 这个闭包不是现在执行的！
    // 它被 server 存起来，以后每次 /chat 需要新桥时才被调用
    // 可能调 1 次，可能调 100 次，sessionId 每次不同
    return new DshBridge({ sessionId, ... })
})

serve({ fetch: app.fetch, port: 3001 })  // 开门营业
// index.ts 到这里就执行完了
// 之后一切都由 server 的事件循环驱动
```

**为什么工厂不放在 config 里？** 因为工厂闭包依赖 ②③④ 的结果，但楼必须先起（cp 需要在加载期间就探到 pod 存活）。`set` 是 core 宣告"我准备好了"的信号，时机由 core 自己定。

## 常见问答

### Q1: 一个 server 服务多少 session？

**一个 acp-server 进程服务一个 pod 里的所有 session。** 它是常驻进程，不是每个对话起一个。

三层的生死周期：

| 层 | 数量 | 什么时候生 | 什么时候死 |
|---|---|---|---|
| **acp-server 进程** | 1 个/pod | pod 启动时 | pod 销毁时 |
| **Bridge** | 每个活跃 session 一个 | /chat 发现没有活桥时 | 10 分钟闲置被 LRU 逐出 |
| **SessionSink** | 每个 turn 一个 | /chat 开始时 | turn 结束 |

掉线影响的不是 server，是 bridge 的 LRU 计时器。下次发消息（同一 session_id），server 调工厂造新桥，loadSession 从磁盘恢复上下文。

### Q2: 支持多种 core（dsh + pi）是一个 server 还是两个？

**一个 pod 一种 core，不混。** 每个 agent 的 index.ts 写死了自己的 boot 流程和桥工厂。两种 core 用不同的容器镜像（依赖可能冲突）、不同的资源特征。

要同时服务 pi 和 dsh 用户？开两个 workspace、两个 pod。共享的骨架代码（acp-server、TurnTracker 等）住在 internal/acp-adapter 共享包里，每个 agent 的 index.ts 把它拿过来注入自己的桥工厂。

### Q3: 负载均衡时多个 pod，怎么保证同一 session 路由到同一 pod？

**不用 Load Balancer，用 DNS 点名 + 数据库绑定。**

1. sessions 表有 replica_ordinal 列，第一次 turn 落在哪个副本就记下来
2. auto-scaling workspace 用 headless Service（不是 ClusterIP），每个 StatefulSet pod 有稳定 DNS 名
3. cp 的 pickReplicaForTurn 查表：有绑定→精确路由到那个副本；无绑定（新 session）→挑一个就绪的并绑定

```
用户发消息（session "abc"）
  → cp 查 sessions 表 → replica_ordinal = 1
  → DNS: replica-1.my-agent-svc.nap.svc:3001/chat（直达，不经 LB）
  → replica-1 的 BridgeMgr 有 "abc" 的活桥 → 复用 ✓
```

这就是第 4 课 StatefulSet 要稳定身份、第 5 课不用 VIP 轮询的完整落地。

### Q4: 缩容时 pod 被拆了，session 怎么办？

**丢的只是内存缓存（bridge），对话数据在 PVC 上不动。**

```
缩容前：5 副本，session "abc" 绑在 replica-3
缩容后：2 副本（replica-0, 1）

用户回来发消息：
  cp: 查表 → replica_ordinal = 3 → 副本不存在
  cp: 重绑到 replica-0，更新数据库
  → POST replica-0:3001/chat
  → replica-0 没有活桥 → 工厂造新桥（~1-2秒）
  → bridge.loadSession("abc") 从 PVC 恢复上下文
  → 接着聊 ✓
```

关键：**PVC 是 RWX 共享的**——所有副本挂同一块卷，任何副本都能 loadSession。bridge 只是内存里的快车道，丢了走磁盘慢道（慢 1-2 秒但功能完整）。

### Q5: SDK 已经有事件类型了，为什么还要 universal-events？

**SDK 的 SessionUpdate 是“桥到骨架”的内部语言；UniversalEvent 是“骨架到 cp/web”的外部格式。** 两种消费者需要不同形状：

| | ACP SessionUpdate（SDK 的） | UniversalEvent（平台的） |
|---|---|---|
| 为谁设计 | Zed 编辑器 | cp / web 前端 |
| session 开始/结束 | 没有 | 有 |
| error 事件 | 没有 | 有 |
| item 生命周期 | 没有（碎片流） | 有（started/delta/completed） |
| turn 汇总 | 没有 | 有（stats） |

翻译器是**防腐层**：ACP 怎么变只改这一个文件；cp/web 那边一个字不动。

### Q6: 为什么 setBridgeFactory 是 setter 而不是 config 参数？

**`load*` 是骨架说"给我数据"（时机由骨架定）；`set` 是 core 说"我准备好了"（时机由 core 定）。** 方向相反，所以 API 形状相反。

具体：工厂闭包依赖 loadConfig/loadSkills/loadCredentials 的结果，但 server 必须先启动（cp 需要在加载期间就探到 pod 存活）。如果工厂在 config 里，就得等全部异步加载完才能建 app——鸡蛋问题。

### Q7: turnCounter 一直变大没问题吗？

没问题。JS 双精度浮点精确整数到 2^53（约 9×10^15），每天 10 万个 turn 也要 2.5 亿年才溢出。而且它只做等值比较（isCurrentTurn），不做算术，安全。

内存也不涨：turnCounter 本身是 8 字节变量；latestTurn Map 只存活跃 session 的条目，exitTurn 归零时清理，和历史上跑过多少 turn 无关。
