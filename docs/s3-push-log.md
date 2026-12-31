# Decision: S3 is the durable record of Git pushes

**Accepted design for Hub.** The [Grove preview](../grove/cloud/README.md) implements the pack log, conditional S3 adapter and recovery interface with offline tests. The [single-project Node host](../grove/cloud/README.md#single-project-git-host) uses this log for Git smart HTTP. The native Git server still needs to publish through this interface. Compaction and migration remain open. The current Cloudflare service uses R2 and Durable Object storage. This decision leaves the running service, existing repositories and credentials untouched.

A successful push must survive the loss of every local Git cache. Hub will store the data needed to rebuild a repository in Amazon S3. A push can succeed only after S3 has both its data and a published index entry. A local disk write alone is insufficient.

## What goes into S3

- **Immutable push entries.** Each entry records the proposed reference updates, including the expected old and new object IDs for each changed branch or tag. Store the incoming Git pack with the entry or by immutable reference. The pack carries Git objects such as file contents, directory trees and commits. Unchanged content can remain in older packs. A branch deletion can have no new objects.
- **One authoritative log index per repository.** The index identifies the published entries and their order. Uploading a pack alone leaves the branch unchanged. The order of pushes is separate from the parent relationships between Git commits.
- **Compacted packs and reference checkpoints.** Periodically combine older entries so restoring a repository needs a checkpoint and a short tail of newer pushes. A checkpoint must include the reference state as well as the objects needed to serve it.

A file save in an SFS copy stays private. Only a push or an equivalent server-side change to a published Git reference goes through this log. The log need not contain agent scratch files or build outputs. Keep Hub authorization, review state, quotas and sandbox metadata under their own explicit durability rules.

## Write and publish

1. Authorize the operation and validate the incoming pack, reachable objects and proposed ref changes. Existing branch protection and object access checks still apply.
2. Stage the pack on fast local disk while uploading its immutable data to S3. Verify durable completion before publishing. A failed upload cannot move a public reference.
3. Prepare the ref transaction against the current repository state. Conditionally replace the S3 log index using the version read for this transaction. This successful conditional write is the publication point. If another writer wins, reload and recheck the expected old refs before retrying. Reject a stale conflicting push.
4. Report success only after publication. A timeout with an unknown result needs reconciliation by operation identity before retrying. Recover a server that missed a local update by replaying the published log.

## Read and recover

Keep regular Git repositories on fast local storage for pack traversal, fetches and clones. Check the authoritative index before serving current refs and replay missing entries. A stale cache must catch up or fail the read. An idle cache can be discarded and rebuilt on another host. The number of local readers can change independently of write durability.

Compact once and publish the replacement checkpoint conditionally. Verify it can restore the same refs and reachable objects before retiring old entries. Protect concurrent readers and pushes during reclamation. Apply repository purges to retained history and caches as well as the live index.

## What readers see when something fails

| Event | Correct result for a request for the current branch |
| --- | --- |
| Local staging succeeds, S3 upload fails | No update from this push. Never expose staged refs. |
| Upload succeeds, index update is rejected | The unreferenced pack is invisible. Read the winning index, which may include another push. |
| Index update times out | Outcome unknown. Check the published operation ID. If the request could still complete, resolve the race with a conditional retry using the same identity. Never infer failure from one early read. |
| Publication succeeds, local writer crashes | A subsequent reader sees this update or a later one. Catch up from S3 before answering. |
| Reader cannot check the index or load missing entries | Return a temporary error for a current-branch request. Do not serve an unverified cached tip. |

A read overlapping a push may observe either side of publication. A read started after success must observe that push or a later update. Serialize local ref publication with readers or pin the reader to the verified generation. Validate a cache using a conditional GET of the index with the last applied ETag. An unchanged response permits reuse. A changed index requires replay before serving the requested state.

This uses [S3 single-key atomicity and read-after-write consistency](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html#ConsistencyModel) and [conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html) on the authoritative index. The pack and index do not share a cross-object transaction.

## Acceptance tests for implementation

- Lose the writer after uploading a pack but before publishing its index entry. Readers still see the old refs.
- Lose every local disk after acknowledgement. Rebuild from S3 alone and verify refs, commit IDs and file contents with a stock Git client.
- Race two pushes from the same old ref. At most one conflicting update succeeds. A retry after a lost acknowledgement never publishes twice.
- Fetch immediately on a different server, including one that missed all update notifications.
- Compact during a push. Recover both the checkpoint and the accepted tail, including deleted refs, without resurrecting purged data.

This decision follows [Cursor's description of Continuity in *Git at any scale*](https://cursor.com/blog/git-at-any-scale). The exact object encoding, checkpoint cadence, migration plan and deployment remain open.
