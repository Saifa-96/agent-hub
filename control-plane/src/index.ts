import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { initDb } from "./services/db/pool.js";

const app = createApp(process.env.JWT_SECRET ?? "");
await initDb();
serve({ fetch: app.fetch, port: Number(process.env.PORT || 3000) });
