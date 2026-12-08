import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { events, put, setup } from "./fixture.mjs";

test("each turn releases its SDK session and resumes the same history by ID", async (t) => {
    const { chat, post } = await setup(t);
    const { AgentSession } = await import("@earendil-works/pi-coding-agent");
    const disposed = t.mock.method(AgentSession.prototype, "dispose");
    const subscribe = AgentSession.prototype.subscribe;
    const unsubscribed = [];
    t.mock.method(AgentSession.prototype, "subscribe", function (listener) {
        const unsubscribe = subscribe.call(this, listener);
        return () => {
            unsubscribe();
            unsubscribed.push(this);
        };
    });

    const first = await Array.fromAsync(await chat("one"));
    assert.deepEqual(
        first.map((event) => event.type),
        [
            "session.started",
            "item.started",
            "item.delta",
            "item.completed",
            "session.ended",
        ],
    );
    const id = first[0].session_id;
    assert.ok(id);
    assert.equal(first.at(-1).reason, "completed");
    assert.equal(disposed.mock.callCount(), 1);
    assert.deepEqual(unsubscribed, [disposed.mock.calls[0].this]);

    const { held } = await import("./offline-model.mjs");
    const second = await chat("hold", id);
    try {
        assert.equal((await second.next()).value.session_id, id);
        assert.equal((await second.next()).value.type, "item.started");
        assert.equal((await second.next()).value.delta.text, "one|hold");
        assert.equal(
            (await post("/chat", { message: "overlap", session_id: id }))
                .status,
            409,
        );
    } finally {
        held.resolve();
    }
    assert.equal((await Array.fromAsync(second)).at(-1).reason, "completed");
    assert.equal(disposed.mock.callCount(), 2);
    assert.deepEqual(
        unsubscribed,
        disposed.mock.calls.map((call) => call.this),
    );
    assert.notEqual(unsubscribed[0], unsubscribed[1]);
});

test("service exposes chat without interrupt or reconnect routes", async (t) => {
    const { post, app } = await setup(t);
    const info = await (await app.request("/info")).json();
    assert.equal(info.capabilities.reconnect, false);
    assert.equal((await post("/interrupt", {})).status, 404);
    assert.equal((await post("/reconnect", {})).status, 404);
});

test("image input carries the original pixels and workspace attachment path", async (t) => {
    const { post, cwd, temp } = await setup(t);
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const sessionDir = SessionManager.create(cwd).getSessionDir();
    process.env.WORKSPACE_DIR = temp;
    const image = {
        media_type: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4b2QEAAOXAWT4h6ELAAAAAElFTkSuQmCC",
    };
    const result = await Array.fromAsync(
        events(await post("/chat", { message: "look", images: [image] })),
    );
    const id = result[0].session_id;
    assert.ok(SessionManager.findById(cwd, id, sessionDir));
    const path = join(cwd, ".attachments", id, "img_0.png");
    assert.equal(readFileSync(path).toString("base64"), image.data);
    assert.ok(
        result.find((e) => e.type === "item.delta").delta.text.includes(path),
    );
    assert.deepEqual(
        JSON.parse(readFileSync(join(cwd, "image.json"), "utf8")),
        { type: "image", mimeType: image.media_type, data: image.data },
    );
});

test("reasoning and tool execution precede the final text on SSE", async (t) => {
    const { chat, cwd } = await setup(t);
    put(join(cwd, "sample.txt"), "fixture contents");
    const result = await Array.fromAsync(await chat("inspect-file"));
    const completed = result
        .filter((e) => e.type === "item.completed")
        .map((e) => e.item);
    assert.deepEqual(
        completed.map((item) => item.content[0].type),
        ["reasoning", "tool_call", "tool_result", "text"],
    );
    assert.equal(
        completed[1].content[0].call_id,
        completed[2].content[0].call_id,
    );
    assert.match(completed[2].content[0].output, /fixture contents/);
    assert.equal(result.at(-1).reason, "completed");
});
