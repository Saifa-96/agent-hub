/**
 * ACP SessionUpdate → UniversalEvent 的出口翻译器。
 *
 * 输入：bridge 回调上报的 SessionUpdate（PiBridge 已把 pi 的原生事件
 * 翻译成 ACP 方言——到这一层所有 core 说同一种话）。
 * 输出：平台统一的 SSE/ws 事件（session.* / item.* / error）。
 *
 * 有状态：追踪当前流式 item（保证 started 先于 delta/completed）、
 * 追踪进行中的工具调用（ACP 规定 tool_call_update 省略的字段 = 未变，
 * 所以必须逐字段合并进 tracked state，终态时读合并结果）。
 * 每个 turn 一个实例，turn 结束时调 finalize() 收尾。
 *
 * 对照 NAP 的 universal-events.ts：保留全部核心骨架（消息流式、
 * 工具状态机、usage 统计、finalize），删掉 codex/goose 的兼容补丁
 * （gooseToolName / terminal meta / mcp_startup 抑制 / isImageGen 补偿 /
 * title 三级回退）——pi 的事件形状干净，不需要这些。
 */

import type {
    PromptResponse,
    SessionUpdate,
    ToolCallContent,
    UsageUpdate,
} from "@agentclientprotocol/sdk";
import type {
    AskUserRequest,
    ContentPart,
    TurnStats,
    UniversalEvent,
    UniversalItem,
} from "@agent-hub/types";

// ── 工具函数 ──

function ts(): number {
    return Date.now();
}

let _itemCounter = 0;
function nextItemId(): string {
    return `item_${Date.now()}_${++_itemCounter}`;
}

/** 把 rawInput/rawOutput 序列化成展示字符串。 */
function stringifyRaw(raw: unknown): string {
    if (raw == null) return "";
    if (typeof raw === "string") return raw;
    try {
        return JSON.stringify(raw);
    } catch {
        return String(raw);
    }
}

// ── 翻译器 ──

export class AcpEventTranslator {
    private sessionId: string | undefined;

    /**
     * 当前流式 item（agent 消息或推理块）。
     * 同一时刻只有一个打开的流式 item；chunk 类型切换时（text ↔ reasoning）
     * 先关闭旧的再开新的，保证前端按到达顺序渲染成独立块。
     */
    private currentItem: UniversalItem | null = null;
    private currentItemType: "text" | "reasoning" | null = null;

    /**
     * 累积文本。流式期间逐块拼接，finalize（或类型切换）时填进
     * completed item 的 content——前端回放/持久化需要完整内容，
     * 不能只有 delta 流。
     */
    private accumulatedText = "";

    /**
     * 进行中的工具调用，按 toolCallId 索引。
     *
     * ACP 规范：tool_call_update 里省略的字段表示"未变化"。
     * 所以每个 update 的字段都要合并进 tracked state，
     * 终态（completed/failed）读的是合并后的完整状态。
     *
     * terminalEmitted：终态事件只发一次。终态后不删条目（只置位）——
     * 删了条目的话，后续违规 update 拿不到 tracked，守卫永远读不到
     * true，防御就是死代码。翻译器每个 turn 一个实例，turn 结束时
     * 整体丢弃，所以条目不需要显式清理。
     */
    private activeToolCalls = new Map<
        string,
        {
            itemId: string;
            name: string;
            rawInput: unknown;
            rawOutput: unknown;
            content: ToolCallContent[] | undefined;
            lastStatus: "pending" | "in_progress" | "completed" | "failed";
            terminalEmitted: boolean;
        }
    >();

    /** 最后一次 usage_update（turn 结束时构建 TurnStats 用）。 */
    private lastUsageUpdate: UsageUpdate | null = null;

    /** 本 turn 的开始时间（算 durationMs 用）。 */
    private turnStartMs = 0;

    constructor(sessionId?: string) {
        this.sessionId = sessionId;
    }

    setSessionId(id: string) {
        this.sessionId = id;
    }

    // ── 会话生命周期事件 ──

