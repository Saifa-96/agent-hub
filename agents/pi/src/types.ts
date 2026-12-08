import type { ChatImageAttachment } from "@agent-hub/types";

export interface ChatRequest {
    message: string;
    session_id?: string;
    images?: ChatImageAttachment[];
    session_token?: string;
}
