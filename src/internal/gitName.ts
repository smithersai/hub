/**
 * File names Git itself refuses with `core.protectHFS` and `core.protectNTFS` on, wherever it runs.
 *
 * macOS drops some code points and folds case, and Windows drops trailing dots and spaces, has
 * short names and reads a backslash as a separator. Each turns a harmless-looking name into
 * `.git` on somebody's disk. These rules follow `verify_path` in Git's read-cache.c.
 */

export const MAX_NAME_BYTES = 4096

const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g
const lower = (name: string): string => name.replace(/[A-Z]/g, (c) => c.toLowerCase())

/** `.git` or its NTFS short name, then only what NTFS drops, or a stream name. */
const NTFS_GIT = /^(\.git|git~1)[. ]*(:|$)/
/** A symlink called `.gitmodules` lets a checkout read submodule URLs from elsewhere. */
const NTFS_MODULES = /^(\.gitmodules|gitmod~[1-4])[. ]*(:|$)/

/** The hashed NTFS short names of `.gitmodules`: a prefix of `gi7eba`, `~`, then digits, in eight characters. */
function isHashedModules(name: string): boolean {
  const found = /^([gi7eba]{0,6})~([1-9][0-9]*)[. ]*(:|$)/.exec(name)
  return found !== null && "gi7eba".startsWith(found[1]!) && found[1]!.length + 1 + found[2]!.length === 8
}

export function isRefusedName(name: string, symlink: boolean): boolean {
  if (name === "." || name === ".." || name.includes("\\")) return true
  const plain = lower(name)
  const hfs = lower(name.replace(HFS_IGNORED, ""))
  if (hfs === ".git" || NTFS_GIT.test(plain)) return true
  return symlink && (hfs === ".gitmodules" || NTFS_MODULES.test(plain) || isHashedModules(plain))
}
