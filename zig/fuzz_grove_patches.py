"""Compare a growing private patch with stock Git in both directions after every edit."""
import argparse
from collections import Counter
from pathlib import Path
import subprocess
import tempfile

from fuzz_grove import ACTORS, BIN, Run, WORDS


def mutate(rng, body):
    lines = body.splitlines(keepends=True)
    at = rng.randrange(len(lines) + 1)
    end = at + rng.randrange(1, 6)
    insert = [rng.choice(WORDS) + rng.choice(["\n", "\r\n", ""]) for _ in range(rng.randrange(6))]
    # Force repeated lines, separated hunks, final-newline changes and full reversions.
    return rng.choice([None, "", body.rstrip("\n") + "\n", body.rstrip("\n"),
                       "line\n" * rng.randrange(40), "".join(lines[:at] + insert + lines[end:]),
                       "first\n" + body + "last"])


def run_cases(root, seed, steps):
    run = Run(root, seed)
    rng = run.rng
    files = {
        "empty": "",
        'src/a "b".txt': "é\n漢字\n🌱",
        "src/space name": "line\n" * 50,
        "src/slash\\name": "--- a\n+++ b\n@@ -1 +1 @@\n",
        "src/utf8": "line\r\nline\r\nlast\r",
        "start": "already here\n",
        "src/deep": "".join(f"old{i}\n" for i in range(600)),
    }
    private = files.copy()
    (run.repo / "src").mkdir(parents=True)
    run.git("init", "-q", "--template=", "-b", "main")
    for path, text in files.items():
        (run.repo / path).write_bytes(text.encode())
    (run.repo / "start").chmod(0o755)
    run.git("add", ".")
    run.git("commit", "-qm", "base")
    head, tree = run.git("rev-parse", "HEAD"), run.git("rev-parse", "HEAD^{tree}")
    oracle = root / "oracle"
    run.git("clone", "--quiet", "--no-local", "--no-checkout", ".", oracle)
    run.git("-C", oracle, "read-tree", head)
    run.baseline = run.snapshot()
    counts = Counter()
    run.serve()
    try:
        def request(**action):
            error, data = run.call(rng.choice(ACTORS), action)
            assert error is None, (action["action"], error)
            return data

        request(action="tab", tab="changes")
        for i in range(steps):
            path = list(files)[i] if i < len(files) else rng.choice(list(files))
            if i < len(files):
                body = "" if path != "empty" else "first\n"
            else:
                body = mutate(rng, private[path])
            private[path] = files[path] if body is None else body
            request(action="open", path=path)
            result = request(action="edit", path=path, head=head, body=private[path])
            assert result["content"] == private[path]
            assert result["diff_source"] == ("commit" if private == files else "private")
            if private == files:
                counts["clean"] += 1
                continue
            patch = result["diff"].encode()
            cmd = ["git", "-C", oracle, "apply", "--cached", "--whitespace=nowarn"]
            subprocess.run(cmd, env=run.env, input=patch, check=True, timeout=30)
            actual = run.git("-C", oracle, "ls-files", "--stage", "-z").strip("\0").split("\0")
            assert len(actual) == len(files)
            seen = set()
            for row in actual:
                meta, name = row.split("\t", 1)
                mode, oid, stage = meta.split()
                assert name not in seen and stage == "0"
                seen.add(name)
                assert mode == ("100755" if name == "start" else "100644")
                raw = subprocess.check_output(["git", "-C", oracle, "cat-file", "blob", oid], env=run.env, timeout=30)
                assert raw == private[name].encode(), (name, raw[:100], private[name][:100])
            subprocess.run([*cmd, "--reverse"], env=run.env, input=patch, check=True, timeout=30)
            assert run.git("-C", oracle, "write-tree") == tree
            counts["forward+reverse"] += 1
            counts["files_checked"] += len(seen)
    except Exception:
        print(f"Replay with python3 -B zig/fuzz_grove_patches.py --seed {seed} --steps {steps}", flush=True)
        raise
    finally:
        run.stop()
    assert run.snapshot() == run.baseline, "the source repository changed"
    print(f"PASS patches seed={seed} steps={steps} {dict(counts)}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seed", type=int, default=3187)
    parser.add_argument("--steps", type=int, default=16)
    args = parser.parse_args()
    if not __debug__ or not BIN.is_file() or args.steps < 1:
        parser.error("enable assertions, build Grove and request at least one step")
    with tempfile.TemporaryDirectory(prefix="grove-patches-") as scratch:
        run_cases(Path(scratch).resolve(), args.seed, args.steps)
