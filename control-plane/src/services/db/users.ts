import { pool } from "./pool.js";

export async function getUser(id: string) {
    const { rows } = await pool.query<{ id: string; username: string; role: string }>(
        "SELECT id, username, role FROM users WHERE id = $1",
        [id],
    );
    return rows[0] ?? null;
}
