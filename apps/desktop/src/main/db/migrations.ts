import type Database from "better-sqlite3";

const migrations = [
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS adapter_configs (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    command TEXT NOT NULL,
    args_json TEXT NOT NULL DEFAULT '[]',
    default_cwd TEXT,
    env_json TEXT,
    supports_mcp INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    kind TEXT NOT NULL,
    avatar TEXT,
    adapter_config_id TEXT,
    color TEXT NOT NULL,
    initials TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    project_path TEXT,
    created_by_user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    archived_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS group_members (
    group_id TEXT NOT NULL,
    member_type TEXT NOT NULL,
    member_id TEXT NOT NULL,
    role TEXT NOT NULL,
    joined_at INTEGER NOT NULL,
    archived_at INTEGER
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS group_members_unique
    ON group_members (group_id, member_type, member_id)`,
  `CREATE TABLE IF NOT EXISTS channels (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL,
    type TEXT NOT NULL,
    name TEXT NOT NULL,
    created_by_type TEXT NOT NULL,
    created_by_id TEXT NOT NULL,
    parent_channel_id TEXT,
    created_at INTEGER NOT NULL,
    archived_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS channels_group_idx ON channels (group_id)`,
  `CREATE TABLE IF NOT EXISTS channel_members (
    channel_id TEXT NOT NULL,
    member_type TEXT NOT NULL,
    member_id TEXT NOT NULL,
    joined_at INTEGER NOT NULL,
    archived_at INTEGER
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS channel_members_unique
    ON channel_members (channel_id, member_type, member_id)`,
  `CREATE TABLE IF NOT EXISTS workspace_sessions (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    adapter_config_id TEXT NOT NULL,
    cwd TEXT NOT NULL,
    status TEXT NOT NULL,
    terminal_id TEXT NOT NULL,
    process_id INTEGER,
    last_started_at INTEGER,
    last_seen_at INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS workspace_sessions_group_agent_unique
    ON workspace_sessions (group_id, agent_id)`,
  `CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    sender_type TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    source_workspace_session_id TEXT,
    body TEXT NOT NULL,
    body_format TEXT NOT NULL DEFAULT 'plain',
    attachment_json TEXT,
    reply_to_message_id TEXT,
    created_at INTEGER NOT NULL,
    edited_at INTEGER,
    deleted_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS messages_channel_created_idx ON messages (channel_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS delivery_receipts (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    workspace_session_id TEXT NOT NULL,
    status TEXT NOT NULL,
    reason TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    delivered_at INTEGER,
    failed_at INTEGER,
    skipped_at INTEGER,
    last_error TEXT,
    batch_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS delivery_receipts_workspace_status_created_idx
    ON delivery_receipts (workspace_session_id, status, created_at)`,
  `CREATE INDEX IF NOT EXISTS delivery_receipts_message_agent_idx
    ON delivery_receipts (message_id, agent_id)`,
  `CREATE TABLE IF NOT EXISTS delivery_batches (
    id TEXT PRIMARY KEY,
    workspace_session_id TEXT NOT NULL,
    group_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    status TEXT NOT NULL,
    message_count INTEGER NOT NULL,
    channel_count INTEGER NOT NULL,
    inline_bytes INTEGER NOT NULL,
    batch_file_path TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER,
    failed_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS channel_notes (
    id TEXT PRIMARY KEY,
    workspace_session_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    note TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS channel_notes_workspace_channel_unique
    ON channel_notes (workspace_session_id, channel_id)`,
  `CREATE TABLE IF NOT EXISTS message_blobs (
    id TEXT PRIMARY KEY,
    message_id TEXT,
    batch_id TEXT,
    kind TEXT NOT NULL,
    file_path TEXT NOT NULL,
    mime_type TEXT,
    byte_size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS agent_participants (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    alias TEXT NOT NULL,
    initials TEXT NOT NULL,
    color TEXT NOT NULL,
    created_by_user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    archived_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS agent_participants_group_idx ON agent_participants (group_id)`,
  `CREATE INDEX IF NOT EXISTS agent_participants_agent_idx ON agent_participants (agent_id)`,
  `ALTER TABLE adapter_configs ADD COLUMN name TEXT`,
  `ALTER TABLE adapter_configs ADD COLUMN mode TEXT NOT NULL DEFAULT 'tmux'`,
  `ALTER TABLE adapter_configs ADD COLUMN provider TEXT NOT NULL DEFAULT 'custom'`,
  `ALTER TABLE adapter_configs ADD COLUMN provider_version TEXT`,
  `ALTER TABLE adapter_configs ADD COLUMN last_probe_json TEXT`,
  `ALTER TABLE adapter_configs ADD COLUMN last_probed_at INTEGER`,
  `ALTER TABLE workspace_sessions ADD COLUMN participant_id TEXT`,
  `CREATE INDEX IF NOT EXISTS workspace_sessions_participant_idx ON workspace_sessions (participant_id)`,
  `ALTER TABLE workspace_sessions ADD COLUMN external_session_id TEXT`,
  `ALTER TABLE workspace_sessions ADD COLUMN external_session_meta_json TEXT`,
  `ALTER TABLE workspace_sessions ADD COLUMN archived_at INTEGER`,
  `ALTER TABLE messages ADD COLUMN sender_participant_id TEXT`,
  `ALTER TABLE messages ADD COLUMN sender_display_name TEXT`,
  `ALTER TABLE messages ADD COLUMN sender_initials TEXT`,
  `ALTER TABLE messages ADD COLUMN sender_color TEXT`,
  `ALTER TABLE delivery_receipts ADD COLUMN participant_id TEXT`,
  `ALTER TABLE delivery_batches ADD COLUMN participant_id TEXT`,
  `ALTER TABLE channel_notes ADD COLUMN participant_id TEXT`,
  `DROP INDEX IF EXISTS workspace_sessions_group_agent_unique`,
  `CREATE INDEX IF NOT EXISTS workspace_sessions_group_agent_idx ON workspace_sessions (group_id, agent_id)`
];

export function runMigrations(sqlite: Database.Database): void {
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.exec(migrations[0]);

  const applied = new Set(
    sqlite
      .prepare("SELECT version FROM schema_migrations")
      .all()
      .map((row) => (row as { version: number }).version)
  );

  const transaction = sqlite.transaction(() => {
    migrations.forEach((sql, index) => {
      const version = index + 1;

      if (applied.has(version)) {
        return;
      }

      sqlite.exec(sql);
      sqlite.prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(version, Date.now());
    });
  });

  transaction();
}
