# Hub safety audit

Each row covers the entire production module. Its digest requires a fresh review whenever any code changes. The tier describes the evidence for the named boundary. Formal results concern the model, with implementation parity sampled separately.

| Module | Tier | Boundary and evidence | SHA-256 |
|---|---|---|---|
| `src/Auth.ts` | [TEST] | Auth token tests exercise HMAC verification, actor and scope parsing. | `c14a3a426bc791cf930b402366cfa65464881394c236d33f576b6bd4039ad8a1` |
| `src/CloudflareWorker.vibe` | [TEST] | Worker health and unauthenticated request tests exercise delegation and fail-closed authentication. | `d6cd788d4d56fb0ef4611927109cd9f4da9f76eb823fd235a0fff319f1a7ef71` |
| `src/Errors.vibe` | [ARG] | Tagged errors carry domain failures across service and HTTP boundaries. | `edac64c77b6dc933785ec9a796d948c88c8faf19592f2dca36a3f58764fed119` |
| `src/GitFormat.ts` | [TEST] | Git object tests check byte framing, hashing and deterministic tree order. | `d6b8efda794652a72abfd043aee6de61ce550c040da402c7e989633193c4ee1c` |
| `src/Http.vibe` | [FUZZ] | Adversarial HTTP tests exercise principal resolution. Batch input and body limits also bound allocation. | `cb404b364cad90523ecd0a2cf825a506375dd20edd6209d4082ea6755d5f3505` |
| `src/Hub.vibe` | [FUZZ] | Stateful tests exercise scoped reads, ref CAS, fork isolation and landing authority. | `1557cc9180f54581496913e42965a5f34f1da2d8b26b74fc0be3e0eb2d52c93e` |
| `src/Manifest.ts` | [FUZZ] | Mutated SFS1 frames exercise variable-length decoding and path normalization. | `27d93bbac95161ab9ddb6f726c2ee2901407b53afd15ec71759a4e40870d1a03` |
| `src/Merge.ts` | [TEST] | Merge tests exercise entry kinds and conflicts between files and descendants. | `2988b98b3189e918095b502b982ecdcb295b8fee002e6edcc29c0c29cbfba014` |
| `src/MetadataStore.vibe` | [FUZZ] | Contention tests exercise atomic metadata updates and literal prefix matching. | `dec0078042d762e391fa0632409e948c5ae66d06434169996d91d584a0b6432e` |
| `src/ObjectStore.vibe` | [TEST] | Object store tests exercise content addressing and corruption detection. | `df77b777c0df521d19cc7549278fa226c1fb4ce1ecf85e34d1fb58ff780f2278` |
| `src/PackageStore.vibe` | [TEST] | Registry tests cover package metadata and stored blob lookup. | `47f2da580816eb0a483ddbc80df5f241d277ca3ccbf8c8335de6871ecf09d077` |
| `src/index.ts` | [ARG] | Public export surface delegates operations to the audited implementation modules. | `c69b8c68983c363ad6709e0220834d8fa6b372b8d88dc24074a1468ccc3587b1` |
| `src/internal/disk.ts` | [ARG] | Filesystem adapter performs content-addressed writes and reads behind the store interface. | `c12ed2fcac2f357c45ba13c4c5a42ecfcae7e34b09201f965e4a053847321859` |
| `src/internal/packageStoreWalk.ts` | [ARG] | Traversal records symlinks as entries. File reads check root containment and use O_NOFOLLOW. | `8f7bbfc15569625ecbe58499b1722e909ade0f68026695d32cfadd63204a17be` |
| `src/internal/refPolicy.ts` | [FV] | RefPolicy models default aliases and per-actor stacks. The differential oracle compares compiled decisions. | `6b68e141e8d01049ff536e26c375637d9375cf2fb3491016b516df6aede3f134` |
| `src/internal/sqlite.ts` | [TEST] | Durability tests exercise persisted metadata. Conditional SQL updates implement single-row CAS. | `7d4bdb7c78f35e6944cb61ce56abe90113e8d5cce0080ef907dc61d2287498b6` |
| `bin/hub-server.mjs` | [ARG] | CLI selects persistence, bind address and signed or explicit development authentication. | `a93a5315ebe6208dcf9150361ea0670e51165410c6204445cb64a157d12b430b` |
