import { Hono } from "hono";
import { WorkspaceCreateBodySchema } from "../../../../internal/types/api.js";
import type { AppEnv } from "../../lib/types.js";
import {
    createWorkspace,
    getWorkspace,
    updateWorkspace,
} from "../../services/db/workspaces.js";
import { chooseEnvironment } from "../../services/placement-decision.js";
import { placeWorkspace } from "../../services/placement.js";
import { toApiWorkspace } from "./_shared.js";

const write = new Hono<AppEnv>();

write.post("/", async (c) => {
    const currentUser = c.get("user");
    const parsed = WorkspaceCreateBodySchema.safeParse(
        await c.req.json().catch(() => undefined),
    );
    if (!parsed.success)
        return c.json({ error: "Invalid workspace request" }, 400);
    const body = parsed.data;

    const placement = await chooseEnvironment({
        userId: currentUser.sub,
        requestedEnvironmentId: body.environment_id,
    });
    if (!placement.ok) return c.json({ error: placement.error }, 400);

    const workspace = await createWorkspace(
        currentUser.sub,
        body.name,
        body.agent_type ?? "pi",
    );
    await placeWorkspace(workspace.id, placement.environmentId);
    await updateWorkspace(workspace.id, { status: "starting" });

    const updated = await getWorkspace(workspace.id);
    if (!updated) throw new Error("Workspace not found");
    return c.json(toApiWorkspace(updated, currentUser.username), 201);
});

export default write;
