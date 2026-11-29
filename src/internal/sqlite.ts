import * as nodeFs from "node:fs"
import * as nodePath from "node:path"
import { DatabaseSync } from "node:sqlite"

export interface SqliteHandle {
  readonly db: DatabaseSync
  readonly close: () => void
}

export function openHubSqlite(filePath: string): SqliteHandle {
  if (filePath !== ":memory:") {
    nodeFs.mkdirSync(nodePath.dirname(filePath), { recursive: true })
  }
  const db = new DatabaseSync(filePath)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS kv (
      namespace TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (namespace, key)
    );
  `)
  return {
    db,
    close: () => db.close()
  }
}

export function kvGet<T>(handle: SqliteHandle, namespace: string, key: string): T | undefined {
  const row = handle.db
    .prepare("SELECT value_json FROM kv WHERE namespace = ? AND key = ?")
    .get(namespace, key) as { value_json: string } | undefined
  if (!row) return undefined
  return JSON.parse(row.value_json) as T
}

export function kvPut(handle: SqliteHandle, namespace: string, key: string, value: unknown): void {
  handle.db
    .prepare(
      "INSERT INTO kv (namespace, key, value_json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(namespace, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at"
    )
    .run(namespace, key, JSON.stringify(value), Date.now())
}

export function kvDelete(handle: SqliteHandle, namespace: string, key: string): void {
  handle.db.prepare("DELETE FROM kv WHERE namespace = ? AND key = ?").run(namespace, key)
}

export function kvList<T>(handle: SqliteHandle, namespace: string, prefix?: string): Array<T> {
  if (prefix !== undefined) {
    const rows = handle.db
      .prepare("SELECT value_json FROM kv WHERE namespace = ? AND key LIKE ? ORDER BY key ASC")
      .all(namespace, `${prefix}%`) as Array<{ value_json: string }>
    return rows.map((r) => JSON.parse(r.value_json) as T)
  }
  const rows = handle.db
    .prepare("SELECT value_json FROM kv WHERE namespace = ? ORDER BY key ASC")
    .all(namespace) as Array<{ value_json: string }>
  return rows.map((r) => JSON.parse(r.value_json) as T)
}
