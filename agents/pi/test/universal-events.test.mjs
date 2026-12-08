import assert from "node:assert/strict";
import test from "node:test";
import { UniversalEventTranslator } from "../src/universal-events.ts";

test("reasoning and text deltas keep distinct item lifecycles", () => {
    const translator = new UniversalEventTranslator("session");
    const [start, delta] = translator.translate({
        type: "message_update",
        assistantMessageEvent: { type: "thinking_delta", delta: "thinking" },
    });
    assert.equal(start.type, "item.started");
    assert.equal(delta.item_id, start.item.item_id);

    const [completed, next, text] = translator.translate({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "answer" },
    });
    assert.equal(completed.type, "item.completed");
    assert.equal(completed.item.item_id, delta.item_id);
    assert.deepEqual(completed.item.content, [
        { type: "reasoning", text: "thinking" },
    ]);
    assert.notEqual(next.item.item_id, start.item.item_id);
    assert.equal(text.item_id, next.item.item_id);

    const [last] = translator.finalize();
    assert.equal(last.item.item_id, text.item_id);
    assert.deepEqual(last.item.content, [{ type: "text", text: "answer" }]);
    assert.deepEqual(translator.finalize(), []);
});

test("tool execution events emit start, tool_call completion and tool_result once", () => {
    const translator = new UniversalEventTranslator("session");
    const [started] = translator.translate({
        type: "tool_execution_start",
        toolCallId: "call_1",
        toolName: "read",
        args: { path: "sample.txt" },
    });
    assert.equal(started.type, "item.started");
    assert.equal(started.item.kind, "tool_call");
    assert.equal(started.item.status, "in_progress");
    assert.equal(started.item.content[0].call_id, "call_1");

    const [callDone, resultDone] = translator.translate({
        type: "tool_execution_end",
        toolCallId: "call_1",
        toolName: "read",
        result: "fixture contents",
        isError: false,
    });
    assert.equal(callDone.type, "item.completed");
    assert.equal(callDone.item.item_id, started.item.item_id);
    assert.equal(callDone.item.status, "completed");
    assert.equal(resultDone.type, "item.completed");
    assert.equal(resultDone.item.kind, "tool_result");
    assert.equal(resultDone.item.status, "completed");
    assert.equal(resultDone.item.content[0].output, "fixture contents");
    assert.equal(resultDone.item.content[0].is_error, false);

    assert.deepEqual(
        translator.translate({
            type: "tool_execution_end",
            toolCallId: "call_1",
            toolName: "read",
            result: "duplicate",
            isError: false,
        }),
        [],
    );
});
