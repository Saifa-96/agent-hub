import {
    ModelRuntime,
    type CreateAgentSessionOptions,
} from "@earendil-works/pi-coding-agent";

export async function configuredModel(
    key: string,
): Promise<
    Required<Pick<CreateAgentSessionOptions, "modelRuntime" | "model">>
> {
    const provider = process.env.PI_MODEL_PROVIDER || "anthropic";
    const id = process.env.PI_MODEL_ID;
    const modelRuntime = await ModelRuntime.create({
        credentials: new InMemoryCredentialStore([
            [provider, { type: "api_key", key }],
        ]),
        modelsPath: null,
        refreshOnCreate: false,
    });
    const model = id
        ? modelRuntime.getModel(provider, id)
        : (await modelRuntime.getAvailable(provider))[0];
    if (!model) throw new Error("Configured pi model is unavailable");
    return { modelRuntime, model };
}

type ApiKeyCredential = {
    type: "api_key";
    key?: string;
    env?: Record<string, string>;
};

class InMemoryCredentialStore {
    private creds = new Map<string, ApiKeyCredential>();

    constructor(entries?: Array<[string, ApiKeyCredential]>) {
        if (entries) for (const [k, v] of entries) this.creds.set(k, v);
    }

    async read(providerId: string): Promise<ApiKeyCredential | undefined> {
        return this.creds.get(providerId);
    }

    async list(): Promise<
        readonly { providerId: string; type: "api_key" | "oauth" }[]
    > {
        return [...this.creds.entries()].map(([providerId, c]) => ({
            providerId,
            type: c.type,
        }));
    }

    async modify(
        providerId: string,
        fn: (
            current: ApiKeyCredential | undefined,
        ) => Promise<ApiKeyCredential | undefined>,
    ): Promise<ApiKeyCredential | undefined> {
        const next = await fn(this.creds.get(providerId));
        if (next !== undefined) this.creds.set(providerId, next);
        return this.creds.get(providerId);
    }

    async remove(providerId: string): Promise<void> {
        this.creds.delete(providerId);
    }

    async delete(providerId: string): Promise<void> {
        this.creds.delete(providerId);
    }
}
