import { readdir, readFile } from "node:fs/promises";
import pg from "pg";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

export async function initDb() {
    const dir = new URL("../../../migrations/", import.meta.url);
    const files = (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort();
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
            id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()
        )`);
        await client.query("LOCK TABLE schema_migrations IN EXCLUSIVE MODE");
        const { rows } = await client.query<{ id: string }>("SELECT id FROM schema_migrations");
        const applied = new Set(rows.map(({ id }) => id));
        for (const file of files) {
            const id = file.slice(0, -4);
            if (applied.has(id)) continue;
            await client.query(await readFile(new URL(file, dir), "utf8"));
            await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [id]);
        }
        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        client.release();
    }
}
