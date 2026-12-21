# Smithers FS limits and costs

Measured 2026-12-21 on an Apple-silicon Mac, Node 26.10.0, SQLite and disk with
fsync. **Nothing here has been measured on Cloudflare Workers.** The code also runs in
local `workerd` with a real SQLite Durable Object and Miniflare's R2
(`test/fsWorkerd.test.ts`), which enforces neither the 128 MB memory limit nor
CPU limits.

Raw results: [`bench/results/2026-12-21/`](../bench/results/2026-12-21/). Method:
[`bench/fs.ts`](../bench/fs.ts). Each row is one run; latency rows give percentiles.

## Cost of an import

Files are generated text of 200 bytes to 16 KiB, mean about 4 KiB. "Before" is the
snapshot storage in `src/Hub.vibe`: one R2 object per file. "After" is `HubFs`: packs
of about 8 MiB.

| | 10,000 files before | after | 200,000 files before | after |
| --- | ---: | ---: | ---: | ---: |
| R2 writes | 10,001 | 2 | 200,001 | 32 |
| R2 reads | 10,001 | 0 | 200,001 | 0 |
| R2 bytes | 42.5 MB | 12.7 MB | 847 MB | 250 MB |
| Rows written | 30,003 | 13,213 | 600,003 | 203,303 |
| Operations | $0.0787 | $0.0133 | $1.57 | $0.204 |
| Storage per month | $0.0015 | $0.0011 | $0.031 | $0.018 |
| Time on this Mac | 3.2 s | 1.1 s | 91 s | 10 s |

Each later commit that changes one file:

| | 10,000 files before | after | 200,000 files before | after |
| --- | ---: | ---: | ---: | ---: |
| R2 reads | 10,001 | 0 | 200,001 | 0 |
| R2 bytes read | 42.5 MB | 0 | 847 MB | 0 |
| R2 bytes written | 1.0 MB | 3 KB | 16.6 MB | 5 KB |
| Rows written | 4 | 13 | 4 | 13 |
| Operations | $0.0036 | $0.00002 | $0.072 | $0.00002 |

The old commit re-reads every file in the repository. At 200,000 files that is 200,001
R2 reads in one request; a paid Worker request may make 10,000 subrequests, so it
cannot finish there.

Object rows are now 99% of an import's operation cost. Rows would only get cheaper by
indexing whole packs, which would make usage and per-project isolation harder to keep exact.

Prices, read on 2026-12-21 from Cloudflare's
[R2](https://developers.cloudflare.com/r2/pricing/) and
[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/)
pages: R2 $4.50 per million writes, $0.36 per million reads, $0.0185 per GB-month; rows
$1.00 per million written, $0.001 per million read, $0.20 per GB-month. Free allowances,
request and duration charges are left out. "Row" assumes a table without a rowid, as
`makeDurableSqlExecutor` creates.

## Limits

| Limit | Value | Evidence | Just past it |
| --- | --- | --- | --- |
| Files in a project | 900,000 imported, listed and cloned | `after-900k-small.json` (120-byte files) | `413 push_too_large` above 1,000,000 new objects in one push |
| Files and folders in one new commit | 1,000,000 | bound tested at a small value | `413 push_too_large`. Cannot be split |
| Files in one folder | about 32 MiB of entries, near 800,000 | arithmetic, not run | `413 object_too_large` |
| Project bytes | no limit set; 847 MB of files run | `after-200k.json` | |
| One file | 32 MiB, less a few bytes of pack framing (Worker default 16 MiB) | `fsLimits`, `fsWorkerd` | `413 object_too_large` or `pack_too_large` |
| One upload | 32 MiB, 20,000 objects (Worker 16 MiB, 10,000) | same | `413 pack_too_large` |
| Upload with deltas | 48 MiB inflated (Worker 24 MiB) | `fsLimits` | `413 pack_too_large`. Send it without deltas |
| New commits in one push | 5,000 | `fsLimits` | `413 push_too_large`. Push an earlier commit first |
| Branches in a project | 100,000 created | `branches.json` | No limit set. `since` reads every branch row: 146 ms at 100,000 |
| Listing page | 10,000 entries, at most a few MB | `after-200k.json` | Clamped, with a cursor |
| Batch read | 512 files, 16 MiB (Worker 8 MiB) | `fsLimits` | `413 batch_too_large` |

A Durable Object holds at most 10 GB. An object uses about 340 bytes of row, so one
account reaches that near 25 million objects. That is arithmetic, not a run.

## Speed

| | Result |
| --- | --- |
| Create a branch | 0.14 ms median with 100,000 branches; the same 7 rows read and 2 written at 10, 200,000 and 900,000 files |
| Commits per second, one branch | 63, fsync on. 3,521 with stores in memory |
| Commits per second, 64 branches of one project | 94, fsync on. 3,791 in memory |
| List the root folder | under 1 ms at 900,000 files |
| Save an import of 200,000 files (`push`) | 1.1 s, 203,210 rows read |
| Clone 200,000 files | 1.8 s, 33 R2 reads |

The commit rate on disk is this Mac's fsync rate. The in-memory rate is the Hub's own
work. A Durable Object will land somewhere between, and that number is unknown.

## Memory

- The snapshot manifest is 16.6 MB at 200,000 files, held whole on every commit.
  `HubFs` has no manifest: a commit reads the folders it changed.
- Importing, pushing and cloning 200,000 small files completed with a 96 MB
  JavaScript heap, the benchmark's own lists included (`heap-200k.txt`).
- Local `workerd` grew from 87 MB to 244 MB resident while taking 8 MiB packs of 2,000
  objects, and to 325 MB for 15 MiB packs of 9,000. Resident memory includes garbage that
  V8 had no reason to collect, so this proves neither that 128 MB is enough nor that it is not.
  **Measure this first in production**, and lower `FS_LIMITS` if uploads are reset.
- A clone keeps about one small record per object in memory. 900,000 objects were run
  only with a large heap and are unlikely to fit a Worker.

## Not covered

- Dead bytes stay in a pack until its last object is collected. There is no compaction,
  so R2 can hold more than `uniqueBytes` shows.
- Two uploads of the same new objects at the same moment can each write a pack. One is
  used and charged. The other is removed by collection after 24 hours.
- `collect` runs only when something calls it. It reads every object row of the account.

## Repeat

```bash
pnpm run build
node --max-old-space-size=12000 bench/fs.ts before --files 200000   # about 2 minutes, 3 GB of memory
node --max-old-space-size=12000 bench/fs.ts after --files 200000    # about 2 minutes, 600 MB of disk
node bench/fs.ts commits --files 640
node bench/fs.ts commits --files 640 --stores memory
node bench/fs.ts branches --files 100000
node bench/fs.ts workerd --mib 8 --objects 2000
pnpm exec vitest run test/fsLimits.test.ts test/fsWorkerd.test.ts
```
