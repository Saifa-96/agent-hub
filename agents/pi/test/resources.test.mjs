import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { put, setup } from "./fixture.mjs";

test("pi session loads workspace and ancestor instructions with its own agent directory", async (t) => {
    const { chat, cwd, temp } = await setup(t);
    put(join(temp, "AGENTS.md"), "ancestor-instructions");
    put(join(cwd, "AGENTS.md"), "workspace-instructions");

    const events = await Array.fromAsync(await chat("inspect-resources"));
    assert.equal(events.at(-1).reason, "completed");
    const resources = JSON.parse(
        readFileSync(join(cwd, "resources.json"), "utf8"),
    );
    const home = realpathSync(join(cwd, ".home"));
    assert.equal(resources.home, home);
    assert.equal(resources.agentDir, join(home, ".pi", "agent"));
    assert.match(resources.prompt, /ancestor-instructions/);
    assert.match(resources.prompt, /workspace-instructions/);
    assert.ok(resources.tools.includes("read"));
});

test("service requires its explicit key even with other credentials available", async (t) => {
    await setup(t);
    put(
        join(process.env.PI_CODING_AGENT_DIR, "auth.json"),
        JSON.stringify({ anthropic: { type: "api_key", key: "fake" } }),
    );
    process.env.ANTHROPIC_API_KEY = "fake";
    const { createPiApp } = await import("../src/server.ts");
    assert.equal(process.env.PI_API_KEY, "offline-placeholder");
    delete process.env.PI_API_KEY; // 模拟启动时未配置服务凭证。
    assert.throws(() => createPiApp("pi"), /PI_API_KEY is required/);
    const { configuredModel } = await import("../src/model.ts");
    const { model, modelRuntime } = await configuredModel("only-this-key");
    assert.equal(
        (await modelRuntime.getAuth(model)).auth.apiKey,
        "only-this-key",
    );
});
