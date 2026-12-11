import { getEnvironmentForUser } from "./db/environments.js";

type PlacementDecision =
    | { ok: true; environmentId: string }
    | { ok: false; error: string };

export async function chooseEnvironment(opts: {
    userId: string;
    requestedEnvironmentId?: string;
}): Promise<PlacementDecision> {
    const targetId = opts.requestedEnvironmentId || "builtin";
    const env = await getEnvironmentForUser(targetId, opts.userId);
    if (!env)
        return {
            ok: false,
            error: `Environment '${targetId}' not found or not accessible`,
        };
    if (targetId !== "builtin" || !env.is_builtin)
        return {
            ok: false,
            error: "Only the built-in environment is supported",
        };
    return { ok: true, environmentId: env.id };
}
