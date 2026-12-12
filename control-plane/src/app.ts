import { Hono } from "hono";
import type { AppEnv } from "./lib/types.js";
import workspacesReadRoutes from "./routes/workspaces/read.js";
import workspacesWriteRoutes from "./routes/workspaces/write.js";
import { verifyToken } from "./services/auth.js";
import { getUser } from "./services/db/users.js";

export function createApp(jwtSecret: string) {
    if (!jwtSecret) throw new Error("JWT_SECRET is required");
    const app = new Hono<AppEnv>();
    app.use("/*", async (c, next) => {
        const token = /^Bearer (\S+)$/i.exec(
            c.req.header("Authorization") ?? "",
        )?.[1];
        if (!token) return c.json({ error: "Unauthorized" }, 401);
        const claims = await verifyToken(token, jwtSecret);
        if (!claims) return c.json({ error: "Unauthorized" }, 401);
        const user = await getUser(claims.sub);
        if (!user || user.role === "system")
            return c.json({ error: "Unauthorized" }, 401);
        c.set("user", { sub: user.id, username: user.username });
        await next();
    });
    app.route("/api/workspaces", workspacesReadRoutes);
    app.route("/api/workspaces", workspacesWriteRoutes);
    return app;
}
