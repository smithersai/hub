"""Exercise --check on a clean copy and after changing each reviewed function."""
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from run_smt_suite import HERE, MODELS, ROOT

with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    suite = root / "verify/smt"
    shutil.copytree(HERE, suite)
    for path, _ in MODELS.values():
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(ROOT / path, root / path)
    command = [sys.executable, suite / "run_smt_suite.py", "--check"]
    subprocess.run(command, check=True)
    for path, start in MODELS.values():
        source = root / path
        original = source.read_text()
        source.write_text(original.replace(start + "(", start + "( /* drift */ ", 1))
        result = subprocess.run(command, text=True, capture_output=True)
        if result.returncode != 1 or "implementation pin drift" not in result.stderr:
            raise SystemExit(f"missed pin drift in {path}")
        source.write_text(original)
    print(f"Rejected drift in {len(MODELS)} production functions")
