import {
    createAgentSession,
    SessionManager,
    type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";
import { formatAttachmentNote, writeInputAttachments } from "@agent-hub/types";
import { WORKSPACE_DIR } from "./config.js";
import { configuredModel } from "./model.js";
import type { ChatRequest } from "./types.js";

export async function chat(
    body: ChatRequest,
    key: string,
    onStarted: (id: string) => Promise<void>,
    onEvent: (event: AgentSessionEvent) => void,
) {
    const id = body.session_id;
    let sessionManager: SessionManager | undefined;
    if (id !== undefined) {
        const path = SessionManager.findById(WORKSPACE_DIR, id);
        if (!path) throw new Error(`Session not found: ${id}`);
        sessionManager = SessionManager.open(path, undefined, WORKSPACE_DIR);
        if (sessionManager.getSessionId() !== id)
            throw new Error(`Session ID mismatch: ${id}`);
    }
    const { session } = await createAgentSession({
        ...(await configuredModel(key)),
        cwd: WORKSPACE_DIR,
        sessionManager,
    });
    let unsubscribe: (() => void) | undefined;
    try {
        await onStarted(session.sessionId);
        const written = writeInputAttachments(body.images, {
            workspaceDir: WORKSPACE_DIR,
            sessionId: session.sessionId,
        });
        let failed = false;
        unsubscribe = session.subscribe((event) => {
            if (
                event.type === "message_end" &&
                event.message.role === "assistant"
            )
                failed = event.message.stopReason === "error";
            onEvent(event);
        });
        await session.prompt(body.message + formatAttachmentNote(written), {
            images: body.images?.map((img) => ({
                type: "image",
                data: img.data,
                mimeType: img.media_type,
            })),
        });
        if (failed) throw new Error("Pi prompt failed");
    } finally {
        unsubscribe?.();
        session.dispose();
    }
}
