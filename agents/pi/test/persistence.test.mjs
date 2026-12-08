import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    rmSync,
    readFileSync,
    realpathSync,
    readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setup } from "./fixture.mjs";

test("pre-output model error sends the prompt once and completed history survives cold load", async (t) => {
    const { chat, restart, cwd } = await setup(t);
    const [first] = await Array.fromAsync(await chat("original"));
    const id = first.session_id;
    const failed = await Array.fromAsync(await chat("offline-fail", id));
    assert.equal(failed.at(-1).reason, "error");
    restart();
    const next = await Array.fromAsync(await chat("next", id));
    const delta = next.find((e) => e.type === "item.delta").delta.text;
    assert.match(delta, /^original\|(?:offline-fail\|)?next$/);
    assert.equal(next.at(-1).reason, "completed");
    assert.equal(
        readFileSync(join(cwd, "model-calls"), "utf8"),
        "original\noffline-fail\nnext\n",
    );
});

test("native sessions stay inside the configured workspace across service restarts", (t) => {
    const temp = realpathSync(mkdtempSync(join(tmpdir(), "pi-restart-")));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const a = join(temp, "a");
    const b = join(temp, "b");
    mkdirSync(a);
    mkdirSync(b);

    const [first] = chatAfterBoot(a, "saved");
    const id = first.session_id;
    const sessions = join(a, ".home", ".pi", "agent", "sessions");
    const files = readdirSync(sessions, { recursive: true });
    assert.ok(files.some((name) => name.endsWith(`_${id}.jsonl`)));

    const rejected = chatAfterBoot(b, "outside", id);
    assert.deepEqual(
        rejected.map((e) => e.type),
        ["error", "session.ended"],
    );
    assert.ok(rejected[0].message.includes(id));
    const resumed = chatAfterBoot(a, "again", id);
    assert.equal(resumed[0].session_id, id);
    assert.equal(
        resumed.find((e) => e.type === "item.delta").delta.text,
        "saved|again",
    );
    assert.equal(resumed.at(-1).reason, "completed");
});

test("workspace config is read at module load and defaults to /workspace", async () => {
    const original = process.env.WORKSPACE_DIR;
    try {
        for (const [i, directory] of [undefined, "", "/configured"].entries()) {
            if (directory === undefined) delete process.env.WORKSPACE_DIR;
            else process.env.WORKSPACE_DIR = directory;
            const url = new URL(`../src/config.ts?boot=${i}`, import.meta.url);
            const config = await import(url);
            process.env.WORKSPACE_DIR = "/changed-after-import";
            assert.equal(config.WORKSPACE_DIR, directory || "/workspace");
        }
    } finally {
        if (original === undefined) delete process.env.WORKSPACE_DIR;
        else process.env.WORKSPACE_DIR = original;
    }
});

test("unknown native ID fails before creating a session or prompting", async (t) => {
    const { chat, cwd } = await setup(t);
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const id = crypto.randomUUID();
    const absent = await Array.fromAsync(await chat("unknown", id));
    assert.deepEqual(
        absent.map((e) => e.type),
        ["error", "session.ended"],
    );
    assert.equal(absent[0].message, `Session not found: ${id}`);
    assert.equal(absent.at(-1).reason, "error");
    assert.deepEqual(await SessionManager.list(cwd), []);
    assert.equal(existsSync(join(cwd, "model-calls")), false);
});

function chatAfterBoot(cwd, message, session_id) {
    const home = join(cwd, ".home");
    mkdirSync(home, { recursive: true });
    const server = new URL("../src/server.ts", import.meta.url).href;
    const model = new URL("./offline-model.mjs", import.meta.url).href;
    const stdout = execFileSync(
        process.execPath,
        [
            "--import",
            import.meta.resolve("tsx"),
            "--input-type=module",
            "-e",
            `import ${JSON.stringify(model)};
         import { createPiApp } from ${JSON.stringify(server)};
         const res = await createPiApp("pi").request("/chat", {
             method: "POST", body: process.argv[1],
         });
         process.stdout.write(await res.text());`,
            JSON.stringify({ message, session_id }),
        ],
        {
            cwd,
            env: {
                PATH: process.env.PATH,
                HOME: home,
                WORKSPACE_DIR: cwd,
                PI_OFFLINE: "1",
                PI_API_KEY: "offline-placeholder",
            },
            encoding: "utf8",
        },
    );
    return stdout
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => JSON.parse(line.slice(6)));
}
