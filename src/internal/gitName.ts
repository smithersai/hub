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
  const len = name.length
  if (len === 0) return false
  if (len <= 2 && (name === "." || name === "..")) return true
  // Fast path: pure ASCII with no backslash and a leading byte that cannot start `.git`, `git~1`,
  // `.gitmodules`, `gitmod~[1-4]`, or a hashed `.gitmodules` short name (`gi7eba` prefix + `~`).
  let nonAscii = false
  for (let i = 0; i < len; i++) {
    const code = name.charCodeAt(i)
    if (code === 0x5c) return true
    if (code >= 0x80) {
      nonAscii = true
      break
    }
  }
  if (!nonAscii) {
    const c0 = name.charCodeAt(0)
    if (c0 !== 0x2e && c0 !== 0x67 && c0 !== 0x47 && (!symlink || c0 !== 0x7e)) return false
    const plain = lower(name)
    if (plain === ".git" || NTFS_GIT.test(plain)) return true
    return symlink && (plain === ".gitmodules" || NTFS_MODULES.test(plain) || isHashedModules(plain))
  }
  if (name.includes("\\")) return true
  const plain = lower(name)
  const hfs = lower(name.replace(HFS_IGNORED, ""))
  if (hfs === ".git" || NTFS_GIT.test(plain)) return true
  return symlink && (hfs === ".gitmodules" || NTFS_MODULES.test(plain) || isHashedModules(plain))
}
