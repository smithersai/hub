"""Guard the assumptions between Git ancestry, Zig's decision and the Lean table."""

from hashlib import sha256
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
# The exhaustive table checks the pure decision. A change to the Git predicates
# or to the mapping of a decision to a side effect also needs a proof review.
PINS = (
    ("    fn contains(", "    fn agree(", "b292b1256a2f250123ab32ab352b179f2ff1efb9e74f5ab0735f63a816945aad"),
    ("    fn advance(", "    /// Plain push:", "0d50e5f0d3cac3d79b788fa752d70e1649d139404afd5113334de3fb6649945a"),
    ("const Facts = struct", "fn line(", "f014acbac4d694896619be839e997b82f276426655756834cf7f0f636eb7ffd4"),
)


def verify_source(source):
    for start, end, digest in PINS:
        if source.count(start) != 1 or source.count(end) != 1:
            raise ValueError(f"Review the Grove sync boundary at {start.strip()}")
        section = source[source.index(start):source.index(end)]
        if sha256(section.encode()).hexdigest() != digest:
            raise ValueError(f"Review {start.strip()} against HubFormal.GroveSync before updating its pin")


def check():
    source = (ROOT / "zig/grove_sync.zig").read_text()
    verify_source(source)
    # Deliberately edit each region in memory. A pin that ignores the change
    # cannot protect a future refactor.
    for line in ("rev-list", "s.contains(remote, local)", "if (f.local_kept)"):
        try:
            verify_source(source.replace(line, "changed"))
        except ValueError:
            continue
        raise AssertionError(f"Missed drift at {line}")

    cases = subprocess.check_output(["lake", "env", "lean", "--run", "GroveSyncCases.lean"],
                                    cwd=ROOT / "formal", timeout=120)
    if len(cases.splitlines()) != 16 or cases != (ROOT / "zig/grove_sync_cases.txt").read_bytes():
        raise SystemExit("Lean table differs from the fixture compiled into zig build test-grove")
    print("3 sync source pins, 3 mutations rejected, 16 Lean decisions checked")


if __name__ == "__main__":
    check()
