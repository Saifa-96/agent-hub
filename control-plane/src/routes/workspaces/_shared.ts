import type { ApiWorkspace } from "../../../../internal/types/api.js";
import type { Workspace } from "../../services/db/types.js";

export function toApiWorkspace(workspace: Workspace, owner: string): ApiWorkspace {
    const { id, name, slug, visibility, is_system, status, created_at } =
        workspace;
    return {
        id,
        name,
        slug,
        visibility,
        is_system,
        status,
        created_at: created_at.toISOString(),
        owner,
        access: "owner",
    };
}
