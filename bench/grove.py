"""Measure the built Grove CLI and loopback API on a disposable Git repository.

Run `python3 -B bench/grove.py --output result.json`. Add `--baseline old.json` to compare.
Use `--against /path/to/old/grove` for alternating rounds on a shared machine.
GROVE_BIN selects the binary. GROVE_REVISION and GROVE_BUILD label the result.
Exit 1 means a regression. Exit 2 means a wrong answer, a failed run or an unusable baseline.
cli_state_cold starts a process with no saved Grove state. The system file cache stays warm.
CLI times include process start. HTTP times include the connection, which the server always closes.
"""
import argparse
from contextlib import ExitStack, contextmanager
import hashlib
import http.client
import json
import math
import os
from pathlib import Path
import platform
import re
from statistics import median
import subprocess
import sys
import tempfile
import time

BENCHMARK = {"name": "grove", "version": 1, "unit": "ms", "p95": "nearest rank"}
OPERATIONS = ("cli_state_cold", "cli_state", "http_state", "http_poll", "http_open", "http_edit", "http_discard")
TARGET = "src/part_03/file_04.txt"
COMMITS, TOPICS, POLLS = 60, 8, 10
HANG_SECONDS = 120  # Stops a stuck request. It never judges speed.
RELATIVE_LIMIT, FLOOR_MS = 0.10, 0.25


def check(condition, message):
    if not condition:
        raise ValueError(message)


def build_fixture(repo, git):
    """Fixed text, names and dates give the same commit hash on every machine."""
    def data(text):
        return b"data %d\n%s\n" % (len(text.encode()), text.encode())

    paths = ["README.md"] + [f"{top}/part_{d:02}/file_{f:02}.txt"
                             for top in ("docs", "src", "tests") for d in range(8) for f in range(10)]
    files, stream = {}, b""
    for number in range(COMMITS):
        stream += b"commit refs/heads/main\ncommitter Bench <bench@example.invalid> %d +0000\n" % (
            1_700_000_000 + number * 3600) + data(f"Change {number}")
        for path in paths if number == 0 else [paths[number * 37 % len(paths)]]:
            lines = (f"{path} line {n} value {n * 7919 % 104729}\n" for n in range(40 + sum(path.encode()) % 160))
            files[path] = "".join(lines) + f"revision {number}\n"
            stream += b"M 100644 inline %s\n" % path.encode() + data(files[path])
    stream += b"".join(b"reset refs/heads/topic/%d\nfrom refs/heads/main\n\n" % n for n in range(TOPICS))
    repo.mkdir()
    git("init", "-q", "-b", "main", "--object-format=sha1")
    git("fast-import", "--quiet", stdin=stream)
    git("reset", "-q", "--hard")
    return files, {"head": git("rev-parse", "HEAD"), "files": len(files), "commits": COMMITS, "branches": TOPICS + 1,
                   "bytes": sum(map(len, files.values())), "opened_bytes": len(files[TARGET])}


