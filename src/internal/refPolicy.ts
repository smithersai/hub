import type { RepoRole } from "../MetadataStore.vibe"

/**
 * Ref write policy:
 * - Maintainer: may write any ref, including `defaultBranch`.
 * - Contributor: may write any non-default ref EXCEPT another actor's `stacks/<other>/*` ref.
 * - Viewer: may write ONLY their own `stacks/<actor>/*` refs (no implicit repo-wide promotion).
 */
export function canWriteRef(actor: string, role: RepoRole, defaultBranch: string, ref: string): boolean {
  if (role === "maintainer") return true
  if (ref === defaultBranch || ref === `refs/heads/${defaultBranch}`) return false
  if (ref.startsWith("stacks/")) {
    return ref.startsWith(`stacks/${actor}/`)
  }
  return role === "contributor"
}
