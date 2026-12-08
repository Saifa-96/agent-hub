/**
 * Translation layer: pi AgentSessionEvent → UniversalEvent SSE protocol.
 */
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type {
    AskUserRequest,
    TurnStats,
    UniversalEvent,
    UniversalItem,
} from "@agent-hub/types";

let itemCounter = 0;

function nextItemId(): string {
    return `item_${Date.now()}_${++itemCounter}`;
}

function stringifyRaw(raw: unknown): string {
    if (raw == null) return "";
    if (typeof raw === "string") return raw;
    try {
        return JSON.stringify(raw);
    } catch {
        return String(raw);
    }
}

function toolCallItem(
    itemId: string,
    callId: string,
    status: "in_progress" | "completed",
    name: string,
    input: unknown,
): UniversalItem {
    return {
        item_id: itemId,
        kind: "tool_call",
        role: "assistant",
        status,
        content: [
            {
                type: "tool_call",
                call_id: callId,
                name,
                arguments: stringifyRaw(input),
            },
        ],
    };
}

function toolResultItem(
    itemId: string,
    callId: string,
    failed: boolean,
    rawOutput: unknown,
): UniversalItem {
    return {
        item_id: itemId,
        kind: "tool_result",
        role: "tool",
        status: failed ? "failed" : "completed",
        content: [
            {
                type: "tool_result",
                call_id: callId,
                output: stringifyRaw(rawOutput),
                is_error: failed,
            },
        ],
    };
}

/**
 * Stateful translator that converts a stream of pi SDK events into
 * UniversalEvent objects. One instance per chat turn.
 */
export class UniversalEventTranslator {
    private sessionId: string | undefined;
    private currentItem: UniversalItem | null = null;
    private currentItemType: "text" | "reasoning" | null = null;
    private accumulatedText = "";
    private activeToolCalls = new Map<
        string,
        {
            itemId: string;
            name: string;
            rawInput: unknown;
            terminalEmitted: boolean;
        }
    >();

    constructor(sessionId?: string) {
        this.sessionId = sessionId;
    }

    setSessionId(id: string) {
        this.sessionId = id;
    }

    sessionStarted(sessionId: string): UniversalEvent {
        this.sessionId = sessionId;
        return {
            type: "session.started",
            timestamp: Date.now(),
            session_id: sessionId,
        };
    }

    sessionEnded(
        reason: "completed" | "error" | "interrupted",
        stats?: TurnStats,
    ): UniversalEvent {
        return {
            type: "session.ended",
            timestamp: Date.now(),
            session_id: this.sessionId,
            reason,
            stats,
        };
    }

    error(message: string, code?: string): UniversalEvent {
        return {
            type: "error",
            timestamp: Date.now(),
            session_id: this.sessionId,
            message,
            code,
        };
    }

    questionRequested(request: AskUserRequest): UniversalEvent {
        return {
            type: "question.requested",
            timestamp: Date.now(),
            session_id: this.sessionId,
            request_id: request.requestId,
            questions: request.questions,
        };
    }

    /**
     * Translate one pi AgentSessionEvent into zero or more UniversalEvents.
     */
    translate(event: AgentSessionEvent): UniversalEvent[] {
        const events: UniversalEvent[] = [];

        switch (event.type) {
            case "message_update": {
                const deltaEvent = event.assistantMessageEvent;
                if (deltaEvent.type === "text_delta") {
                    events.push(...this.streamChunk("text", deltaEvent.delta));
                } else if (deltaEvent.type === "thinking_delta") {
                    events.push(
                        ...this.streamChunk("reasoning", deltaEvent.delta),
                    );
                }
                break;
            }

            case "tool_execution_start": {
                events.push(...this.closeCurrentItem());
                const itemId = nextItemId();
                const name = event.toolName || "tool";
                this.activeToolCalls.set(event.toolCallId, {
                    itemId,
                    name,
                    rawInput: event.args,
                    terminalEmitted: false,
                });
                events.push({
                    type: "item.started",
                    timestamp: Date.now(),
                    session_id: this.sessionId,
                    item: toolCallItem(
                        itemId,
                        event.toolCallId,
                        "in_progress",
                        name,
                        event.args,
                    ),
                });
                break;
            }

            case "tool_execution_end": {
                const tracked = this.activeToolCalls.get(event.toolCallId);
                if (tracked?.terminalEmitted) break;
                if (tracked) tracked.terminalEmitted = true;

                const itemId = tracked?.itemId ?? nextItemId();
                const name = event.toolName || tracked?.name || "tool";
                events.push({
                    type: "item.completed",
                    timestamp: Date.now(),
                    session_id: this.sessionId,
                    item: toolCallItem(
                        itemId,
                        event.toolCallId,
                        "completed",
                        name,
                        tracked?.rawInput,
                    ),
                });
                events.push({
                    type: "item.completed",
                    timestamp: Date.now(),
                    session_id: this.sessionId,
                    item: toolResultItem(
                        nextItemId(),
                        event.toolCallId,
                        event.isError,
                        event.result,
                    ),
                });
                break;
            }

            default:
                break;
        }

        return events;
    }

    /**
     * Close any open streaming message item at turn end.
     */
    finalize(): UniversalEvent[] {
        return this.closeCurrentItem();
    }

    private streamChunk(
        type: "text" | "reasoning",
        text: string,
    ): UniversalEvent[] {
        const events: UniversalEvent[] = [];

        if (!this.currentItem || this.currentItemType !== type) {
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
                timestamp: Date.now(),
                session_id: this.sessionId,
                item: { ...this.currentItem },
            });
        }

        this.accumulatedText += text;
        events.push({
            type: "item.delta",
            timestamp: Date.now(),
            session_id: this.sessionId,
            item_id: this.currentItem.item_id,
            delta: { type, text },
        });
        return events;
    }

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
            timestamp: Date.now(),
            session_id: this.sessionId,
            item: { ...this.currentItem },
        };
        this.currentItem = null;
        this.currentItemType = null;
        this.accumulatedText = "";
        return [event];
    }
}
