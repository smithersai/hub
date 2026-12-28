"""Prove that an unimported theorem cannot count toward compiled coverage."""
from pathlib import Path
import subprocess
import sys
import tempfile

checker = Path(__file__).with_name("check-lean.py").resolve()
with tempfile.TemporaryDirectory() as directory:
    root = Path(directory) / "formal"
    library = root / "HubFormal"
    library.mkdir(parents=True)
    (root / "HubFormal.lean").write_text("import HubFormal.StateMachine\n")
    machine = library / "StateMachine.lean"
    policy = library / "RefPolicy.lean"
    policy.write_text("theorem allowed : True := by trivial\n")
    machine.write_text("import HubFormal.RefPolicy\n")
    command = [sys.executable, checker]
    subprocess.run(command, cwd=directory, check=True)
    machine.write_text("-- import HubFormal.RefPolicy\n")
    result = subprocess.run(command, cwd=directory, text=True, capture_output=True)
    if result.returncode != 1 or "HubFormal.RefPolicy" not in result.stderr:
        raise SystemExit(f"Missing policy module was counted: {result}")
