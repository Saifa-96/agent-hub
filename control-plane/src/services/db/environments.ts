import { pool } from "./pool.js";

export async function getEnvironmentForUser(id: string, userId: string) {
    // This stage has no team grants; private and public environments keep their real visibility.
    const { rows } = await pool.query<{ id: string; is_builtin: boolean }>(
        `SELECT id, is_builtin FROM environments
          WHERE id = $1 AND (user_id = $2 OR visibility = 'public')`,
        [id, userId],
    );
    return rows[0] ?? null;
}
