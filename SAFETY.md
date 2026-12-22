# Hub safety audit

Each row covers the entire production module. Its digest requires a fresh review whenever any code changes. The tier describes the evidence for the named boundary. Formal results concern the model, with implementation parity sampled separately.

| Module | Tier | Boundary and evidence | SHA-256 |
|---|---|---|---|
| `src/Auth.ts` | [TEST] | Auth token tests exercise HMAC verification, actor and scope parsing. | `c14a3a426bc791cf930b402366cfa65464881394c236d33f576b6bd4039ad8a1` |
| `src/CloudflareObjects.ts` | [TEST] | Two accounts, the directory and the router run in workerd over real Durable Object SQLite. Tests cover merged limits, alarms, member changes and forged internal calls. A stranger cannot wake an account object. | `affe55f2c637c1239faa7ccb69b8296919a8b1ec0fcdb5ea40df4f7d8dcf4ab9` |
| `src/CloudflareWorker.vibe` | [TEST] | Worker health and unauthenticated request tests exercise delegation and fail-closed authentication. | `996df8dd37767d9d3ce77fdeae837128bc9acea412bc4989578400165f9ccc92` |
| `src/Errors.vibe` | [ARG] | Tagged errors carry domain failures across service and HTTP boundaries. | `b0a76bc26ebb003ecefd392a400f686ff56e4ad205e4ba9bc0c5269031097e73` |
| `src/Fs.vibe` | [FUZZ] | Random concurrent daemons, a crash at every write, a day's pause at every store call and a Lean model exercise saved heads, trash, purge, usage and collection. Access tests compare strangers with absent projects on every route. | `87e2c8ca016a8806a483510821e506d1cf428e8f39436f618a400719f213afe9` |
| `src/FsDirectory.vibe` | [TEST] | Access and workerd tests exercise claims, transfers and removed members. A row here grants nothing: the account decides every access. | `c52b7220f33ddfe3d2c4015192cbf2d16882b0addb0e309c3b366dd0916c3258` |
| `src/FsHttp.vibe` | [TEST] | Real HTTP tests exercise every route, error code, limit and version answer. Storage causes and the text of a bug never reach a reply. | `05363ca0326a9779cfacd730b8abe8da25d6519842f5a851d010c7cfdfc463d3` |
| `src/FsSchedule.vibe` | [TEST] | Server and workerd tests see collection run at start, again after each pause, and past a damaged project. | `cadffafe2a179605a917bda8fdb48c534822eec9b89b39f342b97e044535f379` |
| `src/GitFormat.ts` | [TEST] | Git object tests check byte framing, hashing and deterministic tree order. | `d6b8efda794652a72abfd043aee6de61ce550c040da402c7e989633193c4ee1c` |
| `src/GitHttp.vibe` | [TEST] | Real Git clones, fetches, deepens, pushes and deletes. Bodies and gzip output are bounded. | `2f871c7d579ffd5ffb0e0e8485ccdcabf385da9f2ff55205ad1e56c27dda783f` |
| `src/Http.vibe` | [FUZZ] | Adversarial HTTP tests exercise principal resolution. Batch input and body limits also bound allocation. A refused body is read to a bound, so the connection stays in step. | `66e02dd08469c57953d38428ad7b718afd7ca93585c74a5cc3aee034b828a7c9` |
| `src/HttpRequest.vibe` | [TEST] | Shared principal and body checks. A body is read only after the caller is known, and no further than its limit. | `5f3743f589936e40963f416056c70fe3911bd7b5ce6d735d5d87ab931fea0d64` |
| `src/Hub.vibe` | [FUZZ] | Stateful tests exercise scoped reads, ref CAS, fork isolation and landing authority. | `d9d895b779307911f757fc2332003630208b90f167e6e35b7fbfdd41cb00a7df` |
| `src/Manifest.ts` | [FUZZ] | Mutated SFS1 frames exercise variable-length decoding and path normalization. | `27d93bbac95161ab9ddb6f726c2ee2901407b53afd15ec71759a4e40870d1a03` |
| `src/Merge.ts` | [TEST] | Merge tests exercise entry kinds and conflicts between files and descendants. | `2988b98b3189e918095b502b982ecdcb295b8fee002e6edcc29c0c29cbfba014` |
| `src/MetadataStore.vibe` | [FUZZ] | Contention tests exercise atomic metadata updates and literal prefix matching. | `c4fa300fd0a3a91278fcdb8abbb59f22bdb1719db95a738f965cae1eda40c5d2` |
| `src/ObjectStore.vibe` | [TEST] | Object store tests exercise content addressing and corruption detection. | `df77b777c0df521d19cc7549278fa226c1fb4ce1ecf85e34d1fb58ff780f2278` |
| `src/PackStore.vibe` | [TEST] | Memory, disk and R2 run one contract: exact ranges, separate accounts, failure on short data. A traced disk write flushes the file before its name. | `25b985f0cc31e31073e3e90a43b9822896f28315724fd5df59e7c55681dfd189` |
| `src/PackageStore.vibe` | [TEST] | Registry tests cover package metadata and stored blob lookup. | `47f2da580816eb0a483ddbc80df5f241d277ca3ccbf8c8335de6871ecf09d077` |
| `src/index.ts` | [ARG] | Public export surface delegates operations to the audited implementation modules. | `e0cbb0b97eb2f2a42e72c700c2aba26ea5b4e585c9a7fd64abbf95eeb3c704ff` |
| `src/internal/disk.ts` | [TEST] | A trace of a pack write checks the flush order: file, rename, then each folder up to the store root. Reads use O_NOFOLLOW, and stored files are hashed again before they are served. | `465e452dfad69a96da737318c98bf83d5e06bf463ae746150ee6e89ba77ac3b1` |
| `src/internal/doSqlite.ts` | [TEST] | Runs the shared store contract over SQLite, and the protocol inside workerd. | `780c1bab9039c2ac953f3c3804cd988616ca729d357412e4176bfd9b6ba5420e` |
| `src/internal/fsModel.ts` | [FUZZ] | Merge decisions are checked exhaustively and against git merge-tree. Keys are ASCII. | `5506131f98eb380cc22f1147e56c276912c6362b4d4fddc082a8e6adf60a9b6e` |
| `src/internal/fsObjects.vibe` | [FUZZ] | Closure, ancestry and merge bases are compared with Git on random histories. Every read is checked by hash or CRC, and damaged bytes are planted to prove it. | `a394ad58823e68f87b9aa06518d07246769e11d8fa758020ef15c57db83c5476` |
| `src/internal/gitFile.ts` | [TEST] | Large files are inflated and hashed in chunks. Tests cover a wrong ID, wrong size, trailing bytes, damage and a stream that inflates past its size. | `32df1d50ebceb35efbd27ee66c7dea1a13d12f7b4d2f4c5089e0dc710a3741cd` |
| `src/internal/gitName.ts` | [TEST] | Refused names are compared with Git with protectHFS and protectNTFS on, for files and for symlinks. | `6e7c0194cec399cf5a8eec9123e349c0b92f68e2a09df588dbf003b8fd6eaf74` |
| `src/internal/gitObject.ts` | [TEST] | Tree, commit and branch-name parsing is compared with Git. Names that escape a folder or are too long are refused. | `4a850cbdb0e3480af31c2629515d7eecb48a5d73cb2e1c3421cfd8f832069f15` |
| `src/internal/gitPack.ts` | [FUZZ] | Mutated packs and deltas fail only with typed errors. Inflation is bounded per object, per pack and by what is kept in memory. | `493c3ac665041a2a330a9ab1aada73abf803f0a133be0c4ba675aa78062e3910` |
| `src/internal/gitWire.ts` | [TEST] | Packet framing round-trips and refuses malformed lengths. | `bc0c3a15cee3ff54f2e348720f48d88d09bb632fc653cdac71ffc2a7ebc8d492` |
| `src/internal/packageStoreWalk.ts` | [ARG] | Traversal records symlinks as entries. File reads check root containment and use O_NOFOLLOW. | `8f7bbfc15569625ecbe58499b1722e909ade0f68026695d32cfadd63204a17be` |
| `src/internal/refPolicy.ts` | [FV] | RefPolicy models default aliases and per-actor stacks. The differential oracle compares compiled decisions. | `6b68e141e8d01049ff536e26c375637d9375cf2fb3491016b516df6aede3f134` |
| `src/internal/scanEnd.ts` | [TEST] | Range bounds are compared with a model for prefixes and cursors. | `d53ab7c249da80c1c6941b97ca05eada1a040a77ca71c2d241cbe8a3102189b4` |
| `src/internal/sqlite.ts` | [TEST] | Durability tests exercise persisted metadata. Conditional SQL updates implement single-row CAS. | `8c748f84a05f6278fa57cecedf00ab87e5177330ad458de169a5e1f6788e8d64` |
| `bin/hub-server.mjs` | [ARG] | CLI selects persistence, bind address and signed or explicit development authentication. | `01b8c547375dc06d801616107c39b9f8e12331b6f101721d1b7f47d57ce3bc92` |
