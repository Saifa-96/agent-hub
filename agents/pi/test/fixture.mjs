import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import {
    mkdirSync,
    mkdtempSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";

// Each test file is a process: keep its boot path stable, but reset its contents per test.
const suite = realpathSync(mkdtempSync(join(tmpdir(), "pi-sdk-")));
after(() => rmSync(suite, { recursive: true, force: true }));

export async function* events(response) {
    assert.equal(response.status, 200);
    let text = "";
    for await (const part of response.body.pipeThrough(
        new TextDecoderStream(),
    )) {
        text += part;
        let end = text.indexOf("\n\n");
        while (end >= 0) {
            const data = text
                .slice(0, end)
                .split("\n")
                .find((s) => s.startsWith("data: "));
            text = text.slice(end + 2);
            if (data) yield JSON.parse(data.slice(6));
            end = text.indexOf("\n\n");
        }
    }
}

export async function setup(t) {
    const originalEnv = process.env;
    const originalHome = originalEnv.HOME;
    const originalCwd = process.cwd();
    const temp = join(suite, "case");
    mkdirSync(temp);
    let cleanupServer = () => {};
    t.after(() => {
        try {
            cleanupServer();
        } finally {
            process.chdir(originalCwd);
            process.env = originalEnv;
            if (originalHome === undefined) delete originalEnv.HOME;
            else originalEnv.HOME = originalHome;
            rmSync(temp, { recursive: true, force: true });
        }
    });
    const cwd = join(temp, "workspace");
    mkdirSync(cwd);
    // os.homedir() reads the native environment even after process.env is replaced.
    originalEnv.HOME = join(cwd, ".home");
    process.env = {
        PATH: originalEnv.PATH,
        PI_OFFLINE: "1",
    };
    configureWorkspace(cwd);
    assert.equal(homedir(), process.env.HOME);
    const { VERSION } = await import("@earendil-works/pi-coding-agent");
    assert.equal(VERSION, "1.5.2");
    await import("./offline-model.mjs");
    const { createPiApp } = await import("../src/server.ts");
    const create = () => {
        process.env.PI_API_KEY = "offline-placeholder";
        return createPiApp("pi");
    };
    const launches = [];
    const capture = ({ process: child }) => launches.push(child);
    const channelRef = channel("child_process");
    channelRef.subscribe(capture);
    let app = create();
    const restart = () => {
        app = create();
    };
    cleanupServer = () => {
        channelRef.unsubscribe(capture);
        assert.deepEqual(
            launches.map((child) => child.spawnargs),
            [],
        );
    };
    const post = (path, body, signal) =>
        app.request(path, {
            method: "POST",
            body: JSON.stringify(body),
            signal,
        });
    const chat = async (message, session_id, signal) =>
        events(await post("/chat", { message, session_id }, signal));
    return { app, post, chat, restart, cwd, temp };
}

export function put(path, text) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
}

export function configureWorkspace(directory) {
    const cwd = realpathSync(directory);
    process.env.HOME = join(cwd, ".home");
    process.env.PI_CODING_AGENT_DIR = join(cwd, ".home", ".pi", "agent");
    process.env.WORKSPACE_DIR = cwd;
    mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
    process.chdir(cwd);
}
