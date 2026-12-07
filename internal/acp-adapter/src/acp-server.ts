/**
 * acp-adapter 的服务器骨架。
 *
 * 提供 /chat（SSE 流式对话）、/health、/interrupt、/info 端点，
 * 通过 AgentBridge 契约驱动具体的 agent core（pi）。
 *
 * 对照 NAP 的 acp-server.ts（986 行）：保留核心的 sink/心跳/事件流，
 * 砍掉 LRU 逐出、pendingDestroy、毒桥重建、/reconnect——这些是
 * 生产治理层，等基础链路跑通后再补。
 */

import { createNodeWebSocket } from "@hono/node-ws";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { streamSSE } from "hono/streaming";
import type { PromptResponse } from "@agentclientprotocol/sdk";
import type { ChatRequest } from "./types.js";
import type { AgentBridge, AcpSessionHandler, SessionOptions } from "./acp-bridge.js";
import { AcpEventTranslator } from "./universal-events.js";

// ── 配置 ──

export interface AcpAgentServerConfig {
    agentType: string;
    workspaceDir: string;
}

// ── Sink（SSE 连接管理）──

interface SessionSink {
    write: (event: string, data: string) => Promise<void>;
    buffer: Array<{ event: string; data: string }>;
    disconnected: boolean;
    doneResolve: () => void;
    donePromise: Promise<void>;
}

/** 断线时切换到缓冲模式（事件攒进 buffer，等重连时 flush）。 */
function switchToBufferMode(sink: SessionSink): void {
    if (sink.disconnected) return;
    sink.disconnected = true;
    const pending = sink.buffer;
    sink.write = async (event, data) => {
        pending.push({ event, data });
    };
}

// ── 服务器工厂 ──