    sessionStarted(sessionId: string): UniversalEvent {
        this.sessionId = sessionId;
        return { type: "session.started", timestamp: ts(), session_id: sessionId };
    }

    sessionEnded(
        reason: "completed" | "error" | "interrupted",
        stats?: TurnStats,
    ): UniversalEvent {
        return {
            type: "session.ended",
            timestamp: ts(),
            session_id: this.sessionId,
            reason,
            stats,
        };
    }

    error(message: string, code?: string): UniversalEvent {
        return {
            type: "error",
            timestamp: ts(),
            session_id: this.sessionId,
            message,
            code,
        };
    }

    questionRequested(request: AskUserRequest): UniversalEvent {
        return {
            type: "question.requested",
            timestamp: ts(),
            session_id: this.sessionId,
            request_id: request.requestId,
            questions: request.questions,
        };
    }

    // ── 核心：SessionUpdate → UniversalEvent[] ──

    /**
     * 把一条 SessionUpdate 翻译成零到多条 UniversalEvent。
     * 可能返回多条：如 tool_call 到达终态时同时发出
     * 工具卡的 item.completed 和结果卡的 item.completed。
     */
    translateUpdate(update: SessionUpdate): UniversalEvent[] {
        if (!this.turnStartMs) this.turnStartMs = Date.now();
        const events: UniversalEvent[] = [];

        switch (update.sessionUpdate) {
            // ── 文字消息（流式）──
            case "agent_message_chunk": {
                const block = update.content;
                if (!block || block.type !== "text") {
                    console.warn(
                        `[events] agent_message_chunk dropped: block.type=${block?.type ?? "null"}`,
                    );
                    break;
                }
                events.push(
                    ...this.streamChunk("text", block.text),
                );
                break;
            }

            // ── 推理/思考（流式）──
            // 与 NAP 不同：NAP 丢弃 thought（"not surfaced"），
            // 我们透传给前端（ContentPart 有 reasoning 类型）。
            case "agent_thought_chunk": {
                const block = update.content;
                if (!block || block.type !== "text") {
                    console.warn(
                        `[events] agent_thought_chunk dropped: block.type=${block?.type ?? "null"}`,
                    );
                    break;
                }
                events.push(
                    ...this.streamChunk("reasoning", block.text),
                );
                break;
            }

            // ── 工具调用开始 ──
            case "tool_call": {
                // 先关闭进行中的流式消息（文字块结束，工具卡开始）
                events.push(...this.closeCurrentItem());

                const itemId = nextItemId();
                // pi 的工具名就是工具名——不像 goose 藏在 _meta 里、
                // codex 拿 title 冒充。kind 是 ACP 的稳定分类
                //（execute/read/edit/…），title 是展示文本。
                const name = update.kind ?? update.title ?? "tool";

                this.activeToolCalls.set(update.toolCallId, {
                    itemId,
                    name,
                    rawInput: update.rawInput,
                    rawOutput: update.rawOutput,
                    content: update.content,
                    lastStatus: update.status ?? "pending",
                    terminalEmitted: false,
                });

                const toolItem: UniversalItem = {
                    item_id: itemId,
                    kind: "tool_call",
                    role: "assistant",
                    status: "in_progress",
                    content: [
                        {
                            type: "tool_call",
                            call_id: update.toolCallId,
                            name,
                            arguments: stringifyRaw(update.rawInput),
                        },
                    ],
                };
                events.push({
                    type: "item.started",
                    timestamp: ts(),
                    session_id: this.sessionId,
                    item: toolItem,
                });

                // 终态直达：tool_call 本身就带 completed/failed 时，
                // 直接走 update 路径发终态事件（不需要等后续 update）。
                if (update.status === "completed" || update.status === "failed") {
                    events.push(
                        ...this.translateUpdate({
                            ...update,
                            sessionUpdate: "tool_call_update",
                        } as SessionUpdate),
                    );
                }
                break;
            }

            // ── 工具调用更新（状态推进 / 输出到达 / 终态）──
            case "tool_call_update": {
                const tracked = this.activeToolCalls.get(update.toolCallId);
                // 合并语义：省略 = 未变
                const effectiveStatus =
                    update.status ?? tracked?.lastStatus ?? "in_progress";

                if (tracked) {
                    if (update.rawInput !== undefined) tracked.rawInput = update.rawInput;
                    if (update.rawOutput !== undefined) tracked.rawOutput = update.rawOutput;
                    if (update.content != null) tracked.content = update.content;
                    // name 也参与合并：ToolCallUpdate 的 kind 是可选的，
                    // 后续 update 可能只带 title 不带 kind
                    const updatedName = update.kind ?? update.title;
                    if (updatedName !== undefined && updatedName !== null) {
                        tracked.name = updatedName;
                    }
                    tracked.lastStatus = effectiveStatus;
                }

                // 非终态：不产出事件（输出流如果需要逐块展示，
                // 后续在此处补 item.delta）
                if (effectiveStatus !== "completed" && effectiveStatus !== "failed") break;

                // 终态只发一次（防御 post-terminal 重复 update）。
                // 注意：不删条目——删了后续违规 update 就拿不到 tracked，
                // 守卫读不到 terminalEmitted=true，防御变成死代码。
                // 翻译器每 turn 一个实例，turn 结束整体丢弃，条目无需清理。
                if (tracked?.terminalEmitted) break;
                if (tracked) tracked.terminalEmitted = true;

                const itemId = tracked?.itemId ?? nextItemId();
                const callId = update.toolCallId;
                const isError = effectiveStatus === "failed";

                console.log(
                    `[events] tool_call terminal call=${callId} name=${update.kind ?? tracked?.name ?? ""} status=${effectiveStatus}`,
                );

                // 第一张卡：工具调用本身的完成（name 也有 title 回退）
                const finalName = update.kind ?? update.title ?? tracked?.name ?? "tool";
                const finalInput = update.rawInput ?? tracked?.rawInput;
                events.push({
                    type: "item.completed",
                    timestamp: ts(),
                    session_id: this.sessionId,
                    item: {
                        item_id: itemId,
                        kind: "tool_call",
                        role: "assistant",
                        status: "completed",
                        content: [
                            {
                                type: "tool_call",
                                call_id: callId,
                                name: finalName,
                                arguments: stringifyRaw(finalInput),
                            },
                        ],
                    },
                });

                // 第二张卡：工具结果
                // 输出优先取 rawOutput，为空时从 content 块提取文本。
                const finalOutput = update.rawOutput ?? tracked?.rawOutput;
                const finalContent = update.content ?? tracked?.content;
                let output = stringifyRaw(finalOutput);
                if (!output && finalContent) {
                    output = finalContent
                        .map((tc) => {
                            if (tc.type === "content") {
                                const inner = tc.content;
                                if (inner?.type === "text") return inner.text ?? "";
                                if (inner?.type === "image") {
                                    return "[image output omitted]";
                                }
                                return stringifyRaw(inner);
                            }
                            if (tc.type === "diff") {
                                const path = tc.path ?? "";
                                const oldText = tc.oldText ?? "";
                                const newText = tc.newText ?? "";
                                if (oldText) {
                                    return `--- ${path}\n+++ ${path}\n${oldText}\n→\n${newText}`;
                                }
                                return `+++ ${path}\n${newText}`;
                            }
                            if (tc.type === "terminal") {
                                return `[terminal: ${tc.terminalId ?? ""}]`;
                            }
                            console.warn(
                                `[events] tool content block unhandled type=${(tc as { type?: string })?.type} call=${callId}`,
                            );
                            return "";
                        })
                        .filter(Boolean)
                        .join("\n");
                }

                const resultContent: ContentPart[] = [
                    {
                        type: "tool_result",
                        call_id: callId,
                        output,
                        is_error: isError,
                    },
                ];

                events.push({
                    type: "item.completed",
                    timestamp: ts(),
                    session_id: this.sessionId,
                    item: {
                        item_id: nextItemId(),
                        kind: "tool_result",
                        role: "tool",
                        status: isError ? "failed" : "completed",
                        content: resultContent,
                    },
                });
                break;
            }

            // ── 用量（turn 结束时读）──
            case "usage_update": {
                this.lastUsageUpdate = update;
                break;
            }

            // ── 不透传的变体 ──
            // user_message_chunk：cp 已经知道用户说了什么（是它发过来的）。
            // plan / notice / 其余管理类更新：阶段 1 无对应 UI。
            default:
                console.log(
                    `[events] unhandled sessionUpdate: ${(update as { sessionUpdate?: string }).sessionUpdate}`,
                );
                break;
        }

        return events;
    }

