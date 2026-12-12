import { verify } from "hono/jwt";

export async function verifyToken(token: string, secret: string) {
    const claims = await verify(token, secret, "HS256").catch(() => null);
    if (typeof claims?.sub !== "string" || typeof claims.exp !== "number")
        return null;
    return { sub: claims.sub };
}
