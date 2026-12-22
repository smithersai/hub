/**
 * `SqlExecutor` over Cloudflare Durable Object SQLite.
 *
 * Pass `ctx.storage` itself: `transactionSync` is what makes a multi-key change
 * all-or-nothing when a statement throws.
 */
import type { SqlExecutor } from "../MetadataStore.vibe"
import { scanEnd } from "./scanEnd.ts"

export interface DurableSqlStorage {
  readonly sql: {
    exec(query: string, ...bindings: Array<unknown>): { toArray(): Array<Record<string, unknown>> }
  }
  transactionSync<A>(body: () => A): A
}

const PUT = "INSERT INTO hub_kv (ns, k, v) VALUES (?, ?, ?) ON CONFLICT(ns, k) DO UPDATE SET v = excluded.v"

export function makeDurableSqlExecutor(storage: DurableSqlStorage): SqlExecutor {
  const { sql } = storage
  // WITHOUT ROWID: a new key bills one row written, not a table row plus an index row.
  // Created by the first write, so reading an object that holds nothing leaves it holding nothing.
  let ready = sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hub_kv'").toArray().length > 0
  const create = (): void => {
    if (ready) return
    sql.exec("CREATE TABLE IF NOT EXISTS hub_kv (ns TEXT NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, PRIMARY KEY (ns, k)) WITHOUT ROWID")
    ready = true
  }
  const query = (text: string, ...bindings: Array<unknown>): Array<Record<string, unknown>> => (ready ? sql.exec(text, ...bindings).toArray() : [])
  const set = (ns: string, key: string, value: string): void => {
    create()
    sql.exec(PUT, ns, key, value)
  }
  const read = (ns: string, key: string): string | undefined => {
    const row = query("SELECT v FROM hub_kv WHERE ns = ? AND k = ?", ns, key)[0]
    return row === undefined ? undefined : String(row["v"])
  }
  const swap = (ns: string, key: string, expected: string | undefined, next: string): boolean =>
    storage.transactionSync(() => {
      if (read(ns, key) !== expected) return false
      set(ns, key, next)
      return true
    })
  return {
    async get(ns, key) {
      return read(ns, key)
    },
    async getMany(ns, keys) {
      if (!ready || keys.length === 0) return keys.map(() => undefined)
      if (keys.length === 1) return [read(ns, keys[0]!)]
      const unique = [...new Set(keys)]
      const found = new Map<string, string>()
      // Cloudflare Durable Object SQLite allows up to 100 bound parameters per query (1 for `ns` + 90 keys).
      const CHUNK = 90
      for (let at = 0; at < unique.length; at += CHUNK) {
        const slice = unique.slice(at, at + CHUNK)
        const placeholders = slice.map(() => "?").join(",")
        const rows = sql.exec(`SELECT k, v FROM hub_kv WHERE ns = ? AND k IN (${placeholders})`, ns, ...slice).toArray()
        for (const row of rows) found.set(String(row["k"]), String(row["v"]))
      }
      return keys.map((key) => found.get(key))
    },
    async put(ns, key, value) {
      set(ns, key, value)
    },
    async createIfAbsent(ns, key, value) {
      return swap(ns, key, undefined, value)
    },
    async compareAndSwap(ns, key, expected, next) {
      return swap(ns, key, expected, next)
    },
    async del(ns, key) {
      query("DELETE FROM hub_kv WHERE ns = ? AND k = ?", ns, key)
    },
    async list(ns, prefix = "") {
      return query("SELECT v FROM hub_kv WHERE ns = ? AND substr(k, 1, length(?)) = ? ORDER BY k", ns, prefix, prefix)
        .map((row) => String(row["v"]))
    },
    async scan(ns, range) {
      const inside = range.after !== undefined && range.after >= range.prefix
      return query(
          `SELECT k, v FROM hub_kv WHERE ns = ? AND k ${inside ? ">" : ">="} ? AND k < ? ORDER BY k LIMIT ?`,
          ns,
          inside ? range.after : range.prefix,
          scanEnd(range.prefix),
          range.limit
        )
        .map((row) => ({ key: String(row["k"]), valueJson: String(row["v"]) }))
    },
    async atomic(transaction) {
      return storage.transactionSync(() => {
        for (const check of transaction.checks) if (read(check.namespace, check.key) !== check.expectedJson) return false
        for (const row of transaction.writes) set(row.namespace, row.key, row.valueJson)
        for (const row of transaction.deletes ?? []) query("DELETE FROM hub_kv WHERE ns = ? AND k = ?", row.namespace, row.key)
        return true
      })
    }
  }
}
