# Hub safety audit

Each row covers the entire production module. Its digest requires a fresh review whenever any code changes. The tier describes the evidence for the named boundary. Formal results concern the model, with implementation parity sampled separately.

| Module | Tier | Boundary and evidence | SHA-256 |
|---|---|---|---|
| `src/Auth.ts` | [TEST] | Auth token tests exercise HMAC verification, actor and scope parsing. | `c14a3a426bc791cf930b402366cfa65464881394c236d33f576b6bd4039ad8a1` |
| `src/CloudflareWorker.vibe` | [TEST] | Worker health and unauthenticated request tests exercise delegation and fail-closed authentication. | `d680289f57b9c64c9b85ebc5745b2ead8d6ef882e78655f8ca7952601522d26f` |
| `src/Errors.vibe` | [ARG] | Tagged errors carry domain failures across service and HTTP boundaries. | `f9434ac1ca30365ed747400422286455819e3c87ddee4453ed6b87378044b201` |
| `src/Fs.vibe` | [FUZZ] | Random concurrent daemons, a crash at every write and a Lean model exercise saved heads, trash, usage and collection. HTTP tests compare strangers with absent projects. | `bdbd43bb083714b59e81e0af6891976eabe7d28160003d5a9d98917f895cf22a` |
| `src/FsHttp.vibe` | [TEST] | Real HTTP tests exercise every route, error code, limit and version answer. Storage causes never reach a reply. | `0714d3ae75c69d3a73f5925bf61a4c85b24361af9314f857443211fa951092dc` |
| `src/GitFormat.ts` | [TEST] | Git object tests check byte framing, hashing and deterministic tree order. | `d6b8efda794652a72abfd043aee6de61ce550c040da402c7e989633193c4ee1c` |
| `src/GitHttp.vibe` | [TEST] | Real Git clones, fetches, deepens, pushes and deletes. Bodies and gzip output are bounded. | `1d20186918bc794466229281e559b10f13992e1ea3ca62cf94853ed3ef01d433` |
| `src/Http.vibe` | [FUZZ] | Adversarial HTTP tests exercise principal resolution. Batch input and body limits also bound allocation. | `4a25f77a94fc7afde7229d661fce0b60789fb32bfbd28425b6828eafa797d680` |
| `src/HttpRequest.vibe` | [TEST] | Shared principal and body checks. Oversized bodies are discarded unread by the caller, up to a bound. | `ed390c10d89ab93a1c48cf3e1aa02ee39f76d33b6035d6ed3af67d2ec2909388` |
| `src/Hub.vibe` | [FUZZ] | Stateful tests exercise scoped reads, ref CAS, fork isolation and landing authority. | `a3092151bc91ca3931877a21b0d28eb1506b08065a51774e9c71f685f612b595` |
| `src/Manifest.ts` | [FUZZ] | Mutated SFS1 frames exercise variable-length decoding and path normalization. | `27d93bbac95161ab9ddb6f726c2ee2901407b53afd15ec71759a4e40870d1a03` |
| `src/Merge.ts` | [TEST] | Merge tests exercise entry kinds and conflicts between files and descendants. | `2988b98b3189e918095b502b982ecdcb295b8fee002e6edcc29c0c29cbfba014` |
| `src/MetadataStore.vibe` | [FUZZ] | Contention tests exercise atomic metadata updates and literal prefix matching. | `c4fa300fd0a3a91278fcdb8abbb59f22bdb1719db95a738f965cae1eda40c5d2` |
| `src/ObjectStore.vibe` | [TEST] | Object store tests exercise content addressing and corruption detection. | `df77b777c0df521d19cc7549278fa226c1fb4ce1ecf85e34d1fb58ff780f2278` |
| `src/PackStore.vibe` | [TEST] | Memory, disk and R2 run one contract: exact ranges, separate accounts, failure on short data. | `589d092e3340b451dd03cec9f5f558506da3de32bb4ffdda5b194f4d2a0a19b9` |
| `src/PackageStore.vibe` | [TEST] | Registry tests cover package metadata and stored blob lookup. | `47f2da580816eb0a483ddbc80df5f241d277ca3ccbf8c8335de6871ecf09d077` |
| `src/index.ts` | [ARG] | Public export surface delegates operations to the audited implementation modules. | `12785cdf664e02fe9903d5059188fc34f9eeb1bc3504b8afc330f65a86e59d25` |
| `src/internal/disk.ts` | [ARG] | Filesystem adapter performs content-addressed writes and reads behind the store interface. | `9cb04992b8b49aae208350419ea6e9c7cf1faff114f1101655c0fd9ea6634575` |
| `src/internal/doSqlite.ts` | [TEST] | Runs the shared store contract over SQLite, and the protocol inside workerd. | `7f6e76e4e6a0f7170b92782ce3f7f832bbd3b732d8e084c22a81c05e158ed369` |
| `src/internal/fsModel.ts` | [FUZZ] | Merge decisions are checked exhaustively and against git merge-tree. Keys are ASCII. | `fe8ad020afff4756db830a26dd19a6d702d8a75973871dd69258891c3dfc8979` |
| `src/internal/fsObjects.vibe` | [FUZZ] | Closure, ancestry and merge bases are compared with Git on random histories. Every read is hash-checked. | `05701e71d41f4bd4411d86ae8d375b6f953414e9d96413fdfd7c7578ec32f894` |
| `src/internal/gitObject.ts` | [TEST] | Tree, commit and branch-name parsing is compared with Git. Names that escape a folder are refused. | `2b035ae3111c7b7256b6690cb09776f48961e8785ec23d4064955cf1576a6bb4` |
| `src/internal/gitPack.ts` | [FUZZ] | Mutated packs and deltas fail only with typed errors. Inflation is bounded by the declared size. | `7a280abb455c9ee33acb3c8b920626b6c6b21e813ed8aa7c29820fa7393e57c5` |
| `src/internal/gitWire.ts` | [TEST] | Packet framing round-trips and refuses malformed lengths. | `bc0c3a15cee3ff54f2e348720f48d88d09bb632fc653cdac71ffc2a7ebc8d492` |
| `src/internal/packageStoreWalk.ts` | [ARG] | Traversal records symlinks as entries. File reads check root containment and use O_NOFOLLOW. | `8f7bbfc15569625ecbe58499b1722e909ade0f68026695d32cfadd63204a17be` |
| `src/internal/refPolicy.ts` | [FV] | RefPolicy models default aliases and per-actor stacks. The differential oracle compares compiled decisions. | `6b68e141e8d01049ff536e26c375637d9375cf2fb3491016b516df6aede3f134` |
| `src/internal/scanEnd.ts` | [TEST] | Range bounds are compared with a model for prefixes and cursors. | `d53ab7c249da80c1c6941b97ca05eada1a040a77ca71c2d241cbe8a3102189b4` |
| `src/internal/sqlite.ts` | [TEST] | Durability tests exercise persisted metadata. Conditional SQL updates implement single-row CAS. | `8c748f84a05f6278fa57cecedf00ab87e5177330ad458de169a5e1f6788e8d64` |
| `bin/hub-server.mjs` | [ARG] | CLI selects persistence, bind address and signed or explicit development authentication. | `01b8c547375dc06d801616107c39b9f8e12331b6f101721d1b7f47d57ce3bc92` |
