# Bridge 与 Pod 生命周期：从创建到销毁

> 回答一个核心问题：**bridge 和 pod 各自什么时候生、什么时候死、数据存在哪、丢了怎么办**。
> 读完后你应该能回答：为什么 bridge 被称为"内存里的快车道"、PVC 是什么角色、缩容/扩容/断线各丢什么。

## 三层结构总览

```
Pod（容器）— 1 个 per workspace
  └── acp-server 进程 — 1 个 per pod ★ 楼（常驻）
        ├── Bridge #1 — session "aaa" ← 房间（按需创建/逐出）
        ├── Bridge #2 — session "bbb"
        └── ...最多 10 个（BRIDGE_MAX_COUNT）
              每个 bridge 持有一个对话的完整上下文（内存中）
```

| 层 | 数量 | 什么时候生 | 什么时候死 | 数据在哪 |
|---|---|---|---|---|
| **Pod** | 1/workspace | workspace 创建 / 缩到零后唤醒 | workspace 删除 / 缩到零 | PVC 独立于 pod |
| **acp-server** | 1/pod | pod 启动时 | pod 销毁时 | 无状态（状态在下面两层） |
| **Bridge** | 1/活跃 session | /chat 发现没有活桥 | 10 分钟闲置 LRU 逐出 / 中断强拆 / reload | 内存上下文 + PVC 持久化 |
| **SessionSink** | 1/turn | /chat 开始 | turn 结束（或 reconnect 冲刷完） | 无（纯管道） |

## Bridge 的完整一生

### 出生：三条路径

```mermaid
sequenceDiagram
    participant CP as cp
    participant S as acp-server
    participant F as 工厂函数
    participant B as Bridge

    CP->>S: POST /chat

    alt 有 session_id 且有活桥
        Note over S,B: 复用（零开销，最快路径）
        Note over B: 桥在内存，上下文完整
    else 有 session_id 但无活桥
        S->>F: 工厂(sessionId)
        F->>B: new Bridge + start()
        S->>B: loadSession(id)
        Note over B: 从 PVC 读取持久化上下文
        B-->>S: 恢复成功（~1-2 秒）
    else 无 session_id（新对话）
        S->>F: 工厂(草稿UUID)
        F->>B: new Bridge + start()
        S->>B: createSession()
        B-->>S: 新 sessionId
    end

    S-->>CP: SSE session.started
    Note over S: 继续：注册 handler → prompt → turn
```

### 活着：干活期间

```
bridge.prompt(sessionId, "写个排序函数")
  │
  │ prompt() 阻塞期间，事件持续流经 onUpdate 回调：
  │   agent_message_chunk → 翻译 → item.delta → SSE → cp
  │   tool_call           → 翻译 → item.started → SSE
  │   tool_call_update    → 翻译 → item.updated → SSE
  │
  │ 每次事件都 touchBridge(sessionId) 刷新 LRU 计时器
  │
  └── prompt() resolve → 返回 { stopReason: "end_turn" }
```

### 死亡：四种方式

| 死法 | 触发条件 | 过程 | 数据影响 |
|---|---|---|---|
| **LRU 逐出** | 10 分钟没活动（BRIDGE_IDLE_TTL_MS） | 定期清扫 → 销毁 → 内存释放 | PVC 数据不动，下次 loadSession 恢复 |
| **超上限逐出** | 活跃桥 > 10 个（BRIDGE_MAX_COUNT） | 逐出最旧的非忙碌桥 | 同上 |
| **中断强拆** | interrupt 后 15 秒无响应 | forceEndTurn → destroyBridge | 同上 |
| **Pod 销毁** | 缩容/重启/删除 workspace | 整个 pod 连同所有桥消失 | PVC 不动（缩容），或 PVC 一起删（删 workspace） |

### 死后复活

```
下次用户发消息（同一 session_id）
  → /chat → 没有 "abc" 的活桥
  → 工厂造新桥（~1-2 秒）
  → bridge.loadSession("abc") 从 PVC 恢复上下文
  → 接着聊，用户感知到 1-2 秒延迟，对话内容完整
```

## Pod 的完整一生

### 出生

```
workspace 创建
  → cp 写期望状态到 PG
  → env-runner 收敛：创建 Deployment（static）或 StatefulSet（auto-scaling）
  → Pod 起来 → 容器启动 → index.ts 执行
      → createAcpAgentApp（造楼，/health = 503）
      → loadConfig / loadSkills / loadCredentials（异步）
      → setBridgeFactory（注册工厂，/health = 200）
      → serve（开始监听）
  → kubelet 健康检查通过 → Pod Ready
  → cp 的 ensureWorkspaceRunning 探到 /health = 200
  → 可以接客了
```

### 活着

```
Pod 常驻运行（static 模式永远在，auto-scaling 随需求伸缩）
  → acp-server 处理所有路由
  → BridgeMgr 管理桥缓存（LRU、逐出、重建）
  → 定期清扫（60 秒一次 evictIdleBridges）
  → dufs 文件服务（:8000）、ttyd 终端（:7681）在旁边跑
```