    // ── 统计 ──

    /**
     * 从累积的 usage_update + PromptResponse 构建 TurnStats。
     *
     * 两个数据源：
     *   - usage_update 事件：上下文水位（used/size）+ 成本（cost.amount）
     *   - PromptResponse.usage（可选）：本轮 input/output/cache token
     */
    buildStats(result?: PromptResponse): TurnStats | undefined {
        const u = this.lastUsageUpdate;
        // PromptResponse.usage 是实验性字段（SDK 2.5 的类型里没声明），
        // 存在就用（本轮 token 数），不存在就全零——上下文水位和成本
        // 来自 usage_update 事件，不受此影响。
        const usage = (
            result as
                | {
                      usage?: {
                          inputTokens?: number;
                          outputTokens?: number;
                          cachedReadTokens?: number;
                          cachedWriteTokens?: number;
                      };
                  }
                | undefined
        )?.usage;
        if (!u && !usage) return undefined;
        const durationMs = this.turnStartMs ? Date.now() - this.turnStartMs : 0;
        this.turnStartMs = 0;
        return {
            numTurns: 1,
            contextTokens: u?.used ?? 0,
            contextWindow: u?.size ?? 0,
            costUsd: u?.cost?.amount ?? 0,
            durationMs,
            inputTokens: usage?.inputTokens ?? 0,
            outputTokens: usage?.outputTokens ?? 0,
            cacheReadTokens: usage?.cachedReadTokens ?? 0,
            cacheCreationTokens: usage?.cachedWriteTokens ?? 0,
        };
    }

