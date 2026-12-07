"use client";

import { useCallback, useRef, useState } from "react";
import {
    Badge,
    Button,
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
    Input,
    ScrollArea,
    Separator,
} from "shadcn-ui-lib/ui";
import { Send, Square, Trash2 } from "lucide-react";

// ── 类型（和 internal/types 的 UniversalEvent 对齐，只挑展示需要的）──

interface StreamEvent {
    type: string;
    timestamp?: number;
    session_id?: string;
    reason?: string;
    message?: string;
    item_id?: string;
    delta?: { type: string; text: string };
    item?: {
        item_id: string;
        kind: string;
        role: string;
        status: string;
        content: unknown[];
    };
    [key: string]: unknown;
}

// ── 事件类型的颜色标签 ──

function eventBadgeVariant(
    type: string,
): "default" | "secondary" | "destructive" | "outline" {
    if (type === "error") return "destructive";
    if (type === "session.started") return "default";
    if (type === "session.ended") return "secondary";
    return "outline";
}

function deltaBadgeVariant(deltaType: string): "default" | "secondary" {
    if (deltaType === "text") return "default";
    if (deltaType === "reasoning") return "secondary";
    return "secondary";
}

// ── 页面 ──

export default function Home() {
    const [message, setMessage] = useState("你好，介绍一下你自己");
    const [sessionId, setSessionId] = useState("");
    const [events, setEvents] = useState<StreamEvent[]>([]);
    const [streaming, setStreaming] = useState(false);
    const [lastSessionId, setLastSessionId] = useState("");
    const abortRef = useRef<AbortController | null>(null);

    const send = useCallback(async () => {
        if (!message.trim() || streaming) return;

        const controller = new AbortController();
        abortRef.current = controller;
        setStreaming(true);
        setEvents([]);

        try {
            const response = await fetch("/api/chat", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    message,
                    ...(sessionId ? { session_id: sessionId } : {}),
                }),
                signal: controller.signal,
            });

            if (!response.ok || !response.body) {
                const text = await response.text().catch(() => "");
                setEvents([
                    {
                        type: "error",
                        message: `HTTP ${response.status}: ${text.slice(0, 200)}`,
                    },
                ]);
                return;
            }

            const reader = response.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });

                // SSE 帧格式：以空行分隔的块，每块含 "event: ..." 和 "data: ..."
                const blocks = buffer.split("\n\n");
                buffer = blocks.pop() ?? "";

                for (const block of blocks) {
                    const dataLine = block
                        .split("\n")
                        .find((l) => l.startsWith("data: "));
                    if (!dataLine) continue;

                    try {
                        const json = JSON.parse(dataLine.slice(6)) as StreamEvent;
                        setEvents((prev) => [...prev, json]);
                        if (json.session_id) {
                            setLastSessionId(json.session_id);
                        }
                    } catch {
                        // 非 JSON data（如心跳注释），跳过
                    }
                }
            }
        } catch (err) {
            if ((err as Error).name !== "AbortError") {
                setEvents((prev) => [
                    ...prev,
                    { type: "error", message: String(err) },
                ]);
            }
        } finally {
            setStreaming(false);
            abortRef.current = null;
        }
    }, [message, sessionId, streaming]);

    const stop = useCallback(() => {
        abortRef.current?.abort();
    }, []);

    const clear = useCallback(() => {
        setEvents([]);
        setLastSessionId("");
    }, []);

    return (
        <main className="mx-auto flex min-h-screen w-[800px] max-w-full flex-col gap-4 p-6">
            {/* ── 请求区 ── */}
            <Card>
                <CardHeader>
                    <CardTitle>agent-pi 事件流测试</CardTitle>
                    <CardDescription>
                        发送消息到 localhost:3001/chat，展示返回的原始
                        UniversalEvent 流（不拼接）
                    </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-3">
                    <div className="flex gap-2">
                        <Input
                            placeholder="消息内容"
                            value={message}
                            onChange={(e) => setMessage(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === "Enter" && !streaming) send();
                            }}
                            className="flex-1"
                        />
                        {streaming ? (
                            <Button
                                variant="destructive"
                                onClick={stop}
                                size="icon"
                            >
                                <Square className="size-4" />
                            </Button>
                        ) : (
                            <Button onClick={send} size="icon">
                                <Send className="size-4" />
                            </Button>
                        )}
                    </div>

                    <div className="flex items-center gap-2">
                        <Input
                            placeholder="session_id（留空 = 新会话）"
                            value={sessionId}
                            onChange={(e) => setSessionId(e.target.value)}
                            className="flex-1 font-mono text-xs"
                        />
                        {lastSessionId && !sessionId && (
                            <Button
                                variant="outline"
                                size="sm"
                                onClick={() => setSessionId(lastSessionId)}
                            >
                                复用上次会话
                            </Button>
                        )}
                        {sessionId && (
                            <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => setSessionId("")}
                            >
                                清除
                            </Button>
                        )}
                    </div>

                    {lastSessionId && (
                        <p className="font-mono text-muted-foreground text-xs">
                            当前会话: {lastSessionId}
                        </p>
                    )}
                </CardContent>
            </Card>

            {/* ── 事件流 ── */}
            <Card className="flex-1">
                <CardHeader className="flex-row items-center justify-between">
                    <CardTitle className="text-base">
                        事件流
                        <span className="ml-2 font-normal text-muted-foreground text-sm">
                            {events.length} 条
                        </span>
                    </CardTitle>
                    <Button
                        variant="ghost"
                        size="sm"
                        onClick={clear}
                        disabled={events.length === 0}
                    >
                        <Trash2 className="size-4" />
                    </Button>
                </CardHeader>
                <CardContent>
                    <ScrollArea className="h-[60vh] rounded border p-3">
                        <div className="flex flex-col gap-2">
                            {events.length === 0 && !streaming && (
                                <p className="py-8 text-center text-muted-foreground text-sm">
                                    发送消息后，这里显示 agent
                                    返回的每个原始事件
                                </p>
                            )}
                            {events.map((evt, i) => (
                                <EventRow key={i} evt={evt} index={i} />
                            ))}
                            {streaming && (
                                <p className="animate-pulse text-muted-foreground text-sm">
                                    等待事件…
                                </p>
                            )}
                        </div>
                    </ScrollArea>
                </CardContent>
            </Card>
        </main>
    );
}