### 死亡与复活

| 场景 | Pod | Bridge | PVC | 恢复方式 |
|---|---|---|---|---|
| bridge 闲置逐出 | 还在 | 死了 | 在 | 下次 loadSession（1-2 秒） |
| Pod 崩溃（OOM/panic） | 死了 | 死了 | 在 | kubelet 重启 pod → 冷启动 → loadSession |
| 缩容（副本减少） | 部分死 | 死了 | 在 | cp 重绑到剩余副本 → loadSession |
| 缩到零 | 全死 | 全死 | 在 | 冷启动（≤90 秒）→ 新 pod → loadSession |
| 删除 workspace | 死了 | 死了 | **删了** | 不可恢复（数据的唯一死亡点） |

## 缩容场景详细推演

```mermaid
sequenceDiagram
    participant U as 用户
    participant CP as cp
    participant AS as Autoscaler
    participant P3 as replica-3
    participant P0 as replica-0
    participant PVC as PVC（RWX 共享）

    Note over P3: session "abc" 的桥在这里

    U->>U: 停止活动（去吃饭了）

    AS->>AS: 检测：3 轮低负载（~45 秒）
    AS->>P3: 缩容：终止 replica-3
    P3->>PVC: agent 会话上下文已持久化（LLM 记忆的来源）✓
    Note over P3: messages 已由 cp 的 SSE 拦截器实时写入 PG
    Note over P3: PG 与 pod 生死无关，不受缩容影响
    P3--xP3: Pod 销毁

    Note over AS: 只剩 replica-0, 1

    U->>CP: 回来了，发消息（session "abc"）
    CP->>CP: 查表：replica_ordinal = 3
    CP->>CP: replica-3 不存在 → 重绑到 replica-0
    CP->>P0: POST /chat（session_id: "abc"）
    P0->>P0: 没有活桥 → 工厂造新桥（~1 秒）
    P0->>PVC: loadSession("abc")
    PVC-->>P0: 返回持久化上下文
    P0-->>CP: SSE 流（session.started → ... → session.ended）
    CP-->>U: 流式回复 ✓
```

## 扩容场景

```
其他用户开始活动 → 需求上升
  → autoscaler: active + queued turns > 当前容量
  → StatefulSet 扩容：replica-2, 3, 4 重新创建
  → 新 Pod 挂同一个 PVC（RWX 共享）
  → 就绪后可接新 session 或被 cp 分配
  → 已绑到其他副本的 session 不会自动迁移
     （除非那个副本又被缩掉）
```

## 会话亲和（Session Affinity）机制

**为什么需要**：如果 session "abc" 的消息被负载均衡轮询到不同副本，每个副本都要造桥 + loadSession（慢且浪费内存）。

**怎么解决**：三件套

```
1. sessions 表的 replica_ordinal 列
   → 第一次 turn 落在哪个副本就记下来
   → 后续 turn 精确路由到那个副本

2. Headless Service（不用 ClusterIP/VIP）
   → 每个 StatefulSet pod 有稳定 DNS 名
   → replica-0.svc / replica-1.svc / replica-2.svc
   → cp 按名字直达，不经轮询

3. cp 的 pickReplicaForTurn
   → 有绑定 → 精确路由
   → 无绑定（新 session）→ 挑就绪副本并绑定
   → 绑定副本不存在（缩容了）→ 重绑到可用副本
```

## 数据安全总结

### 两层持久化，存不同的东西

| | PostgreSQL | PVC（/workspace） |
|---|---|---|
| **存什么** | messages（聊天记录）、session 元数据（id、replica_ordinal、stats） | agent core 的会话上下文文件（LLM 的记忆） |
| **谁写的** | cp 的 SSE 拦截器（实时逐条入库） | agent core 自己（对话过程中写到 /workspace） |
| **谁消费** | web UI 显示历史、cp 重连展示 | bridge.loadSession() 恢复 LLM 上下文 |
| **丢了会怎样** | UI 看不到历史，但对话还能继续（agent 上下文在 PVC） | LLM 失忆，对话变全新开始 |

### 什么情况下丢数据

```
├── bridge 被逐出         → 不丢（PVC 上有 agent 上下文，PG 有 messages）
├── pod 崩溃              → 不丢（PVC 在，PG 在）
├── pod 缩容 / 缩到零     → 不丢（PVC 在，PG 在）
├── 所有副本全灭           → 不丢（PVC 在，PG 在）
└── 删除 workspace         → 丢（PVC 被删 + PG 同事务清除）
                              这是唯一死亡点
```

**一句话：bridge 是内存里的快车道（有它不用读磁盘）；PVC 是持久化的正身（所有副本共享、随便哪个都能读）；只有删 workspace 才是数据的终点。**
