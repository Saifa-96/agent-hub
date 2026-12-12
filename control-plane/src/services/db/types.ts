export interface Workspace {
    id: string;
    user_id: string;
    name: string;
    slug: string | null;
    visibility: string;
    is_system: boolean;
    status: string;
    created_at: Date;
}

export interface WorkspaceConfig {
    agent_type: string;
    compute_resources: Record<string, unknown>;
}
