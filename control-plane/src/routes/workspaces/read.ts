import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../lib/types.js";
import { listWorkspaces } from "../../services/db/workspaces.js";
import { toApiWorkspace } from "./_shared.js";

const read = new Hono<AppEnv>();
const listQuery = z.object({
    search: z.string().default(""),
    limit: z.coerce.number().int().min(1).max(200).default(200),
});

read.get("/", async (c) => {
    const currentUser = c.get("user");
    const query = listQuery.safeParse(c.req.query());
    if (!query.success)
        return c.json({ error: "Invalid workspace list query" }, 400);
    const rows = await listWorkspaces(currentUser.sub, query.data);
    return c.json(
        rows.map((workspace) =>
            toApiWorkspace(workspace, workspace.owner_name),
        ),
    );
});

export default read;
