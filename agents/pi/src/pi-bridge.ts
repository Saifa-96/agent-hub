/**
 * PiBridge：pi SDK 的 AgentBridge 实现。
 *
 * 职责：把 pi SDK 的原生事件（AgentSessionEvent）翻译成 ACP 的
 * SessionUpdate 方言，经 handler.onUpdate 上报给服务器骨架。
 * 服务器骨架（acp-server）和翻译器（universal-events）因此对
 * pi 无感知——所有 core 到达 acp-bridge 的契约层时已说同一种话。
 *
 * 事件对照表：
 *   pi                              → ACP SessionUpdate
 *   ─────────────────────────────────────────────────────
 *   message_update / text_delta     → agent_message_chunk
 *   message_update / thinking_delta → agent_thought_chunk
 *   tool_execution_start            → tool_call（status: in_progress）
 *   tool_execution_end              → tool_call_update（终态）
 *
 * 会话管理：内存 SessionManager（不持久化）——重启丢失历史。
 * 持久化到磁盘是后续里程碑（NAP 用 PVC + rollout 文件）。
 */

import { randomUUID } from "node:crypto";
import type {
    PromptResponse,
    RequestPermissionRequest,
    RequestPermissionResponse,
    SessionUpdate,
} from "@agentclientprotocol/sdk";
import {
    createAgentSession,
    SessionManager,
    type AgentSession,
    type AgentSessionEvent,
    type ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import type {
    AgentBridge,
    AcpSessionHandler,
    SessionOptions,
} from "@agent-hub/acp-adapter";

// ── pi 事件 → ACP SessionUpdate ──

function piEventToSessionUpdate(event: AgentSessionEvent): SessionUpdate[] {
    switch (event.type) {
        case "message_update": {
            const e = event.assistantMessageEvent;
            if (e.type === "text_delta") {
                return [
                    {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: e.delta },
                    },
                ];
            }
            if (e.type === "thinking_delta") {
                return [
                    {
                        sessionUpdate: "agent_thought_chunk",
                        content: { type: "text", text: e.delta },
                    },
                ];
            }
            // text_start/end、thinking_start/end、toolcall_* 在执行层
            // 由 tool_execution_* 事件覆盖，这里不透传
            return [];
        }

        case "tool_execution_start": {
            return [
                {
                    sessionUpdate: "tool_call",
                    toolCallId: event.toolCallId,
                    title: event.toolName,
                    kind: "other",
                    status: "in_progress",
                    rawInput: event.args,
                },
            ];
        }

        case "tool_execution_end": {
            return [
                {
                    sessionUpdate: "tool_call_update",
                    toolCallId: event.toolCallId,
                    status: event.isError ? "failed" : "completed",
                    rawOutput: event.result,
                },
            ];
        }

        // 不透传：turn_start/end、message_start/end、agent_settled 等
        // ——turn 级别的生命周期由 prompt() 的 Promise 承载
        default:
            return [];
    }
}

// ── PiBridge ──

export class PiBridge implements AgentBridge {
    private session: AgentSession | null = null;
    private handler: AcpSessionHandler | null = null;
    private unsubscribe: (() => void) | null = null;
    private started = false;
    private destroyed = false;

    constructor(
        private modelRuntime: ModelRuntime,
        private defaultCwd?: string,
    ) {}

    /** SDK 型桥的 start 是轻量操作（无子进程可 spawn）。 */
    async start(): Promise<void> {
        this.started = true;
    }

    async createSession(opts?: SessionOptions): Promise<string> {
        this.assertAlive();
        const { session } = await createAgentSession({
            modelRuntime: this.modelRuntime,
            sessionManager: SessionManager.inMemory(),
            cwd: opts?.cwd ?? this.defaultCwd ?? process.cwd(),
        });
        this.session = session;
        this.attachEvents(session);
        const sessionId = randomUUID();
        console.log(`[pi-bridge] Session created id=${sessionId}`);
        return sessionId;
    }

    /**
     * 内存会话模式下无法真正恢复——新建一个空会话顶着。
     * 持久化版本要在这里从磁盘加载历史（对应 NAP 的 rollout 加载）。
     */
    async loadSession(sessionId: string, opts?: SessionOptions): Promise<string> {
        this.assertAlive();
        console.warn(
            `[pi-bridge] loadSession: in-memory mode, creating fresh session for id=${sessionId}`,
        );
        await this.createSession(opts);
        return sessionId;
    }

    registerHandler(_sessionId: string, handler: AcpSessionHandler): void {
        this.handler = handler;
    }

    unregisterHandler(_sessionId: string): void {
        this.handler = null;
    }

    /** pi SDK 在 createAgentSession 内部同步完成 MCP 初始化——无异步窗口。 */
    async waitForMcpReady(): Promise<void> {
        return;
    }

    async prompt(
        _sessionId: string,
        text: string,
        _images?: { data: string; media_type: string }[],
    ): Promise<PromptResponse> {
        this.assertAlive();
        if (!this.session) throw new Error("[pi-bridge] No session (createSession first)");

        try {
            await this.session.prompt(text);
            return { stopReason: "end_turn" };
        } catch (err: unknown) {
            const e = err as { name?: string; message?: string };
            // abort() 导致的中断按 cancelled 收场
            if (e?.name === "AbortError" || e?.message?.includes("abort")) {
                return { stopReason: "cancelled" };
            }
            throw err;
        }
    }

    async cancel(_sessionId: string): Promise<void> {
        if (this.session) {
            await this.session.abort();
        }
    }

    /** SDK 型桥无子进程——只追踪自身标记。 */
    isAlive(): boolean {
        return this.started && !this.destroyed;
    }

    destroy(): void {
        this.destroyed = true;
        this.handler = null;
        this.unsubscribe?.();
        this.unsubscribe = null;
        this.session?.dispose();
        this.session = null;
    }

    // ── 内部 ──

    private assertAlive(): void {
        if (this.destroyed) throw new Error("[pi-bridge] Bridge destroyed");
        if (!this.started) throw new Error("[pi-bridge] Bridge not started");
    }

    private attachEvents(session: AgentSession): void {
        this.unsubscribe?.();
        this.unsubscribe = session.subscribe((event) => {
            if (!this.handler || this.destroyed) return;
            const updates = piEventToSessionUpdate(event);
            for (const update of updates) {
                try {
                    this.handler.onUpdate(update);
                } catch (err) {
                    console.error("[pi-bridge] handler.onUpdate failed:", err);
                }
            }
        });
    }
}
