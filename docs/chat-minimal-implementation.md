# /chat 最小实现清单

> 目标：`curl -N localhost:3001/chat -d '{"message":"你好"}'` 收到 SSE 流。
> 前提：acp-bridge.ts（契约）和 types.ts（ChatRequest）已就位。

## 依赖链（从请求到响应）

```
curl POST /chat {"message":"你好"}
  │
  ↓ Hono 路由
  │
  ↓ 解析 body → message + session_id
  │
  ↓ 桥查找/创建（Map 查一下，没有就调工厂）
  │
  ↓ streamSSE 开始（SSE 流打开）
  │
  ↓ 发 session.started
  │
  ↓ 注册 handler（onUpdate 回调 → 翻译 → 写 SSE）
  │
  ↓ bridge.prompt(sessionId, "你好")     ← 阻塞期间事件持续流经 onUpdate
  │
  ↓ prompt resolve（turn 结束）
  │
  ↓ 发 session.ended
  │
  ↓ SSE 流关闭
```

## 需要写的东西（4 个文件，~160 行）

### ① acp-server.ts 的骨架 + /chat 路由（~80 行）

```ts
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { streamSSE } from "hono/streaming";
import { randomUUID } from "node:crypto";
import type { AgentBridge, AcpSessionHandler } from "./acp-bridge.js";
import { AcpEventTranslator } from "./universal-events.js";
import type { ChatRequest } from "./types.js";

// ── 配置（最小版）──
interface MinimalConfig {
    agentType: string;
    workspaceDir: string;
}

// ── 桥缓存（最小版：一个 Map，不做 LRU）──
const sessionBridges = new Map<string, AgentBridge>();
let bridgeFactory: ((sessionId: string) => Promise<AgentBridge>) | null = null;

export function setBridgeFactory(factory: typeof bridgeFactory) {
    bridgeFactory = factory;
}

export function createMinimalApp(config: MinimalConfig) {
    const app = new Hono();

    // ── /health（5 行）──
    app.get("/health", (c) => {
        return bridgeFactory
            ? c.json({ status: "ok" })
            : c.json({ status: "error", reason: "no bridge factory" }, 503);
    });

    // ── /chat（核心，~60 行）──
    app.post("/chat", async (c) => {
        const body = await c.req.json<ChatRequest>();
        const { message, session_id: sessionId } = body;

        if (!message) {
            return c.json({ error: "Message is required" }, 400);
        }
        if (!bridgeFactory) {
            return c.json({ error: "Bridge factory not set" }, 503);
        }

        return streamSSE(c, async (stream) => {
            // 1. 获取或创建桥
            let bridge: AgentBridge;
            let sid: string;

            if (sessionId && sessionBridges.has(sessionId)) {
                bridge = sessionBridges.get(sessionId)!;
                sid = sessionId;
            } else if (sessionId) {
                bridge = await bridgeFactory(sessionId);
                await bridge.loadSession(sessionId);  // 失败会抛错
                sessionBridges.set(sessionId, bridge);
                sid = sessionId;
            } else {
                sid = randomUUID();
                bridge = await bridgeFactory(sid);
                await bridge.createSession();
                sessionBridges.set(sid, bridge);
            }

            // 2. 翻译器 + SSE 写出函数
            const translator = new AcpEventTranslator(sid);
            const writeEvent = async (event: object) => {
                await stream.writeSSE({
                    event: "message",
                    data: JSON.stringify(event),
                });
            };

            // 3. 发 session.started
            await writeEvent(translator.sessionStarted(sid));

            // 4. 注册事件回调
            const handler: AcpSessionHandler = {
                onUpdate(update) {
                    for (const evt of translator.translateUpdate(update)) {
                        // 不 await——fire-and-forget，保持流式
                        writeEvent(evt);
                    }
                },
                async onPermissionRequest(req) {
                    return {
                        outcome: {
                            outcome: "selected" as const,
                            optionId: req.options?.[0]?.optionId ?? "allow-once",
                        },
                    };
                },
            };
            bridge.registerHandler(sid, handler);

            // 5. 执行 turn（阻塞直到 agent 完成）
            try {
                const result = await bridge.prompt(sid, message);

                // 6. 收尾
                for (const evt of translator.finalize()) {
                    await writeEvent(evt);
                }
                const reason = result.stopReason === "cancelled" ? "interrupted" : "completed";
                await writeEvent(translator.sessionEnded(reason));
            } catch (err: any) {
                await writeEvent(translator.error(err.message ?? String(err)));
                await writeEvent(translator.sessionEnded("error"));
            } finally {
                bridge.unregisterHandler(sid);
            }
        });
    });

    return app;
}

// ── 启动入口（agents/pi/src/index.ts 里调）──
// const app = createMinimalApp({ agentType: "pi", workspaceDir: "./workspace" });
// setBridgeFactory(async (sid) => { return new EchoBridge(); });
// serve({ fetch: app.fetch, port: 3001 });
```

### ② universal-events.ts 最小版（~50 行）

