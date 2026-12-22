import * as nodeFs from "node:fs"
import * as nodePath from "node:path"
import { DatabaseSync, type StatementSync } from "node:sqlite"
import { scanEnd } from "./scanEnd.ts"
import type { MetadataRow, MetadataScan, MetadataTransaction } from "../MetadataStore.vibe"

export interface SqliteHandle {
  readonly db: DatabaseSync
  readonly close: () => void
}

interface PreparedStatements {
  readonly get: StatementSync
  readonly put: StatementSync
  readonly createIfAbsent: StatementSync
  readonly del: StatementSync
  readonly listPrefix: StatementSync
  readonly listAll: StatementSync
  readonly scanGt: StatementSync
  readonly scanGe: StatementSync
}

const preparedCache = new WeakMap<DatabaseSync, PreparedStatements>()

function stmtsOf(db: DatabaseSync): PreparedStatements {
  let cached = preparedCache.get(db)
  if (cached !== undefined) return cached
  cached = {
    get: db.prepare("SELECT value_json FROM kv WHERE namespace = ? AND key = ?"),
    put: db.prepare(
      "INSERT INTO kv (namespace, key, value_json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(namespace, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at"
    ),
    createIfAbsent: db.prepare("INSERT OR IGNORE INTO kv (namespace, key, value_json, updated_at) VALUES (?, ?, ?, ?)"),
    del: db.prepare("DELETE FROM kv WHERE namespace = ? AND key = ?"),
    listPrefix: db.prepare("SELECT value_json FROM kv WHERE namespace = ? AND substr(key, 1, length(?)) = ? ORDER BY key ASC"),
    listAll: db.prepare("SELECT value_json FROM kv WHERE namespace = ? ORDER BY key ASC"),
    scanGt: db.prepare("SELECT key, value_json FROM kv WHERE namespace = ? AND key > ? AND key < ? ORDER BY key ASC LIMIT ?"),
    scanGe: db.prepare("SELECT key, value_json FROM kv WHERE namespace = ? AND key >= ? AND key < ? ORDER BY key ASC LIMIT ?")
  }
  preparedCache.set(db, cached)
  return cached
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
    PRAGMA cache_size = -65536;
    PRAGMA temp_store = MEMORY;
    CREATE TABLE IF NOT EXISTS kv (
      namespace TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (namespace, key)
    );
  `)
  stmtsOf(db)
  let closed = false
  return {
    db,
    close: () => {
      if (!closed) {
        closed = true
        preparedCache.delete(db)
        db.close()
      }
    }
  }
}

export function kvGet(handle: SqliteHandle, namespace: string, key: string): string | undefined {
  const row = stmtsOf(handle.db).get.get(namespace, key) as { value_json: string } | undefined
  return row?.value_json
}

export function kvPut(handle: SqliteHandle, namespace: string, key: string, valueJson: string): void {
  stmtsOf(handle.db).put.run(namespace, key, valueJson, Date.now())
}

export function kvCreateIfAbsent(handle: SqliteHandle, namespace: string, key: string, valueJson: string): boolean {
  const res = stmtsOf(handle.db).createIfAbsent.run(namespace, key, valueJson, Date.now())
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
  stmtsOf(handle.db).del.run(namespace, key)
}

/**
 * Literal binary prefix match — NEVER uses SQL `LIKE` (which treats `_` and `%` as wildcards
 * and performs ASCII case-folding by default).
 */
export function kvList(handle: SqliteHandle, namespace: string, prefix?: string): Array<string> {
  const stmts = stmtsOf(handle.db)
  if (prefix !== undefined) {
    const rows = stmts.listPrefix.all(namespace, prefix, prefix) as Array<{ value_json: string }>
    return rows.map((r) => r.value_json)
  }
  const rows = stmts.listAll.all(namespace) as Array<{ value_json: string }>
  return rows.map((r) => r.value_json)
}

export function kvGetMany(handle: SqliteHandle, namespace: string, keys: ReadonlyArray<string>): Array<string | undefined> {
  if (keys.length === 0) return []
  const read = stmtsOf(handle.db).get
  const out: Array<string | undefined> = new Array(keys.length)
  for (let i = 0; i < keys.length; i++) {
    const row = read.get(namespace, keys[i]!) as { value_json: string } | undefined
    out[i] = row?.value_json
  }
  return out
}

/** Range scan on the primary key. `scanEnd` is the first key after every key with the prefix. */
export function kvScan(handle: SqliteHandle, namespace: string, range: MetadataScan): Array<MetadataRow> {
  const inside = range.after !== undefined && range.after >= range.prefix
  const stmts = stmtsOf(handle.db)
  const stmt = inside ? stmts.scanGt : stmts.scanGe
  const rows = stmt.all(namespace, inside ? range.after! : range.prefix, scanEnd(range.prefix), range.limit) as Array<{ key: string; value_json: string }>
  return rows.map((row) => ({ key: row.key, valueJson: row.value_json }))
}

export function kvAtomic(handle: SqliteHandle, transaction: MetadataTransaction): boolean {
  const { db } = handle
  const stmts = stmtsOf(db)
  db.exec("BEGIN IMMEDIATE")
  try {
    const read = stmts.get
    for (const check of transaction.checks) {
      const row = read.get(check.namespace, check.key) as { value_json: string } | undefined
      if (row?.value_json !== check.expectedJson) {
        db.exec("ROLLBACK")
        return false
      }
    }
    const write = stmts.put
    const now = Date.now()
    for (const row of transaction.writes) write.run(row.namespace, row.key, row.valueJson, now)
    const remove = stmts.del
    for (const row of transaction.deletes ?? []) remove.run(row.namespace, row.key)
    db.exec("COMMIT")
    return true
  } catch (cause) {
    if (db.isTransaction) db.exec("ROLLBACK")
    throw cause
  }
}
