import { serve } from "@hono/node-server";
import { createPiApp } from "./server.js";

const PORT = Number(process.env.PORT) || 3001;
const AGENT_TYPE = process.env.AGENT_TYPE || "pi";
const app = createPiApp(AGENT_TYPE);

// ── 启动 ──

const httpServer = serve({ fetch: app.fetch, port: PORT }, (info) => {
    console.log(`[entry] agent-pi listening on http://localhost:${info.port}`);
    console.log(
        `[entry] Try: curl -N localhost:${info.port}/chat -H 'Content-Type: application/json' -d '{"message":"你好"}'`,
    );
});

function shutdown() {
    httpServer.close();
    if ("closeAllConnections" in httpServer) httpServer.closeAllConnections();
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
