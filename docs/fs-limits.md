# Smithers FS limits and costs

Measured 2026-12-21 on an Apple-silicon Mac, Node 26.10.0, SQLite and disk with
fsync. **Nothing here has been measured on Cloudflare Workers.** The code also runs in
local `workerd` with one real SQLite Durable Object per account, a directory object and
workerd's own R2 (`test/fsWorkerd.test.ts`), which enforces neither the 128 MB memory
limit nor CPU limits.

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
| Storage per month | $0.0015 | $0.0011 | $0.031 | $0.019 |
| Time on this Mac | 3.2 s | 0.5 s | 91 s | 10 s |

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

"Node" and "Cloudflare" are defaults. A deployment sets others with `fsLimits` or `FS_LIMITS`,
which change only the limits they name. `GET /v1/fs` tells the daemon the values in force.

| Limit | Node | Cloudflare | Evidence | Just past it |
| --- | ---: | ---: | --- | --- |
| One file, sent in parts | 100 MiB | 100 MiB | `fsLargeFiles`, `fsWorkerd` | `413 object_too_large` |
| One file inside a pack | 32 MiB | 16 MiB | `fsLimits`, `fsWorkerd` | `413 object_too_large` or `pack_too_large`. Send it in parts |
| One upload | 32 MiB, 20,000 objects | 16 MiB, 10,000 | same | `413 pack_too_large` |
| All objects of an upload, inflated | 256 MiB | 128 MiB | `fsCodec` | `413 pack_too_large`. Send smaller packs |
| Trees and commits of an upload, or a pack with deltas, inflated | 48 MiB | 24 MiB | `fsCodec`, `fsLimits` | `413 pack_too_large` |
| Deltas, the stored files they build on, and the results, together | 96 MiB | 48 MiB | `fsLimits` | `413 pack_too_large`. Send it without deltas |
| One folder's Git tree | 32 MiB, near 800,000 entries | 8 MiB, near 200,000 | bound tested at a small value; entries are arithmetic | `413 object_too_large` |
| One commit or tag, message included | 1 MiB | 1 MiB | `fsState` | `413 object_too_large` |
| One file name | 4,096 bytes | 4,096 bytes | `fsAccess` | `400 unsupported_path` |
| Batch read | 512 files, 16 MiB | 512 files, 8 MiB | `fsLimits` | `413 batch_too_large` |
| Upload bodies held in memory at once | 512 MiB | 24 MiB for each account object | `fsServer` | They wait. One person gets a quarter, or one full pack if that is more |
| Unpacking and batch reads at once, apart from bodies | 512 MiB | 24 MiB for each account object | `fsServer` | They wait |

These are the same on both:

| Limit | Value | Evidence | Just past it |
| --- | --- | --- | --- |
| Files in a project | 900,000 imported, listed and cloned | `after-900k-small.json` (120-byte files) | `413 push_too_large` above 1,000,000 new objects in one push |
| Files and folders in one new commit | 1,000,000 | bound tested at a small value | `413 push_too_large`. Cannot be split |
| Project bytes | no limit set; 847 MB of files run | `after-200k.json` | |
| New commits in one push | 5,000 | `fsLimits` | `413 push_too_large`. Push an earlier commit first |
| Branches in a project | 100,000 created | `branches.json` | No limit set. `since` reads every branch row: 140 ms at 100,000 |
| Listing page | 10,000 entries or 4 MiB, whichever comes first | `after-200k.json`, `fsLimits` | It ends there, with a cursor |
| `compare` page | 1,000 changes or 4 MiB of JSON | `fsLimits` | It ends there, with a cursor |
| Conflicts listed by one `update` | 1,000 or 4 MiB of JSON | `fsLimits` | Left out. `total` counts them |
| One path in a reply | 65,535 bytes | `fsAccess` | `400 unsupported_path` |

A Durable Object holds at most 10 GB. An object uses about 350 bytes of row, so one
account reaches that near 25 million objects. That is arithmetic, not a run.

## Speed

| | Result |
| --- | --- |
| Create a branch | 0.15 ms median with 100,000 branches; the same 7 rows read and 2 written at 10,000, 200,000 and 900,000 files |
| Commits per second, one branch | 61 to 78 in four runs, fsync on. 3,054 with stores in memory |
| Commits per second, 64 branches of one project | 51 to 91 in four runs, fsync on. 3,382 in memory |
| List the root folder | under 1 ms at 900,000 files |
| Save an import of 200,000 files (`push`) | 1.3 s, 206,413 rows read |
| Clone 200,000 files | 1.7 s, 33 R2 reads |
| Check the upload that inflates most, 256 MiB from a 1.2 MB pack | 0.44 s, in which Node answers nobody else |

