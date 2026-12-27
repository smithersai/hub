/** HTTP input shapes. Hub still resolves mounts, checks paths and looks up blob sizes. */
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function natural(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

/** SFS1 stores the mode in an unsigned 32-bit field. Never coerce JSON via bitwise operators. */
export function isChange(value: unknown): boolean {
  if (!record(value) || typeof value.path !== "string") return false
  if (value.mode !== undefined && !(natural(value.mode) && value.mode <= 0xffff_ffff)) return false
  if (value.size !== undefined && !natural(value.size)) return false
  if (value.op === "put") return typeof value.sha256 === "string"
  if (value.op === "symlink") return typeof value.target === "string"
  return value.op === "mkdir" || value.op === "tombstone"
}

function isOverlayEntry(value: unknown): boolean {
  return record(value) && typeof value.repoId === "string" && isChange(value)
}

/** Saving a checkpoint names a resolved mount. Only creation accepts an omitted ref. */
function isSavedMount(value: unknown): boolean {
  return record(value) && typeof value.repoId === "string" && typeof value.ref === "string" &&
    typeof value.baseCommitId === "string" && (value.writable === undefined || typeof value.writable === "boolean")
}

export function isCheckpoint(body: Record<string, unknown>): boolean {
  return Array.isArray(body.overlay) && body.overlay.every(isOverlayEntry) &&
    (body.mounts === undefined || (Array.isArray(body.mounts) && body.mounts.every(isSavedMount))) &&
    (body.expectedGeneration === undefined || natural(body.expectedGeneration))
}