@contextmanager
def workload(binary, repo, root, env, files, head):
    root.mkdir(mode=0o700)
    env = {**env, "HOME": str(root)}
    samples = {name: [] for name in OPERATIONS}
    owner, original = os.urandom(32).hex(), files[TARGET]
    shared = {**env, "GROVE_HOME": str(root / "shared"), "GROVE_API_TOKEN": owner}

    def finish(start, raw, succeeded):
        elapsed = (time.perf_counter_ns() - start) / 1e6
        reply = json.loads(raw)
        check(succeeded and reply["ok"] is True, f"Grove refused a request: {reply.get('error')}")
        return elapsed, reply["data"]

    def cli(environment):
        start = time.perf_counter_ns()
        done = subprocess.run([binary, "state", "--repo", repo], stdin=subprocess.DEVNULL, capture_output=True,
                              env=environment, timeout=HANG_SECONDS)
        return finish(start, done.stdout, done.returncode == 0)

    def verify(view, path="", content=None, edited=False):
        check((view["head"], view["branch"], view["path"]) == (head, "main", path), "Wrong commit, branch or path")
        check(view["content"] == content and view["edited"] is edited, "Wrong file content")
        check(len(view["history"]) == min(50, COMMITS) and len(view["branches"]) == TOPICS + 1, "Wrong history")
        if not path:
            names = {entry["name"] for entry in view["entries"] if entry["message"]}
            expected = {name.split("/")[0] for name in files}
            check(names == expected and view["readme"] == files["README.md"], "Wrong directory listing or README")
        return view["version"]

    def post(action, **fields):
        body = json.dumps({"action": action, **fields}).encode()
        headers = {"Authorization": "Bearer " + owner, "Content-Type": "application/json"}
        start = time.perf_counter_ns()
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=HANG_SECONDS)
        connection.request("POST", "/v1/action", body, headers)
        with connection.getresponse() as response:
            return finish(start, response.read(), response.status == 200)

    verify(cli(shared)[1])
    server = subprocess.Popen([binary, "serve", "--repo", repo, "--port", "0"], stdout=subprocess.PIPE, env=shared)
    try:
        port = json.loads(server.stdout.readline())["port"]

        def run_round(number):
            def record(name, result):
                if number >= 0:  # Warmup rounds have negative numbers.
                    samples[name].append(round(result[0], 6))
                return result[1]

            # Each round starts at the repository root with no edits, so saved state stays the same size.
            version = verify(post("open", path="")[1])
            fresh = {**env, "GROVE_HOME": str(root / f"fresh{number}")}
            check(verify(record("cli_state_cold", cli(fresh))) == 1, "The cold state was not new")
            check(verify(record("cli_state", cli(shared))) == version, "The CLI and server disagree")
            check(verify(record("http_state", post("state"))) == version, "A read changed the version")
            for _ in range(POLLS):
                check(record("http_poll", post("poll", version=version)) is None, "An unchanged poll returned state")
            opened = verify(record("http_open", post("open", path=TARGET)), TARGET, original)
            check(verify(post("poll", version=version)[1], TARGET, original) == opened == version + 1, "Stale poll")
            text = original + f"edit {number}\n"
            saved = verify(record("http_edit", post("edit", path=TARGET, head=head, body=text)), TARGET, text, True)
            check(verify(cli(shared)[1], TARGET, text, True) == saved == opened + 1, "The edit was not saved")
            verify(record("http_discard", post("discard", path=TARGET)), TARGET, original)

        yield run_round, samples
    finally:
        server.kill()
        server.wait()
        server.stdout.close()


def run_rounds(config, candidate, reference=None):
    """Reverse the order on alternate pairs to balance the first-run advantage."""
    for n in range(-config["warmup_rounds"], config["rounds"]):
        if reference is not None and n % 2 == 0:
            reference(n)
        candidate(n)
        if reference is not None and n % 2:
            reference(n)


def summarize(samples):
    ranked, middle = sorted(samples), median(samples)
    error = 1.858 * median(abs(x - middle) for x in ranked) / math.sqrt(len(ranked))  # Of the median, for normal noise.
    return {"count": len(ranked), "median": middle, "p95": ranked[math.ceil(len(ranked) * 0.95) - 1],
            "min": ranked[0], "max": ranked[-1], "standard_error": error}


def check_baseline(old, new):
    """Rejects a baseline before the run when its times would mean something else."""
    check(new["config"]["build"] != "unspecified", "Set GROVE_BUILD to compare with a baseline")
    for part in ("benchmark", "config", "fixture", "machine"):
        check(old[part] == new[part], f"The baseline has a different {part}: {old[part]}. This run has {new[part]}")
    for name in OPERATIONS:
        values, count = old["samples"][name], new["config"]["rounds"] * (POLLS if name == "http_poll" else 1)
        check(len(values) == count and all(type(x) in (int, float) and math.isfinite(x) and x > 0 for x in values),
              f"The baseline has bad samples: {name}")


def compare(old, new):
    """A median regresses when it slows by more than 10%, 0.25 ms and three standard errors."""
    before, after = summarize(old), summarize(new)
    change = after["median"] - before["median"]
    noise = max(FLOOR_MS, 3 * math.hypot(before["standard_error"], after["standard_error"]))
    return {"baseline": before, "median_change": change, "p95_change": after["p95"] - before["p95"],
            "noise_floor": noise, "regressed": change > max(noise, RELATIVE_LIMIT * before["median"])}


