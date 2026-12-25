import type { DatabaseSync } from "node:sqlite";
import type { PendingDeposits } from "@starknet-innovation/qsb-sdk";

export function pending(db: DatabaseSync): PendingDeposits {
  db.exec("CREATE TABLE IF NOT EXISTS deposits (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
  const read = db.prepare("SELECT data FROM deposits WHERE id = ?");
  const insert = db.prepare("INSERT INTO deposits VALUES (?, ?) ON CONFLICT(id) DO NOTHING");
  const remove = db.prepare("DELETE FROM deposits WHERE id = ?");
  return {
    async get(id) {
      const row = read.get(id);
      return row && JSON.parse(String(row.data));
    },
    async set(id, deposit) {
      const data = JSON.stringify(deposit);
      insert.run(id, data);
      if (read.get(id)?.data !== data) throw new Error("Different deposit already pending");
    },
    async delete(id) {
      remove.run(id);
    },
  };
}
