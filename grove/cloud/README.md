# Grove Cloudflare preview

The Mac app works without this service. This directory builds a Worker, a Linux image containing the native Zig Hub and a separate image for running a single job. Use only disposable test projects. **A Hub restart can lose every project in this preview.** The Worker rejects requests with HTTP 503 until the operator sets `GROVE_DISPOSABLE_PREVIEW=true`. Building it changes no deployed service.

## Build locally

Use Node 24, Git, Docker with Linux amd64 support and the [Hub toolchain](../../docs/zig.md). To build the static server on a Mac, point `LINUX_PREFIX` at a musl x86_64 prefix containing the SQLite and zlib headers in `include/` and their static libraries in `lib/`. The reference build used Alpine 3.23 packages `sqlite-dev`, `sqlite-static`, `zlib-dev` and `zlib-static`. Starting at the repository root, run

```sh
zig build --search-prefix "${LINUX_PREFIX:?}" -Dtarget=x86_64-linux-musl -Doptimize=ReleaseFast -p zig-out/linux
cp zig-out/linux/bin/smithers-hub grove/cloud/image/
cd grove/cloud
npm ci --ignore-scripts
npm run check
npm test
npm run build
python3 -B check_worker.py
```

The type and contract checks also run without Docker or the native binary. The final build uses `cf build` for the Worker and both images. Keep the tag in [Sandboxfile](Sandboxfile) equal to the installed version of `@cloudflare/sandbox`. The image context is just `image/`. Leave credentials and source checkouts outside it.

The optional Python smoke test starts `cf dev` on loopback from a fresh temporary project with one-time credentials. It checks unauthorized requests, negotiates the Hub protocol and runs a fixed sandbox job, then verifies the log and returned file. Use trusted fixtures only in the Docker development emulator. No deployment or cloud account is required.

## Request paths

| Route | Behavior |
| --- | --- |
| `/v1/git/…` and `/v1/fs` including subpaths | The Worker forwards to a named Hub Container. Concurrent requests share startup and wait for its internal health check. The server listens on port 7780 and stores SQLite under `/tmp/hub`. The Worker never retries a mutation. |
| `POST /v1/sandbox` | A new instance runs one command over an uploaded tar archive. Internet access is disabled. The service tries to destroy the instance before returning and reports a cleanup failure if it cannot. |
| Other paths | The preview exposes no other API. The desktop action API and agent pairing remain local. |

Use HTTPS. The Worker declares three secret bindings. Set `GROVE_DISPOSABLE_PREVIEW` to `true` only for a disposable trial. Configure `SMITHERS_HUB_AUTH_SECRET` with at least 16 bytes for [Hub authentication](../../docs/zig.md). Only the Hub Container receives it. Use a separate random printable bearer secret of at least 32 characters for `GROVE_SANDBOX_TOKEN`. Anyone holding this token can spend sandbox capacity. Keep it private and restrict access to the preview. Neither credential belongs in a job.

To run a job against a configured preview, set `GROVE_SANDBOX_URL` to its full HTTPS URL ending in `/v1/sandbox` and set the matching `GROVE_SANDBOX_TOKEN` in the CLI or owner API environment. From a trusted repository, run

```sh
grove run --location cloudflare --command 'test -f README.md && echo verified'
```

This sends the selected Git commit's file tree and the command to the endpoint. The request carries `archive` (base64 tar) and `command` (Bash). A completed job returns `exit_code`, `log` and a new `archive`. Limits are 8 MiB per decoded tar, 16 KiB per command, 90 seconds of execution and the final 64 KiB of output. Inspect the result in **Runs**. Treat all returned files as untrusted. An HTTP error may mean the job ran without returning its result.

## Durable storage work

[GitPushLog](log.ts) implements the [S3 publication decision](../../docs/s3-push-log.md) separately. [S3Storage](s3.ts) signs requests to an Amazon S3 general purpose bucket. It needs scoped read, write and bucket listing permissions. The preview takes no AWS credentials and the native daemon still publishes to SQLite.

1. An authenticated Git host must validate the pack, permissions and reachable objects before calling `push`. A single operation ID identifies each attempted update across retries.
2. The log stores immutable packs under `v1/<project>/packs/`. A conditional replacement of `v1/<project>/index.json` publishes the ordered ref transaction. After a timeout, reconcile using the same operation ID.
3. A reader must call `hydrate` and successfully apply all missing entries before serving current refs. If it cannot verify the index or a pack, fail the read.

The tests use a simulated object store, a signed request fixture and a real Git client for recovery. They do not contact AWS or Cloudflare. Production use requires integration with native push and read paths, durable project metadata, bounded compaction, migration and live failure tests. Do not point a working remote at the preview.
