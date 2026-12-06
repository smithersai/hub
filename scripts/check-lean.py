"""Inventory project proofs and reject unchecked declarations."""
from pathlib import Path
import re

modules = sorted(p for p in Path("formal").rglob("*.lean") if ".lake" not in p.parts)
theorems = 0
for path in modules:
    code = re.sub(r"/-.*?-/", "", path.read_text(), flags=re.S)
    code = re.sub(r"--[^\n]*", "", code)
    if re.search(r"\b(sorry|admit|axiom)\b", code):
        raise SystemExit(f"Unchecked declaration in {path}")
    theorems += len(re.findall(r"^(?:private )?theorem ", code, flags=re.M))
print(f"{len(modules)} Lean modules, {theorems} theorems including private helpers")
