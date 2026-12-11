-- This baseline is for a NEW learning database, not an upgrade of a NAP database.
CREATE TABLE users (
    id text PRIMARY KEY,
    username text NOT NULL UNIQUE,
    display_name text NOT NULL,
    role text NOT NULL DEFAULT 'user'
);

CREATE TABLE environments (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name text NOT NULL,
    kind text NOT NULL,
    status text NOT NULL DEFAULT 'pending',
    visibility text NOT NULL DEFAULT 'private',
    is_builtin boolean NOT NULL DEFAULT false
);

INSERT INTO users (id, username, display_name, role)
VALUES ('system', '__system__', 'System', 'system');
INSERT INTO environments (id, user_id, name, kind, status, visibility, is_builtin)
VALUES ('builtin', 'system', 'Built-in', 'kubernetes', 'online', 'public', true);

CREATE TABLE workspaces (
    id text PRIMARY KEY,
    user_id text NOT NULL REFERENCES users(id),
    name text NOT NULL,
    slug text,
    visibility text NOT NULL DEFAULT 'private',
    is_system boolean NOT NULL DEFAULT false,
    status text NOT NULL DEFAULT 'running',
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE workspace_config (
    workspace_id text PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    agent_type text NOT NULL,
    compute_resources jsonb NOT NULL DEFAULT '{}',
    environment_id text REFERENCES environments(id)
);

-- One placement per workspace. CP writes desired state; the runner will report observations.
CREATE TABLE workspace_placements (
    workspace_id text PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    environment_id text NOT NULL REFERENCES environments(id),
    desired_phase text NOT NULL,
    spec jsonb NOT NULL,
    spec_version integer NOT NULL DEFAULT 1,
    observed_phase text,
    observed_version integer,
    endpoint jsonb,
    message text,
    reported_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_workspace_placements_environment ON workspace_placements (environment_id);
