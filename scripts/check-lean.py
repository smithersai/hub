"""Inventory project proofs and reject unchecked declarations."""
from pathlib import Path
import re

modules = sorted(p for p in Path("formal").rglob("*.lean") if ".lake" not in p.parts)
theorems = 0
imports = {}
for path in modules:
    code = re.sub(r"/-.*?-/", "", path.read_text(), flags=re.S)
    code = re.sub(r"--[^\n]*", "", code)
    if re.search(r"\b(sorry|admit|axiom)\b", code):
        raise SystemExit(f"Unchecked declaration in {path}")
    relative = path.relative_to("formal").with_suffix("")
    if relative.parts[0] == "HubFormal":
        imports[".".join(relative.parts)] = re.findall(r"^\s*import\s+(HubFormal\.[\w.]+)", code, re.M)
    theorems += len(re.findall(r"^(?:private )?theorem ", code, flags=re.M))
# Lake builds the HubFormal root. Follow transitive imports so a detached
# source file cannot contribute theorems that Lake does not compile.
pending = ["HubFormal"]
seen = set()
while pending:
    name = pending.pop()
    if name in seen:
        continue
    if name not in imports:
        raise SystemExit(f"Missing Lean module {name}")
    seen.add(name)
    pending.extend(imports[name])
unreachable = sorted(imports.keys() - seen)
if unreachable:
    raise SystemExit("Not imported by HubFormal: " + ", ".join(unreachable))
if theorems == 0:
    raise SystemExit("No Lean theorems found")
print(f"{len(modules)} Lean modules, {theorems} theorems including private helpers")