export function createAcpAgentApp(config: AcpAgentServerConfig) {
    const app = new Hono();
    const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });

    // bridge 工厂（由入口点通过 setBridgeFactory 注入）
    let bridgeFactory: ((sessionId: string) => Promise<AgentBridge>) | null = null;

    // 会话 → 活桥 的缓存（最小版：只增不减，dev 够用）
    const sessionBridges = new Map<string, AgentBridge>();

    // 进行中的 turn 的 sink（/interrupt 用）
    const activeSinks = new Map<string, SessionSink>();

    // ── 中间件 ──

    app.use("*", async (c, next) => {
        if (c.req.path === "/health") return next();
        const log = logger();
        return log(c, next);
    });

    app.use(
        "*",
        cors({
            origin: "*",
            allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
            allowHeaders: ["Content-Type"],
        }),
    );

    // ── 健康检查 ──

    app.get("/health", (c) => c.json({ ok: true }));

    // ── Agent 信息 ──

    app.get("/info", (c) => {
        return c.json({
            agent_type: config.agentType,
            capabilities: {
                system_prompt: false,
                mcp: false,
                skills: false,
                questions: false,
                reconnect: true,
                permissions: false,
                streaming_deltas: true,
            },
        });
    });

    // ── /chat：核心对话端点 ──

    app.post("/chat", async (c) => {
        const body = await c.req.json<ChatRequest>();
        const { message, session_id: sessionId } = body;
        if (!message) {
            return c.json({ error: "message is required" }, 400);
        }

        return streamSSE(c, async (stream) => {
            // ── SSE 连接管理（sink + 心跳 + 断线缓冲）──
            let doneResolve!: () => void;
            const donePromise = new Promise<void>((r) => {
                doneResolve = r;
            });

            let lastWriteAt = Date.now();
            const chatWriter = async (event: string, data: string) => {
                lastWriteAt = Date.now();
                await stream.writeSSE({ event, data });
            };
            const sink: SessionSink = {
                write: chatWriter,
                buffer: [],
                disconnected: false,
                doneResolve,
                donePromise,
            };

            const KEEPALIVE_MS = 15_000;
            const keepaliveTimer = setInterval(() => {
                if (sink.disconnected) return;
                if (Date.now() - lastWriteAt < KEEPALIVE_MS) return;
                stream.write(":\n\n").catch(() => {});
                lastWriteAt = Date.now();
            }, KEEPALIVE_MS);

            c.req.raw.signal.addEventListener("abort", () => {
                switchToBufferMode(sink);
                clearInterval(keepaliveTimer);
            });

            const chatStart = Date.now();
            let currentSessionId: string | undefined;
            let currentBridge: AgentBridge | undefined;

            try {
                // ── 会话解析（两分支：复用 / 新建）──
                const sessionOpts: SessionOptions = {
                    cwd: config.workspaceDir,
                };

                if (sessionId && sessionBridges.has(sessionId)) {
                    const existing = sessionBridges.get(sessionId)!;
                    if (existing.isAlive()) {
                        currentBridge = existing;
                        currentSessionId = sessionId;
                        console.log(`[agent] Reusing bridge session=${sessionId}`);
                    }
                }

                if (!currentBridge) {
                    if (!bridgeFactory) {
                        throw new Error("Bridge factory not configured (call setBridgeFactory)");
                    }
                    const newId = sessionId ?? crypto.randomUUID();
                    const newBridge = await bridgeFactory(newId);
                    await newBridge.start();
                    if (sessionId) {
                        currentSessionId = await newBridge.loadSession(sessionId, sessionOpts);
                    } else {
                        currentSessionId = await newBridge.createSession(sessionOpts);
                    }
                    if (!currentSessionId) currentSessionId = newId;
                    currentBridge = newBridge;
                    sessionBridges.set(currentSessionId!, newBridge);
                    console.log(
                        `[agent] Bridge created session=${currentSessionId} elapsed=${Date.now() - chatStart}ms`,
                    );
                }

                activeSinks.set(currentSessionId!, sink);

                // ── 事件翻译器 + handler 注册 ──
                const translator = new AcpEventTranslator(currentSessionId!);
                let turnProducedOutput = false;

                const sessionHandler: AcpSessionHandler = {
                    onUpdate: (update) => {
                        const events = translator.translateUpdate(update);
                        if (events.length > 0) turnProducedOutput = true;
                        for (const evt of events) {
                            sink.write("message", JSON.stringify(evt)).catch(() => {});
                        }
                    },
                    onPermissionRequest: async (params) => {
                        // 最小版：自动批准第一个选项
                        const optionId = params.options?.[0]?.optionId ?? "allow-once";
                        return { outcome: { outcome: "selected", optionId } };
                    },
                };
                currentBridge.registerHandler(currentSessionId!, sessionHandler);

                // ── 发射 session.started ──
                await sink.write(
                    "message",
                    JSON.stringify(translator.sessionStarted(currentSessionId!)),
                );

                // ── 执行 turn ──
                const promptStart = Date.now();
                const result: PromptResponse = await currentBridge.prompt(
                    currentSessionId!,
                    message,
                    body.images,
                );
                console.log(
                    `[agent] Turn done session=${currentSessionId} stop=${result.stopReason} elapsed=${Date.now() - promptStart}ms`,
                );

                // ── 收尾：finalize 残留 item + 统计 + session.ended ──
                for (const evt of translator.finalize()) {
                    await sink.write("message", JSON.stringify(evt));
                }
                const stats = translator.buildStats(result);
                const reason =
                    result.stopReason === "cancelled" ? "interrupted" : "completed";
                await sink.write(
                    "message",
                    JSON.stringify(translator.sessionEnded(reason, stats)),
                );
            } catch (err: unknown) {
                // ── 错误处理：发 error + session.ended('error') ──
                const e = err as { message?: string };
                const msg = e?.message ?? String(err);
                console.error(`[agent] Chat error session=${currentSessionId}:`, msg);

                // finalize 翻译器可能残留的 item（部分输出）
                try {
                    const translator = new AcpEventTranslator(currentSessionId);
                    for (const evt of translator.finalize()) {
                        await sink.write("message", JSON.stringify(evt));
                    }
                } catch {
                    // finalize 失败不阻塞错误上报
                }

                await sink.write("message", JSON.stringify({ type: "error", message: msg, session_id: currentSessionId }));
                await sink.write(
                    "message",
                    JSON.stringify({ type: "session.ended", reason: "error", session_id: currentSessionId }),
                );
            } finally {
                // ── 清理：摘 handler、处置 sink、停心跳、解锁 ──
                if (currentSessionId) {
                    currentBridge?.unregisterHandler(currentSessionId);
                    const s = activeSinks.get(currentSessionId);
                    if (s === sink) {
                        if (s.disconnected) {
                            console.log(
                                `[agent] Turn done but CP disconnected, keeping sink session=${currentSessionId}`,
                            );
                        } else {
                            activeSinks.delete(currentSessionId);
                        }
                    }
                }
                clearInterval(keepaliveTimer);
                doneResolve();
            }
        });
    });

    // ── /interrupt：取消进行中的 turn ──

    app.post("/interrupt", async (c) => {
        const body = (await c.req.json<{ session_id?: string }>().catch(() => ({}))) as {
            session_id?: string;
        };
        const sid = body?.session_id;
        if (!sid) return c.json({ error: "session_id is required" }, 400);

        const bridge = sessionBridges.get(sid);
        if (!bridge) return c.json({ error: "no active session" }, 404);

        await bridge.cancel(sid);
        return c.json({ success: true });
    });

    // ── /reconnect：取回断线期间缓冲的事件 ──

    app.post("/reconnect", async (c) => {
        const body = (await c.req.json<{ session_id?: string }>().catch(() => ({}))) as {
            session_id?: string;
        };
        const sid = body?.session_id;
        if (!sid) return c.json({ error: "session_id is required" }, 400);

        const sink = activeSinks.get(sid);
        if (!sink || !sink.disconnected) {
            return c.json({ events: [] });
        }

        // 把缓冲的事件一次性返回（最小版的 reconnect：非流式）
        const events = sink.buffer.splice(0);
        return c.json({ events });
    });

    // ── 导出 ──

    return {
        app,
        injectWebSocket,
        setBridgeFactory: (factory: (sessionId: string) => Promise<AgentBridge>) => {
            bridgeFactory = factory;
        },
        getLiveBridgeCount: () => sessionBridges.size,
    };
}
