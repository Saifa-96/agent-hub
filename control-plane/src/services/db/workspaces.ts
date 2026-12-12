import { randomUUID } from "node:crypto";
import { pool } from "./pool.js";

import type { Workspace, WorkspaceConfig } from "./types.js";

export async function createWorkspace(
    userId: string,
    name: string,
    agentType: string,
) {
    const id = randomUUID();
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        await client.query(
            "INSERT INTO workspaces (id, user_id, name) VALUES ($1, $2, $3)",
            [id, userId, name],
        );
        await client.query(
            "INSERT INTO workspace_config (workspace_id, agent_type) VALUES ($1, $2)",
            [id, agentType],
        );
        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
    const workspace = await getWorkspace(id);
    if (!workspace) throw new Error("Workspace not found");
    return workspace;
}

export async function getWorkspace(id: string): Promise<Workspace | null> {
    const { rows } = await pool.query<Workspace>(
        "SELECT * FROM workspaces WHERE id = $1",
        [id],
    );
    return rows[0] ?? null;
}

export async function getWorkspaceConfig(id: string) {
    const { rows } = await pool.query<WorkspaceConfig>(
        "SELECT agent_type, compute_resources FROM workspace_config WHERE workspace_id = $1",
        [id],
    );
    return rows[0] ?? null;
}

export async function updateWorkspace(
    id: string,
    update: Pick<Workspace, "status">,
) {
    await pool.query("UPDATE workspaces SET status = $2 WHERE id = $1", [
        id,
        update.status,
    ]);
}

export async function listWorkspaces(
    userId: string,
    opts: { search: string; limit: number },
) {
    const { rows } = await pool.query<Workspace & { owner_name: string }>(
        `SELECT w.*, u.username AS owner_name
           FROM workspaces w JOIN users u ON u.id = w.user_id
          WHERE w.user_id = $1 AND w.name ILIKE '%' || $2 || '%'
          ORDER BY w.created_at DESC, w.id LIMIT $3`,
        [userId, opts.search, opts.limit],
    );
    return rows;
}
