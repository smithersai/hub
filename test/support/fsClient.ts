import { encodeCommit, encodeTree, hashObject, parseCommit, parseTree, type TreeItem } from "../../src/internal/gitObject.ts"
import { type RawObject, writePack } from "../../src/internal/gitPack.ts"

export type Files = Readonly<Record<string, string>>

/** Git objects by ID, built without the git binary. */
export class Client {
  readonly objects = new Map<string, RawObject>()
  private tick = 1_700_000_000

  put(object: RawObject): string {
    const oid = hashObject(object.kind, object.bytes)
    this.objects.set(oid, object)
    return oid
  }
  tree(files: Files): string {
    const items: Array<TreeItem> = []
    const folders = new Map<string, Record<string, string>>()
    for (const [path, content] of Object.entries(files)) {
      const slash = path.indexOf("/")
      if (slash < 0) items.push({ name: path, mode: 0o100644, oid: this.put({ kind: "blob", bytes: Buffer.from(content) }) })
      else (folders.get(path.slice(0, slash)) ?? folders.set(path.slice(0, slash), {}).get(path.slice(0, slash))!)[path.slice(slash + 1)] = content
    }
    for (const [name, inner] of folders) items.push({ name, mode: 0o040000, oid: this.tree(inner) })
    return this.put({ kind: "tree", bytes: encodeTree(items) })
  }
  commit(files: Files, parents: ReadonlyArray<string>, message = "m"): string {
    return this.put({ kind: "commit", bytes: encodeCommit({ tree: this.tree(files), parents, name: "ada", email: "a@b", atSec: this.tick++, message }) })
  }
  reach(oid: string, out = new Set<string>()): Set<string> {
    const object = this.objects.get(oid)
    if (out.has(oid) || object === undefined) return out
    out.add(oid)
    if (object.kind === "commit") {
      const commit = parseCommit(object.bytes)
      this.reach(commit.tree, out)
      for (const parent of commit.parents) this.reach(parent, out)
    }
    if (object.kind === "tree") for (const item of parseTree(object.bytes)) this.reach(item.oid, out)
    return out
  }
  pack(want: string, have: ReadonlyArray<string> = []): Uint8Array {
    const held = new Set<string>()
    for (const oid of have) this.reach(oid, held)
    return writePack([...this.reach(want)].filter((oid) => !held.has(oid)).map((oid) => this.objects.get(oid)!))
  }
}