    // ── 收尾 ──

    /**
     * turn 结束时调用：关闭仍未完成的流式 item（agent 说到一半 turn 就
     * 结束的情况——interrupted / error 路径）。
     */
    finalize(): UniversalEvent[] {
        return this.closeCurrentItem();
    }

    // ── 内部 ──

    /**
     * 流式 chunk 的统一处理：text 和 reasoning 共用。
     * 类型切换（text ↔ reasoning）时先关闭当前 item 再开新的。
     */
    private streamChunk(type: "text" | "reasoning", text: string): UniversalEvent[] {
        const events: UniversalEvent[] = [];

        if (this.currentItemType !== type) {
            // 类型变了：关旧的（如果有），开新的
            events.push(...this.closeCurrentItem());
            this.currentItem = {
                item_id: nextItemId(),
                kind: "message",
                role: "assistant",
                status: "in_progress",
                content: [],
            };
            this.currentItemType = type;
            this.accumulatedText = "";
            events.push({
                type: "item.started",
                timestamp: ts(),
                session_id: this.sessionId,
                item: { ...this.currentItem },
            });
        }

        this.accumulatedText += text;
        events.push({
            type: "item.delta",
            timestamp: ts(),
            session_id: this.sessionId,
            item_id: this.currentItem!.item_id,
            delta: { type, text },
        });
        return events;
    }

    /**
     * 关闭当前流式 item（如果有）：发 item.completed，
     * content 里带上累积的完整文本（持久化/回放需要）。
     */
    private closeCurrentItem(): UniversalEvent[] {
        if (!this.currentItem) return [];
        this.currentItem.status = "completed";
        if (this.accumulatedText) {
            this.currentItem.content = [
                {
                    type: this.currentItemType ?? "text",
                    text: this.accumulatedText,
                },
            ];
        }
        const event: UniversalEvent = {
            type: "item.completed",
            timestamp: ts(),
            session_id: this.sessionId,
            item: { ...this.currentItem },
        };
        this.currentItem = null;
        this.currentItemType = null;
        this.accumulatedText = "";
        return [event];
    }
}
