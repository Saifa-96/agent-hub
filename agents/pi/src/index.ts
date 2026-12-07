/**
 * agent-pi 入口：加载 .env → 创建 ModelRuntime（纯内存凭证，不读本地
 * 任何文件）→ 注册 PiBridge 工厂 → 启动 HTTP 服务器。
 *
 * 这是云端服务：API key 只从环境变量来（K8s Secret → env → 这里），
 * 绝不读 PI_CODING_AGENT_DIR / ~/.pi/agent 等本地配置。
 *
 * 运行：pnpm dev
 * 测试：curl -N localhost:3001/chat -H 'Content-Type: application/json' \
 *        -d '{"message":"你好"}'
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { serve } from "@hono/node-server";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createAcpAgentApp } from "@agent-hub/acp-adapter";
import { PiBridge } from "./pi-bridge.js";

// ── 内存凭证存储（不落盘、不读本地文件）──
// 结构化类型：满足 ModelRuntime.create({ credentials }) 的参数形状，
// 不从 @earendil-works/pi-ai 导入（传递依赖，不在本包的直接依赖里）。

type ApiKeyCredential = {
    type: "api_key";
    key?: string;
    env?: Record<string, string>;
};

class InMemoryCredentialStore {
    private creds = new Map<string, ApiKeyCredential>();

    constructor(entries?: Array<[string, ApiKeyCredential]>) {
        if (entries) for (const [k, v] of entries) this.creds.set(k, v);
    }

    async read(providerId: string): Promise<ApiKeyCredential | undefined> {
        return this.creds.get(providerId);
    }

    async list(): Promise<
        readonly { providerId: string; type: "api_key" | "oauth" }[]
    > {
        return [...this.creds.entries()].map(([providerId, c]) => ({
            providerId,
            type: c.type as "api_key",
        }));
    }

    async modify(
        providerId: string,
        fn: (current: ApiKeyCredential | undefined) => Promise<ApiKeyCredential | undefined>,
    ): Promise<ApiKeyCredential | undefined> {
        const next = await fn(this.creds.get(providerId));
        if (next !== undefined) this.creds.set(providerId, next);
        return this.creds.get(providerId);
    }

    async remove(providerId: string): Promise<void> {
        this.creds.delete(providerId);
    }

    async delete(providerId: string): Promise<void> {
        this.creds.delete(providerId);
    }
}

// ── 加载 .env（容器/dev 环境；K8s 里凭证由 Secret 注入 env，此文件可不存在）──

function loadEnv(): void {
    const envPath = resolve(import.meta.dirname, "../.env");
    try {
        const content = readFileSync(envPath, "utf-8");
        for (const line of content.split("\n")) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith("#")) continue;
            const eq = trimmed.indexOf("=");
            if (eq === -1) continue;
            const key = trimmed.slice(0, eq).trim();
            const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
            if (!(key in process.env)) {
                process.env[key] = value;
            }
        }
        console.log(`[entry] Loaded .env from ${envPath}`);
    } catch {
        console.log("[entry] No .env found, using process environment only");
    }
}

loadEnv();

// ── 配置 ──

const PORT = Number(process.env.PORT) || 3001;
const AGENT_TYPE = process.env.AGENT_TYPE || "pi";
const WORKSPACE_DIR = process.env.WORKSPACE_DIR || process.cwd();
const MODEL_PROVIDER = process.env.PI_MODEL_PROVIDER || "anthropic";
const MODEL_ID = process.env.PI_MODEL_ID || "";
const API_KEY = process.env.PI_API_KEY || "";

// ── 凭证检查（必须显式提供，无本地回退）──

if (!API_KEY) {
    console.error(
        `[entry] PI_API_KEY is not set. This is a cloud service — credentials ` +
            `must come from the environment (env var / K8s Secret), not from ` +
            `local pi configuration. Set it in agents/pi/.env or via env var.`,
    );
    process.exit(1);
}

// ── ModelRuntime：内存凭证 + 内置模型目录 ──

const credentialStore = new InMemoryCredentialStore([
    [MODEL_PROVIDER, { type: "api_key" as const, key: API_KEY }],
]);

const modelRuntime = await ModelRuntime.create({
    credentials: credentialStore,
    // 不从网络刷新模型目录——SDK 内置目录够用，pod 里可能没有外网
    refreshOnCreate: false,
});

// 选模型：显式指定 > 该 provider 下第一个可用
const available = await modelRuntime.getAvailable();
if (available.length === 0) {
    console.error(
        `[entry] No models available for provider="${MODEL_PROVIDER}". ` +
            `Check PI_MODEL_PROVIDER / PI_MODEL_ID.`,
    );
    process.exit(1);
}

const model = MODEL_ID
    ? modelRuntime.getModel(MODEL_PROVIDER, MODEL_ID)
    : available.find((m) => m.provider === MODEL_PROVIDER) ?? available[0];

if (!model) {
    console.error(
        `[entry] Model ${MODEL_PROVIDER}/${MODEL_ID} not found. Available: ` +
            available.map((m) => `${m.provider}/${m.id}`).join(", "),
    );
    process.exit(1);
}
console.log(`[entry] Model: ${model.provider}/${model.id}`);

// ── 服务器 + 桥工厂 ──

const server = createAcpAgentApp({
    agentType: AGENT_TYPE,
    workspaceDir: WORKSPACE_DIR,
});

server.setBridgeFactory(async (_sessionId) => {
    const bridge = new PiBridge(modelRuntime, WORKSPACE_DIR);
    await bridge.start();
    return bridge;
});

// ── 启动 ──

const httpServer = serve(
    { fetch: server.app.fetch, port: PORT },
    (info) => {
        console.log(`[entry] agent-pi listening on http://localhost:${info.port}`);
        console.log(
            `[entry] Try: curl -N localhost:${info.port}/chat -H 'Content-Type: application/json' -d '{"message":"你好"}'`,
        );
    },
);

process.on("SIGINT", () => {
    console.log("\n[entry] Shutting down…");
    httpServer.close();
    process.exit(0);
});
