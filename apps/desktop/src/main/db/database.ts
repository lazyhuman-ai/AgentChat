import BetterSqlite3 from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { dirname } from "node:path";
import { mkdirSync } from "node:fs";

import { runMigrations } from "./migrations";
import * as schema from "./schema";

export type AgentChatDb = ReturnType<typeof drizzle<typeof schema>>;

export function openAgentChatDatabase(dbPath: string): AgentChatDb {
  mkdirSync(dirname(dbPath), { recursive: true });

  const sqlite = new BetterSqlite3(dbPath);
  runMigrations(sqlite);

  return drizzle(sqlite, { schema });
}

