import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { streamSSE } from "hono/streaming";
import type { UniversalEvent } from "@agent-hub/types";
import { chat } from "./pi-agent.js";
import type { ChatRequest } from "./types.js";
import { UniversalEventTranslator } from "./universal-events.js";

export function createPiApp(agentType: string) {
    const key = process.env.PI_API_KEY;
    if (!key) throw new Error("PI_API_KEY is required");
    const app = new Hono();
    const activeTurns = new Set<string>();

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
            agent_type: agentType,
            capabilities: {
                system_prompt: false,
                mcp: false,
                skills: false,
                questions: false,
                reconnect: false,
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

        if (
            sessionId !== undefined &&
            (typeof sessionId !== "string" || !sessionId)
        )
            return c.json({ error: "Invalid session_id" }, 400);
        if (sessionId && activeTurns.has(sessionId))
            return c.json({ error: "Turn already active" }, 409);
        if (sessionId) activeTurns.add(sessionId);

        return streamSSE(c, async (stream) => {
            let activeId = sessionId;
            const translator = new UniversalEventTranslator(sessionId);
            const write = async (event: UniversalEvent) => {
                if (!stream.aborted && !c.req.raw.signal.aborted)
                    await stream.writeSSE({
                        event: "message",
                        data: JSON.stringify(event),
                    });
            };
            // pi calls subscribers synchronously. Drain their writes before the terminal event.
            let writes = Promise.resolve();
            let failure: UniversalEvent | undefined;
            try {
                await chat(
                    body,
                    key,
                    async (id) => {
                        activeId = id;
                        activeTurns.add(id);
                        await write(translator.sessionStarted(id));
                    },
                    (sdkEvent) => {
                        const translated = translator.translate(sdkEvent);
                        for (const event of translated) {
                            writes = writes.then(() => write(event));
                        }
                    },
                );
            } catch (error) {
                const message =
                    error instanceof Error ? error.message : String(error);
                failure = translator.error(message);
            } finally {
                if (activeId) activeTurns.delete(activeId);
            }
            await writes;
            const remaining = translator.finalize();
            for (const event of remaining) await write(event);
            if (failure) await write(failure);
            await write(
                failure
                    ? translator.sessionEnded("error")
                    : translator.sessionEnded("completed"),
            );
        });
    });

    return app;
}
