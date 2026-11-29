import * as nodeFs from "node:fs"
import * as nodePath from "node:path"
import { DatabaseSync } from "node:sqlite"

export interface SqliteHandle {
  readonly db: DatabaseSync
  readonly close: () => void
}

export function openHubSqlite(filePath: string): SqliteHandle {
  if (filePath !== ":memory:") {
    nodeFs.mkdirSync(nodePath.dirname(filePath), { recursive: true, mode: 0o700 })
  }
  const db = new DatabaseSync(filePath)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS kv (
      namespace TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (namespace, key)
    );
  `)
  let closed = false
  return {
    db,
    close: () => {
      if (!closed) {
        closed = true
        db.close()
      }
    }
  }
}

export function kvGet(handle: SqliteHandle, namespace: string, key: string): string | undefined {
  const row = handle.db
    .prepare("SELECT value_json FROM kv WHERE namespace = ? AND key = ?")
    .get(namespace, key) as { value_json: string } | undefined
  return row?.value_json
}

export function kvPut(handle: SqliteHandle, namespace: string, key: string, valueJson: string): void {
  handle.db
    .prepare(
      "INSERT INTO kv (namespace, key, value_json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(namespace, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at"
    )
    .run(namespace, key, valueJson, Date.now())
}

export function kvCreateIfAbsent(handle: SqliteHandle, namespace: string, key: string, valueJson: string): boolean {
  const res = handle.db
    .prepare("INSERT OR IGNORE INTO kv (namespace, key, value_json, updated_at) VALUES (?, ?, ?, ?)")
    .run(namespace, key, valueJson, Date.now())
  return Number(res.changes) === 1
}

export function kvCompareAndSwap(
  handle: SqliteHandle,
  namespace: string,
  key: string,
  expectedJson: string | undefined,
  nextJson: string
): boolean {
  if (expectedJson === undefined) {
    return kvCreateIfAbsent(handle, namespace, key, nextJson)
  }
  const res = handle.db
    .prepare(
      "UPDATE kv SET value_json = ?, updated_at = ? WHERE namespace = ? AND key = ? AND value_json = ?"
    )
    .run(nextJson, Date.now(), namespace, key, expectedJson)
  return Number(res.changes) === 1
}

export function kvDelete(handle: SqliteHandle, namespace: string, key: string): void {
  handle.db.prepare("DELETE FROM kv WHERE namespace = ? AND key = ?").run(namespace, key)
}

/**
 * Literal binary prefix match — NEVER uses SQL `LIKE` (which treats `_` and `%` as wildcards
 * and performs ASCII case-folding by default).
 */
export function kvList(handle: SqliteHandle, namespace: string, prefix?: string): Array<string> {
  if (prefix !== undefined) {
    const rows = handle.db
      .prepare(
        "SELECT value_json FROM kv WHERE namespace = ? AND substr(key, 1, length(?)) = ? ORDER BY key ASC"
      )
      .all(namespace, prefix, prefix) as Array<{ value_json: string }>
    return rows.map((r) => r.value_json)
  }
  const rows = handle.db
    .prepare("SELECT value_json FROM kv WHERE namespace = ? ORDER BY key ASC")
    .all(namespace) as Array<{ value_json: string }>
  return rows.map((r) => r.value_json)
}