def machine():
    """Describes the hardware and system. The host name stays out of the result."""
    if sys.platform == "darwin":
        cpu = subprocess.check_output(["/usr/sbin/sysctl", "-n", "machdep.cpu.brand_string"], text=True).strip()
    else:
        found = re.search(r"^model name\s*:\s*(.+)$", Path("/proc/cpuinfo").read_text(), re.M)
        cpu = found[1] if found else "unknown"
    system = platform.uname()
    return dict(system=system.system, release=system.release, arch=system.machine, cpu=cpu, cpu_count=os.cpu_count())


def run(args):
    binary = Path(os.environ.get("GROVE_BIN") or Path(__file__).parents[1] / "zig-out/bin/grove").resolve()
    check(args.output is None or args.output not in (str(binary), args.baseline, args.against),
          "The output would replace an input")
    baseline = json.loads(Path(args.baseline).read_text()) if args.baseline else None
    revision, build = (os.environ.get(name) or "unspecified" for name in ("GROVE_REVISION", "GROVE_BUILD"))
    check(re.fullmatch(r"[A-Za-z0-9_.+=:, -]{1,160}", revision + build), "GROVE_REVISION or GROVE_BUILD is unsafe")
    with tempfile.TemporaryDirectory(prefix="grove-bench-") as scratch:
        root = Path(scratch).resolve()
        repo = root / "project"
        # A scratch home keeps the operator's Git settings and Grove state out of the run.
        env = {key: os.environ[key] for key in ("PATH", "TMPDIR", "DEVELOPER_DIR") if key in os.environ}
        env.update(HOME=str(root), LC_ALL="C", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)

        def git(*arguments, stdin=b""):
            command = ["git", "-c", "user.name=Bench", "-c", "user.email=bench@example.invalid", "-C", repo, *arguments]
            return subprocess.check_output(command, input=stdin, env=env, timeout=HANG_SECONDS).decode().strip()

        files, fixture = build_fixture(repo, git)
        mode, rounds, warmup = ("smoke", 5, 1) if args.smoke else ("full", 40, 3)
        config = {"mode": mode, "rounds": rounds, "warmup_rounds": warmup, "polls_per_round": POLLS, "build": build,
                  "git": git("--version"), "python": platform.python_version()}
        result = {"benchmark": BENCHMARK, "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                  "revision": revision, "binary_sha256": hashlib.sha256(binary.read_bytes()).hexdigest(),
                  "config": config, "fixture": fixture, "machine": machine()}
        if args.baseline:
            check_baseline(baseline, result)
        refs = git("show-ref")
        with ExitStack() as stack:
            def start(exe, name):
                return stack.enter_context(workload(exe, repo, root / name, env, files, fixture["head"]))

            candidate, samples = start(binary, "candidate")
            reference = None
            if args.against:
                config["order"] = "alternating"
                control = Path(args.against)
                reference, controls = start(control, "reference")
                baseline = {"binary_sha256": hashlib.sha256(control.read_bytes()).hexdigest(), "samples": controls}
                result["reference"] = baseline
            run_rounds(config, candidate, reference)
        check(git("show-ref") == refs and not git("status", "--porcelain"), "Grove changed the repository")
    comparison = {name: compare(baseline["samples"][name], samples[name]) for name in OPERATIONS} if baseline else {}
    regressed = [name for name, row in comparison.items() if row["regressed"]]
    result.update(summary={k: summarize(v) for k, v in samples.items()}, comparison=comparison, samples=samples)
    text = json.dumps(result, indent=2, allow_nan=False) + "\n"
    Path(args.output).write_text(text) if args.output else sys.stdout.write(text)
    for name, row in result["summary"].items():
        print(f"{name:15} median {row['median']:9.3f} ms  p95 {row['p95']:9.3f} ms  n={row['count']}",
              "REGRESSED" if name in regressed else "", file=sys.stderr)
    return int(bool(regressed))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Measure Grove on a disposable Git repository.")
    parser.add_argument("--smoke", action="store_true", help="take 5 rounds instead of 40")
    parser.add_argument("--output", type=os.path.realpath, help="write JSON here instead of standard output")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--baseline", type=os.path.realpath, help="compare with an earlier result from this machine")
    group.add_argument("--against", type=os.path.realpath, help="alternate rounds with a trusted local reference binary")
    try:
        sys.exit(run(parser.parse_args()))
    except Exception as problem:  # Every failure must differ from a regression.
        print(f"Benchmark failed: {type(problem).__name__}: {problem}", file=sys.stderr)
        sys.exit(2)
