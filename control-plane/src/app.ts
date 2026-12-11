import { Hono } from "hono";
import { verify } from "hono/jwt";
import type { AppEnv } from "./lib/types.js";
import workspacesReadRoutes from "./routes/workspaces/read.js";
import workspacesWriteRoutes from "./routes/workspaces/write.js";
import { pool } from "./services/db/pool.js";

export function createApp(jwtSecret: string) {
    if (!jwtSecret) throw new Error("JWT_SECRET is required");
    const app = new Hono<AppEnv>();
    app.use("/*", async (c, next) => {
        const token = /^Bearer (\S+)$/i.exec(
            c.req.header("Authorization") ?? "",
        )?.[1];
        if (!token) return c.json({ error: "Unauthorized" }, 401);
        const claims = await verify(token, jwtSecret, "HS256").catch(
            () => null,
        );
        if (
            !claims ||
            typeof claims.sub !== "string" ||
            typeof claims.exp !== "number"
        )
            return c.json({ error: "Unauthorized" }, 401);

        const {
            rows: [user],
        } = await pool.query<{ id: string; username: string }>(
            "SELECT id, username FROM users WHERE id = $1 AND role <> 'system'",
            [claims.sub],
        );
        if (!user) return c.json({ error: "Unauthorized" }, 401);
        c.set("user", { sub: user.id, username: user.username });
        await next();
    });
    app.route("/api/workspaces", workspacesReadRoutes);
    app.route("/api/workspaces", workspacesWriteRoutes);
    return app;
}
