import { pool } from "./db/pool.js";
import { getWorkspaceConfig } from "./db/workspaces.js";

export function buildWorkspaceSpec(
    config: Awaited<ReturnType<typeof getWorkspaceConfig>>,
    version: number,
) {
    // Only the static branch is implemented; it has no replicas field.
    return {
        agentType: config?.agent_type || "pi",
        resources: config?.compute_resources ?? {},
        version,
        runtimeMode: "static",
    };
}

export async function placeWorkspace(
    workspaceId: string,
    environmentId = "builtin",
) {
    const config = await getWorkspaceConfig(workspaceId);
    const spec = buildWorkspaceSpec(config, 1);
    await pool.query(
        `INSERT INTO workspace_placements
             (workspace_id, environment_id, desired_phase, spec, spec_version, observed_version)
         VALUES ($1, $2, 'running', $3, 1, 0)
         ON CONFLICT (workspace_id) DO UPDATE
           SET environment_id = EXCLUDED.environment_id, desired_phase = 'running',
               spec_version = workspace_placements.spec_version + 1,
               spec = jsonb_set(EXCLUDED.spec, '{version}',
                                to_jsonb(workspace_placements.spec_version + 1))`,
        [workspaceId, environmentId, JSON.stringify(spec)],
    );
    await pool.query(
        "UPDATE workspace_config SET environment_id = $2 WHERE workspace_id = $1",
        [workspaceId, environmentId],
    );
}
