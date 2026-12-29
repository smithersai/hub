"""Check Grove's implementation boundaries and regenerate every Lean oracle."""

from hashlib import sha256
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
SYNC = "zig/grove_sync.zig"
LOG = "grove/cloud/log.ts"

# Pin the production code on which the models rely. Any digest change requires
# review of that model and its correspondence tests. The probes exercise the
# detector itself and must each occur inside their respective boundary.
PINS = (
    (SYNC, "    fn contains(", "    fn agree(", "rev-list",
     "b292b1256a2f250123ab32ab352b179f2ff1efb9e74f5ab0735f63a816945aad"),
    (SYNC, "    fn advance(", "    /// Plain push:", "s.contains(remote, local)",
     "0d50e5f0d3cac3d79b788fa752d70e1649d139404afd5113334de3fb6649945a"),
    (SYNC, "const Facts = struct", "fn line(", "if (f.local_kept)",
     "f014acbac4d694896619be839e997b82f276426655756834cf7f0f636eb7ffd4"),
    (SYNC, "pub fn setEnabled(", "fn failed(", "generation=?11",
     "87fd9819a890ef3dbc3f7363a80fedb19326e405bda11e296214e254d9e9cfd7"),
    (SYNC, "    /// Plain push:", "    fn unmoved(", "--no-overwrite-ignore",
     "7f848227b0f267e68a1364011acad5c092fbdc941c81db5648eb49372b7e926d"),
    ("zig/grove_overlay.zig", "pub const limits", "/// A patch that", "SET body=excluded.body",
     "6210c079b814655ad0f785d167eb4731072b4f80b4aa4d1d7a8bf5a4b1050540"),
    (LOG, "  async push(request:", "  async hydrate(", "await this.#upload(bytes, pack)",
     "e60f53428aa10c1c6e4388b56de15589b48a3f38ec4cde7e3eb86c5155d3224c"),
    (LOG, "  async hydrate(", "  async #pause(", "await this.#storage.put(this.#packKey(pack)",
     "b859c8b4452ca3557cc2a4da6cd1c4cfd158efdcd54447b8c0f101ad48d06a01"),
)

TABLES = (
    ("Sync", "zig/grove_sync_cases.txt", 16),
    ("Check", "zig/grove_check_cases.txt", 625),
    ("Publication", "grove/cloud/publication_cases.txt", 96),
    ("Overlay", "zig/grove_overlay_cases.txt", 383),
)


def verify_source(source, start, end, digest):
    if source.count(start) != 1 or source.count(end) != 1:
        raise ValueError(f"Ambiguous Grove boundary at {start.strip()}")
    section = source[source.index(start):source.index(end)]
    if not section or sha256(section.encode()).hexdigest() != digest:
        raise ValueError(f"Review {start.strip()} against Lean and its conformance tests before updating its pin")


def check():
    for path, start, end, probe, digest in PINS:
        source = (ROOT / path).read_text()
        verify_source(source, start, end, digest)
        try:
            verify_source(source.replace(probe, "changed"), start, end, digest)
        except ValueError:
            continue
        raise AssertionError(f"Missed drift at {path} {probe}")
    print(f"{len(PINS)} source pins, {len(PINS)} mutations rejected")

    for name, path, lines in TABLES:
        cases = subprocess.check_output(["lake", "env", "lean", "--run", f"Grove{name}Cases.lean"],
                                        cwd=ROOT / "formal", timeout=120)
        if len(cases.splitlines()) != lines or cases != (ROOT / path).read_bytes():
            raise SystemExit(f"Review {path} against Grove{name}Cases.lean")
        print(f"{name} matched {lines} fixture lines")


if __name__ == "__main__":
    check()