// ── 单条事件的渲染 ──

function EventRow({ evt, index }: { evt: StreamEvent; index: number }) {
    const time = evt.timestamp
        ? new Date(evt.timestamp).toLocaleTimeString("zh-CN", {
              hour12: false,
              fractionalSecondDigits: 3,
          })
        : "";

    return (
        <div className="rounded border bg-card p-2 font-mono text-xs">
            <div className="flex items-center gap-2">
                <span className="w-6 shrink-0 text-right text-muted-foreground">
                    {index + 1}
                </span>
                <span className="shrink-0 text-muted-foreground">{time}</span>
                <Badge variant={eventBadgeVariant(evt.type)}>{evt.type}</Badge>

                {evt.delta && (
                    <Badge variant={deltaBadgeVariant(evt.delta.type)}>
                        {evt.delta.type}
                    </Badge>
                )}

                {evt.reason && (
                    <Badge variant="secondary">reason: {evt.reason}</Badge>
                )}

                {evt.item && (
                    <>
                        <Badge variant="outline">{evt.item.kind}</Badge>
                        <Badge variant="outline">{evt.item.status}</Badge>
                    </>
                )}
            </div>

            <Separator className="my-1.5" />

            <div className="pl-8 text-muted-foreground">
                {evt.delta && (
                    <span
                        className={
                            evt.delta.type === "reasoning"
                                ? "text-muted-foreground italic"
                                : "text-foreground"
                        }
                    >
                        {JSON.stringify(evt.delta.text)}
                    </span>
                )}

                {evt.type === "error" && evt.message && (
                    <span className="text-destructive">{evt.message}</span>
                )}

                {!evt.delta && evt.type !== "error" && (
                    <span className="break-all">{summarizeEvent(evt)}</span>
                )}
            </div>
        </div>
    );
}

/** 非 delta 事件的摘要 */
function summarizeEvent(evt: StreamEvent): string {
    switch (evt.type) {
        case "session.started":
        case "session.ended":
            return evt.session_id ? `session: ${evt.session_id}` : "";
        case "item.started":
        case "item.completed": {
            if (!evt.item) return "";
            const contentSummary = evt.item.content
                .map((c) => {
                    const part = c as { type: string; text?: string };
                    if (part.text) {
                        return `${part.type}: ${truncate(part.text, 60)}`;
                    }
                    return part.type;
                })
                .join(", ");
            return `item: ${evt.item.item_id} [${contentSummary}]`;
        }
        default:
            return truncate(JSON.stringify(evt, null, 0), 120);
    }
}

function truncate(s: string, n: number): string {
    return s.length > n ? `${s.slice(0, n)}…` : s;
}
