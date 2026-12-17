import { DatabaseSync } from "node:sqlite";
import type { AuthorizationStore } from "@starknet-innovation/qsb-sdk";

export function journal(path: string) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS claims (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  const read = db.prepare("SELECT value FROM claims WHERE key = ?");
  const insert = db.prepare("INSERT INTO claims VALUES (?, ?) ON CONFLICT(key) DO NOTHING");
  const authorizations: AuthorizationStore = {
    async get(key) {
      return read.get(key)?.value as string | undefined;
    },
    async claim(key, value) {
      insert.run(key, value);
      if (read.get(key)?.value !== value) throw new Error("Conflicting one-time authorization");
    },
  };
  return { db, authorizations };
}