```ts
import type { PromptResponse, SessionUpdate } from "@agentclientprotocol/sdk";

export class AcpEventTranslator {
    private itemCount = 0;

    constructor(private sessionId: string) {}

    sessionStarted(sid: string) {
        return { type: "session.started" as const, session_id: sid };
    }

    sessionEnded(reason: string) {
        return { type: "session.ended" as const, session_id: this.sessionId, reason };
    }

    error(message: string) {
        return { type: "error" as const, session_id: this.sessionId, message };
    }

    translateUpdate(update: SessionUpdate): Array<Record<string, unknown>> {
        const events: Array<Record<string, unknown>> = [];
        switch (update.sessionUpdate) {
            case "agent_message_chunk": {
                const text = update.content.type === "text" ? update.content.text : "";
                if (this.itemCount === 0) {
                    this.itemCount++;
                    events.push({
                        type: "item.started",
                        session_id: this.sessionId,
                        item_id: `item_${this.itemCount}`,
                        item_type: "text",
                    });
                }
                events.push({
                    type: "item.delta",
                    session_id: this.sessionId,
                    item_id: `item_${this.itemCount}`,
                    delta: text,
                });
                break;
            }
            // 其他变体暂时忽略
            default:
                break;
        }
        return events;
    }

    finalize(): Array<Record<string, unknown>> {
        if (this.itemCount > 0) {
            return [{
                type: "item.completed",
                session_id: this.sessionId,
                item_id: `item_${this.itemCount}`,
            }];
        }
        return [];
    }
}
```

### ③ EchoBridge（测试桥，~30 行）

```ts
import type {
    AgentBridge, AcpSessionHandler, SessionOptions,
} from "@agent-hub/acp-adapter";
import type { PromptResponse } from "@agentclientprotocol/sdk";

export class EchoBridge implements AgentBridge {
    private handlers = new Map<string, AcpSessionHandler>();

    async start() {}

    async createSession(opts?: SessionOptions): Promise<string> {
        return `echo-${Date.now()}`;
    }

    async loadSession(sessionId: string, opts?: SessionOptions): Promise<string> {
        return sessionId; // echo 不做持久化，直接返回
    }

    registerHandler(sessionId: string, handler: AcpSessionHandler) {
        this.handlers.set(sessionId, handler);
    }

    unregisterHandler(sessionId: string) {
        this.handlers.delete(sessionId);
    }

    async waitForMcpReady() {}

    async prompt(sessionId: string, text: string): Promise<PromptResponse> {
        const handler = this.handlers.get(sessionId);

        // 模拟流式回复：把用户消息拆成碎片回传
        if (handler) {
            for (const chunk of text.split("")) {
                handler.onUpdate({
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: chunk },
                } as any);
            }
        }

        return { stopReason: "end_turn" };
    }

    async cancel(sessionId: string) {}

    isAlive(): boolean { return true; }

    destroy() {
        this.handlers.clear();
    }
}
```

### ④ agents/pi/src/index.ts（启动入口，~15 行）

```ts
import { serve } from "@hono/node-server";
import { createMinimalApp, setBridgeFactory } from "@agent-hub/acp-adapter";
import { EchoBridge } from "./echo-bridge.js";

const app = createMinimalApp({ agentType: "pi", workspaceDir: "./workspace" });

setBridgeFactory(async () => {
    const bridge = new EchoBridge();
    await bridge.start();
    return bridge;
});

serve({ fetch: app.fetch, port: 3001 }, (info) => {
    console.log(`agent-pi listening on :${info.port}`);
});
```

## 验收命令

```bash
# ① 启动
cd agent-hub/agents/pi
pnpm dev   # 或 tsx watch src/index.ts

# ② 健康检查
curl localhost:3001/health
# {"status":"ok"}

# ③ 第一条消息（新 session）
curl -N localhost:3001/chat -d '{"message":"你好ACP"}'
# 预期 SSE 流：
# data: {"type":"session.started","session_id":"xxx"}
# data: {"type":"item.started",...}
# data: {"type":"item.delta","delta":"你"}
# data: {"type":"item.delta","delta":"好"}
# ...（逐字 echo）
# data: {"type":"item.completed",...}
# data: {"type":"session.ended","reason":"completed"}

# ④ 第二条消息（带 session_id，测试复用）
curl -N localhost:3001/chat -d '{"message":"再来一句","session_id":"xxx"}'
# 预期：不创建新桥（复用），正常回复
```

## 本版明确不做的

| 功能 | 状态 | 什么时候加 |
|---|---|---|
| LRU 逐出 | ✗ | 多 session 场景出现时 |
| busy 计数（并发互斥） | ✗ | 并发测试时 |
| 中断（/interrupt） | ✗ | 接入真 core 后 |
| 断线重连（/reconnect） | ✗ | cp 存在后 |
| 毒桥重建 | ✗ | 接入真 core 后 |
| SSE 心跳 | ✗ | 长工具调用出现时 |
| 步数预算 | ✗ | cp 下发 maxSteps 后 |
| /reload-config | ✗ | cp 存在后 |
| 文件/终端代理 | ✗ | dufs/ttyd 进 pod 后 |
