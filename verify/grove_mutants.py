"""Can the isolated unit suite detect realistic incorrect, compilable changes?

Only mutate a temporary source tree. Infrastructure failures, build failures,
stale replacement patterns and failures of an unrelated test never count.
"""
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
# File, original, substitute, prefix of the required failing assertion's test.
CASES = (
    ("state", "title=?2 AND body=?3", "title=?2 OR body=?3", "agent submission"),
    ("state", "value.len > max or", "value.len >= max or", "text and numeric"),
    ("state", "std.mem.reverse(Message, comments.items);", "", "empty threads"),
    ("runs", "max_active - 1", "max_active", "refusing a fifth run"),
    ("runs", "id<=(SELECT max(id) FROM grove_runs)", "id<(SELECT max(id) FROM grove_runs)", "a late sandbox"),
    ("sync", "generation=?11", "generation>=?11", "delayed sync"),
    ("sync", "if (f.remote_kept) .push", "if (f.local_kept) .push", "only a fast-forward"),
    ("overlay", "DELETE FROM grove_edits WHERE branch=? AND path=?",
     "DELETE FROM grove_edits WHERE branch=? AND path LIKE ?", "literal keys"),
    ("overlay", "body=excluded.body", "body=excluded.body,original=excluded.body", "edits stay private"),
    ("", "now - cached.time < 15", "now - cached.time <= 15", "only recent desktop"),
    # A repeated path in one branch can save bytes without crossing a view
    # boundary. Copies of a commit, by contrast, each contribute to baseline.
    ("storage", "copies > 1 or slot.value_ptr.view != view", "copies > 0 or slot.value_ptr.view != view",
     "storage counts equal payloads"),
    ("storage", "std.math.mul(u64, size, copies)", "std.math.mul(u64, size, @min(1, copies))",
     "storage applies saved edits"),
)


def unit(root):
    result = subprocess.run(["zig", "build", "unit-grove", "-j2", "--summary", "all", "--color", "off"],
                            cwd=root, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            timeout=300, text=True, errors="replace")
    # A failed build may include the runner's environment. Keep only test diagnostics.
    lines = [line for line in result.stdout.splitlines() if "failed command:" not in line]
    return result.returncode, "\n".join(lines)


def main():
    with tempfile.TemporaryDirectory(prefix="grove-mutations-") as temp:
        root = Path(temp)
        for name in ("build.zig", "build.zig.zon"):
            shutil.copyfile(ROOT / name, root / name)
        shutil.copytree(ROOT / "zig", root / "zig", ignore=shutil.ignore_patterns("node_modules", "zig-out", ".zig-cache"))
        code, log = unit(root)
        if code or "tests passed" not in log:
            raise SystemExit(f"Clean control failed\n{log[:1500]}")
        print("PASS unmodified unit suite", flush=True)
        for suffix, before, after, expected in CASES:
            module = "grove" + ("_" + suffix if suffix else "")
            path = root / "zig" / f"{module}.zig"
            original = path.read_text()
            if original.count(before) != 1:
                raise SystemExit(f"Revisit mutation of {module} at {before!r}")
            path.write_text(original.replace(before, after))
            try:
                code, log = unit(root)
            finally:
                path.write_text(original)
            name = f"{module}.test.unit: {expected}"
            if code == 0:
                raise SystemExit(f"Survived in {module}: {before!r} -> {after!r}")
            if not re.search(re.escape(name) + r"[^\n]*' failed:", log):
                raise SystemExit(f"Missing test failure for {name}\n{log[:1500]}")
            print(f"DETECTED {before!r} -> {after!r} by {name}", flush=True)
        print(f"PASS {len(CASES)} of {len(CASES)} targeted faults detected")


if __name__ == "__main__":
    main()
