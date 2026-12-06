"""Check reviewed implementation spans and require a witness and a refutation per model."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
MODELS = {
    "auth": ("src/Auth.ts", "export function verifyAuthToken"),
    "cas": ("src/internal/sqlite.ts", "export function kvCompareAndSwap"),
    "http": ("src/Http.vibe", "function errorToStatus"),
    "ref": ("src/internal/refPolicy.ts", "export function canWriteRef"),
}


def source_pin(path, start):
    lines = (ROOT / path).read_bytes().splitlines(keepends=True)
    first, = [i for i, line in enumerate(lines) if line.startswith(start.encode() + b"(")]
    last = next(i for i in range(first + 1, len(lines)) if lines[i].rstrip() == b"}")
    return hashlib.sha256(b"".join(lines[first:last + 1])).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="check pins without running Z3")
    args = parser.parse_args()
    pins = json.loads((HERE / "model_pins.json").read_text())
    current = {name: source_pin(*span) for name, span in MODELS.items()}
    if pins != current:
        raise SystemExit("implementation pin drift: review the SMT model and source together")
    proofs = {p.stem: p for p in (HERE / "proofs").glob("*.smt2")}
    if proofs.keys() != MODELS.keys():
        raise SystemExit("SMT inventory differs from pinned models")
    if not args.check:
        for name, proof in sorted(proofs.items()):
            result = subprocess.run(["z3", str(proof)], capture_output=True, text=True, timeout=20)
            if result.returncode or result.stderr or result.stdout.splitlines() != ["sat", "unsat"]:
                raise SystemExit(f"{name}: {result.stdout}{result.stderr}")
    print(f"{len(current)} source pins checked, {0 if args.check else len(proofs)} models solved")


if __name__ == "__main__":
    main()
