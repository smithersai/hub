"""Require a reviewed content digest and evidence tier for each production module."""
from pathlib import Path
import hashlib
import os
import re

root = Path(__file__).resolve().parents[1]
paths = sorted(p for folder in ["src", "bin"] for p in (root / folder).rglob("*")
               if p.suffix in {".ts", ".js", ".mjs", ".vibe"})
audit = (root / "SAFETY.md").read_text()
rows = re.findall(r"^\| `([^|]+?)` \| \[(FV|FUZZ|TEST|ARG)\] \| ([^|]+) \| `([a-f0-9]{64})` \|$", audit, re.M)
expected = {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest() for p in paths}
recorded = {name: digest for name, _, _, digest in rows}
if len(recorded) != len(rows):
    raise SystemExit("duplicate audit entry")
drift = sorted(name for name in recorded.keys() | expected.keys() if recorded.get(name) != expected.get(name))
if "UPHILL_METRICS" in os.environ:
    with open(os.environ["UPHILL_METRICS"], "a") as out:
        print(f"audit-drift {len(drift)}", file=out)
if drift:
    raise SystemExit("Review audit entries for " + ", ".join(drift))
print(f"{len(rows)} audited production modules, 0 drift")