The commit rate on disk is this Mac's fsync rate, and other work was using the disk. The
in-memory rate is the Hub's own work. A Durable Object will land somewhere between, and that
number is unknown.

## Memory

- The snapshot manifest is 16.6 MB at 200,000 files, held whole on every commit.
  `HubFs` has no manifest: a commit reads the folders it changed.
- Importing, pushing and cloning 200,000 small files completed with a 96 MB
  JavaScript heap, the benchmark's own lists included (`heap-200k.txt`).
- The table shows heap and buffers of the one local `workerd` isolate that ran every object,
  sampled during each request, garbage included. The Cloudflare defaults were in force.

  | Work | Peak |
  | --- | ---: |
  | 8 uploads at once from 4 people, 8 MiB and 2,000 objects each | 55 MB |
  | 8 uploads at once from 4 people, 15 MiB and 9,000 objects each | 81 MB |
  | Store a 100 MiB file; three at once | 35 MB; 49 MB |
  | Read a 100 MiB file; four at once | 79 MB; 106 MB |
  | Clone four 100 MiB files; three clones at once | 74 MB; 91 MB |
  | One 14 MiB pack of deltas; four at once from 4 people | 37 MB; 135 MB |
  | One 15 MiB pack of folders; two at once | 64 MB; 86 MB |
  | 8 batch reads of 8 MiB at once | 121 MB |

  **One row is over a Worker's 128 MB and another is within 7 MB of it, garbage included.** The `unpack` rows also vary: one pack
  of deltas took 37 to 117 MB in different runs, by when the collector ran. Local `workerd` enforces no limit and
  cannot show what is live during a request. Sampling can also miss a short peak. **Measure this
  first in production**, and lower `FS_LIMITS` if requests are reset.
- `fsMemory` measures what unpacking keeps alive, in Node with the Cloudflare defaults, by collecting
  garbage inside each zlib and storage call:

  | Work | Live at most |
  | --- | ---: |
  | One 14 MiB pack of deltas; four at once | 65 MB; 65 MB |
  | One pack of folders | 51 MB |

- `bytesAtOnce` is two budgets of that size. One holds upload bodies. The other holds unpacking, at three times
  what the pack may inflate to with deltas, and batch reads, at twice `batchBytes`, until the reply is built. An upload
  is first tried as if it may inflate to twice its own size, or 256 KiB if that is more, so small ones run together. An operation that needs more than
  the whole budget takes all of it and runs alone.
- Neither budget counts listings, merges, clones, reads of single files, or a finished reply that a slow client has yet to take.
  Cloudflare can run several account objects in one isolate, and each has its own budgets.
- A client that sends slowly keeps its share of `bytesAtOnce` until it finishes or disconnects. Node's
  HTTP server cuts off a request that takes over five minutes to arrive. The Hub adds no timeout of its own, so on
  Cloudflare only the platform's limits apply.
- A clone keeps about one small record per object in memory. 900,000 objects were run
  only with a large heap and are unlikely to fit a Worker.

## Not covered

- Dead bytes stay in a pack until its last object is collected. There is no compaction,
  so R2 can hold more than `uniqueBytes` shows.
- Two uploads of the same new objects at the same moment can each write a pack. One is
  used and charged. The other is removed by collection after 24 hours.
- A request that stops for over 24 hours and then crashes can leave a pack that no row names. Collection never
  finds it. Nobody is charged for it, and nobody can read it.
- Collection runs every six hours and reads every object row of the account for each project.
  Its cost was not measured on a large account. A project too large for one alarm on
  Cloudflare is not collected, and its account's other projects still are.

## Repeat

```bash
pnpm run build
node --max-old-space-size=12000 bench/fs.ts before --files 200000   # about 2 minutes, 3 GB of memory
node --max-old-space-size=12000 bench/fs.ts after --files 200000    # about 2 minutes, 600 MB of disk
node bench/fs.ts commits --files 640
node bench/fs.ts commits --files 640 --stores memory
node bench/fs.ts branches --files 100000
node bench/fs.ts pack --kind inflated --stores memory
node bench/fs.ts workerd --mib 8 --objects 2000
node bench/fs.ts unpack --body 14 --bases 15 --copied 1.9           # Node 26.5.0. 26.10.0 lost the inspector's socket
node bench/fs.ts large                                              # 100 MiB files in workerd
pnpm exec vitest run test/fsLimits.test.ts test/fsLargeFiles.test.ts test/fsMemory.test.ts test/fsWorkerd.test.ts
```
