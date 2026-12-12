import { z } from "zod";

export const ApiWorkspaceSchema = z.object({
    id: z.string(),
    name: z.string(),
    slug: z.string().nullable(),
    visibility: z.string(),
    is_system: z.boolean(),
    owner: z.string(),
    access: z.literal("owner"),
    status: z.string(),
    created_at: z.string(),
});

export type ApiWorkspace = z.infer<typeof ApiWorkspaceSchema>;

export const WorkspaceCreateBodySchema = z.strictObject({
    name: z.string().trim().min(1),
    agent_type: z.literal("pi").optional(),
    environment_id: z.string().optional(),
});

export type WorkspaceCreateBody = z.infer<typeof WorkspaceCreateBodySchema>;
