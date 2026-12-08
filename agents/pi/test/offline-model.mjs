// 仅在隔离的测试运行器加载，保留 pi 的会话、事件订阅和历史恢复。
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";

export const held = Promise.withResolvers();

globalThis.fetch = async () => {
    throw new Error("Offline test");
};
ModelRuntime.prototype.streamSimple = (model, context) => {
    const turns = context.messages
        .filter((m) => m.role === "user")
        .map((m) =>
            typeof m.content === "string"
                ? m.content
                : m.content.map((b) => b.text).join(""),
        );
    appendFileSync(join(process.cwd(), "model-calls"), `${turns.at(-1)}\n`);
    if (turns.at(-1) === "inspect-resources") {
        const system = context.messages.filter(
            (message) => message.role === "system",
        );
        writeFileSync(
            join(process.cwd(), "resources.json"),
            JSON.stringify({
                home: process.env.HOME,
                agentDir: getAgentDir(),
                prompt: JSON.stringify(
                    system.map(({ content, sections }) => ({
                        content,
                        sections,
                    })),
                ),
                tools: system.flatMap((message) =>
                    (message.toolsAdded ?? []).map((tool) => tool.name),
                ),
            }),
        );
    }
    if (turns.at(-1) === "offline-fail") throw new Error("Offline model error");
    const lastUser = context.messages.filter((m) => m.role === "user").at(-1);
    const image =
        Array.isArray(lastUser?.content) &&
        lastUser.content.find((b) => b.type === "image");
    if (image)
        writeFileSync(join(process.cwd(), "image.json"), JSON.stringify(image));
    const delta = turns.join("|");
    const message = {
        role: "assistant",
        api: model.api,
        provider: model.provider,
        model: model.id,
        content: [{ type: "text", text: delta }],
        timestamp: Date.now(),
        stopReason: "stop",
        usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                total: 0,
            },
        },
    };
    const useTool =
        turns.at(-1) === "inspect-file" &&
        !context.messages.some((m) => m.role === "toolResult");
    if (useTool) {
        message.content = [
            { type: "thinking", thinking: "inspect" },
            {
                type: "toolCall",
                id: "call-1",
                name: "read",
                arguments: { path: "sample.txt" },
            },
        ];
        message.stopReason = "toolUse";
    }
    return {
        result: async () => message,
        async *[Symbol.asyncIterator]() {
            yield { type: "start", partial: message };
            yield {
                type: useTool ? "thinking_delta" : "text_delta",
                partial: message,
                delta: useTool ? "inspect" : delta,
                contentIndex: 0,
            };
            if (turns.at(-1) === "hold") await held.promise;
            yield { type: "done", message };
        },
    };
};
