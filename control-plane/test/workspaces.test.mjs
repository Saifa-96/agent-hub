import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

// Opt in with a disposable PostgreSQL database. Never default to DATABASE_URL.
test("create, place, then list only the owner's workspaces", {
    skip:
        !process.env.CP_TEST_DATABASE_URL && "CP_TEST_DATABASE_URL is required",
}, async (t) => {
    const { default: pg } = await import("pg");
    const url = new URL(process.env.CP_TEST_DATABASE_URL);
    const admin = new pg.Client({ connectionString: url.href });
    await admin.connect();
    const schema = `cp_test_${randomUUID().replaceAll("-", "")}`;
    let created = false;
    let pool;
    const previous = process.env.DATABASE_URL;
    t.after(async () => {
        try {
            await pool?.end();
            if (created) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
        } finally {
            if (previous === undefined) delete process.env.DATABASE_URL;
            else process.env.DATABASE_URL = previous;
            await admin.end();
        }
    });
    await admin.query(`CREATE SCHEMA ${schema}`);
    created = true;
    url.searchParams.set("options", `-csearch_path=${schema}`);
    process.env.DATABASE_URL = url.href;
    const db = await import("../src/services/db/pool.ts");
    pool = db.pool;
    await db.initDb();
    await db.initDb();
    const { getWorkspace } = await import("../src/services/db/workspaces.ts");
    assert.equal(await getWorkspace("missing"), null);
    await pool.query(
        "INSERT INTO users(id, username, display_name) VALUES ('u1','one','One'), ('u2','two','Two')",
    );
    const secret = randomUUID();
    const { sign } = await import("hono/jwt");
    const { createApp } = await import("../src/app.ts");
    const app = createApp(secret);
    const path = "/api/workspaces";
    const headers = async (sub) => ({
        Authorization: `Bearer ${await sign({ sub, exp: Math.floor(Date.now() / 1000) + 60 }, secret, "HS256")}`,
        "Content-Type": "application/json",
    });
    // A new route is protected without adding another path-specific auth middleware.
    app.get("/api/test-whoami", (c) => c.json(c.get("user").sub));
    assert.equal((await app.request(path)).status, 401);
    for (const sub of ["system", "missing"]) {
        assert.equal((await app.request(path, { headers: await headers(sub) })).status, 401);
    }
    const asOne = await headers("u1");
    assert.equal((await app.request("/api/test-whoami")).status, 401);
    const who = await app.request("/api/test-whoami", { headers: asOne });
    assert.equal(who.status, 200);
    assert.equal(await who.json(), "u1");
    const post = (data) =>
        app.request(path, {
            method: "POST",
            headers: asOne,
            body: JSON.stringify(data),
        });
    const noPlacement = await post({
        name: "invalid",
        environment_id: "remote",
    });
    assert.equal(noPlacement.status, 400);
    assert.match((await noPlacement.json()).error, /Environment/);
    await pool.query(
        "UPDATE environments SET visibility = 'private' WHERE id = 'builtin'",
    );
    assert.equal((await post({ name: "not visible" })).status, 400);
    assert.equal((await pool.query("SELECT id FROM workspaces")).rowCount, 0);
    await pool.query(
        "UPDATE environments SET visibility = 'public' WHERE id = 'builtin'",
    );
    assert.equal((await post({ name: "invalid", user_id: "u2" })).status, 400);
    const response = await post({ name: "Notebook" });
    assert.equal(response.status, 201);
    const ws = await response.json();
    const { ApiWorkspaceSchema } = await import("../../internal/types/api.ts");
    assert.deepEqual(ApiWorkspaceSchema.parse(ws), ws);
    assert.equal(ws.owner, "one");
    assert.equal(ws.status, "starting");
    const { rows } = await pool.query(
        "SELECT environment_id, desired_phase, spec, spec_version, observed_version, observed_phase FROM workspace_placements WHERE workspace_id = $1",
        [ws.id],
    );
    assert.deepEqual(rows, [
        {
            environment_id: "builtin",
            desired_phase: "running",
            spec_version: 1,
            observed_version: 0,
            observed_phase: null,
            spec: {
                agentType: "pi",
                resources: {},
                version: 1,
                runtimeMode: "static",
            },
        },
    ]);
    const list = async (h) => (await app.request(path, { headers: h })).json();
    assert.deepEqual(await list(asOne), [ws]);
    assert.deepEqual(await list(await headers("u2")), []);

    // Re-applying to a known workspace bumps the spec without overwriting a runner observation.
    await pool.query(
        "UPDATE workspace_placements SET observed_version = 1 WHERE workspace_id = $1",
        [ws.id],
    );
    const { placeWorkspace } = await import("../src/services/placement.ts");
    await placeWorkspace(ws.id, "builtin");
    const versions = await pool.query(
        "SELECT spec_version, (spec->>'version')::int AS version, observed_version FROM workspace_placements WHERE workspace_id = $1",
        [ws.id],
    );
    assert.deepEqual(versions.rows, [
        { spec_version: 2, version: 2, observed_version: 1 },
    ]);

    // Failure injection only in this test's disposable schema.
    await pool.query(
        "ALTER TABLE workspace_placements ADD CONSTRAINT test_fail_place CHECK (false) NOT VALID",
    );
    assert.equal((await post({ name: "placement failed" })).status, 500);
    const partial =
        await pool.query(`SELECT w.status, c.environment_id, p.workspace_id AS placed
        FROM workspaces w JOIN workspace_config c ON c.workspace_id = w.id
        LEFT JOIN workspace_placements p ON p.workspace_id = w.id WHERE w.name = 'placement failed'`);
    assert.deepEqual(partial.rows, [
        { status: "running", environment_id: null, placed: null },
    ]);
    await pool.query(
        "ALTER TABLE workspace_config ADD CONSTRAINT test_fail_config CHECK (false) NOT VALID",
    );
    assert.equal((await post({ name: "config failed" })).status, 500);
    assert.equal(
        (
            await pool.query(
                "SELECT id FROM workspaces WHERE name = 'config failed'",
            )
        ).rowCount,
        0,
    );
});
