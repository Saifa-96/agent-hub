import type { Workspace } from "../../services/db/workspaces.js";

export function toApiWorkspace(workspace: Workspace, owner: string) {
    const { id, name, slug, visibility, is_system, status, created_at } =
        workspace;
    return {
        id,
        name,
        slug,
        visibility,
        is_system,
        status,
        created_at,
        owner,
        access: "owner",
    };
}
