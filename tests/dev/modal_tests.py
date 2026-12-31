#!/usr/bin/env python3
"""Run Recurse test stages and browser groups on Modal preemptible containers."""

import argparse
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

import modal

USAGE = """\
python3 tests/dev/modal_tests.py [--sha REF] [--containers N] [--environment NAME]
                                 [--logs DIR] UNIT [UNIT ...]

Runs the code under test on parallel Modal containers, one unit per container
at a time, and prints the local runners' summary lines. Exit status 0 means
every unit passed.

UNIT is one of:
  browser          every group in tests/mobile_browser/index.ts
  GROUP            one browser group, such as thread or sidebar
  web, ts, tla     the tests/check.sh stage of that name
  wire             bun tests/dev/wire_budget.ts
  all              web, ts, browser, tla and wire
The perf stage (tests/dev/hotpath_gates.ts) asserts timings, so it stays local.

The code under test is the working tree (tracked files and untracked files git
does not ignore, as they are when the run starts) on top of HEAD, or with --sha
that commit. Containers get that commit and commits named by full ID in its
tests/mobile_browser files, without their ancestors. Modal reruns a unit whose
container was preempted; test failures are never retried. Each run uses its own ephemeral
Modal app, stopped when the run ends or is interrupted.

Environment:
  MODAL_ENVIRONMENT        Modal environment for the app (or --environment);
                           unset uses the Modal profile's default.
  RECURSE_MODAL_TESTS_APP  app name prefix (default recurse-tests); each run
                           appends a random suffix.
Modal credentials come from the Modal client's own configuration.
"""

CPU = (1.0, 16.0)
MEMORY = (2048, 16384)
CPU_PRICE = 0.0000131
MEMORY_PRICE = 0.00000222
SCALEDOWN = 2
RTK_VERSION = "0.43.0"
RTK_SHA256 = "ff8a1e7766496e175291a85aeca1dc97c9ff6df33e51e5893d1fbc78fea2a609"
# Prompt checks rewrite the checkout path wherever it appears, so it must not
# be a substring of prompt text ("/work" would match "/worktree").
CHECKOUT = "/srv/recurse"
STAGES = {
    "web": "bash tests/check.sh web",
    "ts": "bash tests/check.sh ts",
    "tla": "bash tests/check.sh tla",
    "wire": "bun src/launcher/dependencies.ts && bun run build && bun tests/dev/wire_budget.ts",
}
SETUP = """set -e
tar -xf /ship/code.tar
git init -q
git index-pack --stdin < /ship/objects.pack > /dev/null
cp /ship/shallow .git/shallow
git update-ref HEAD "$(head -n 1 .git/shallow)"
git reset -q
bun run build
bun -e 'const { groups } = await import("./tests/mobile_browser/index.ts");
console.log(JSON.stringify(Object.fromEntries(groups.map(([n, t]) => [n, t.map((x) => x.name)]))));'
"""
STATUS = re.compile(r"^(PASS|FAIL): ([a-z0-9-]+/\w+)$")
BOUNDARY = re.compile(r"^(PASS:|FAIL:|Browser progress:|Group timing:)")


def git(repo, *args):
    command = ["git", "-C", str(repo), *args]
    return subprocess.run(command, check=True, capture_output=True, text=True).stdout


def snapshot_commits(repo, commit):
    try:
        ids = git(repo, "grep", "-IhowE", "[0-9a-fA-F]{40}", commit, "--", "tests/mobile_browser")
    except subprocess.CalledProcessError as error:
        if error.returncode != 1:
            raise
        return [commit]
    commits = [commit]
    for oid in sorted(set(ids.lower().split()) - {commit}):
        try:
            if git(repo, "cat-file", "-t", oid).strip() == "commit":
                commits.append(oid)
        except subprocess.CalledProcessError:
            print(f"Warning: {oid} named in tests/mobile_browser is missing locally", file=sys.stderr)
    return commits


def snapshot(repo, sha, ship, code):
    """Archive the code and shallow commits into ship; unpack a copy into code."""
    commit = git(repo, "rev-parse", "--verify", f"{sha or 'HEAD'}^{{commit}}").strip()
    commits = snapshot_commits(repo, commit)
    (ship / "shallow").write_text("\n".join(commits) + "\n")
    objects = git(repo, "rev-list", "--no-walk", "--objects", "--no-object-names", *commits)
    with open(ship / "objects.pack", "wb") as pack:
        subprocess.run(
            ["git", "-C", str(repo), "pack-objects", "--window=0", "--stdout", "-q"],
            input=objects.encode(),
            stdout=pack,
            check=True,
        )
    archive = ship / "code.tar"
    if sha:
        git(repo, "archive", "-o", str(archive), commit)
        label = commit
    else:
        listed = git(repo, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
        names = [name for name in listed.split("\0") if name and os.path.lexists(repo / name)]
        (ship / "files").write_text("\0".join(names))
        subprocess.run(
            ["tar", "-c", "--no-recursion", "--null", "-T", str(ship / "files"), "-f", str(archive)],
            cwd=repo,
            check=True,
        )
        (ship / "files").unlink()
        dirty = git(repo, "status", "--porcelain").strip()
        label = f"{commit} + uncommitted changes" if dirty else commit
    subprocess.run(["tar", "-x", "-f", str(archive), "-C", str(code)], check=True)
    return label


def plan(code, names):
    """Expand UNIT arguments, heaviest browser groups first."""
    index = (code / "tests/mobile_browser/index.ts").read_text()
    groups = re.findall(r'\[\s*"([a-z0-9-]+)",', index.split("export const groups", 1)[1])
    times = json.loads((code / "tests/mobile_browser/group-times.json").read_text())["seconds"]
    median = sorted(times.values())[len(times) // 2]
    units = []
    for name in names:
        for item in ["web", "ts", "browser", "tla", "wire"] if name == "all" else [name]:
            if item == "browser":
                if not groups:
                    raise SystemExit("found no browser groups in tests/mobile_browser/index.ts")
                units += [("browser", group) for group in groups]
            elif item in STAGES:
                units.append(("stage", item))
            elif item in groups:
                units.append(("browser", item))
            else:
                raise SystemExit(f"unknown unit: {item}")
    weight = lambda unit: float("inf") if unit[0] == "stage" else times.get(unit[1], median)
    return sorted(dict.fromkeys(units), key=weight, reverse=True)


def image(code, ship):
    """Tools and dependencies; layers rebuild only when their inputs change."""
    playwright = json.loads((code / "package.json").read_text())["devDependencies"]["playwright"]
    rtk = f"https://github.com/rtk-ai/rtk/releases/download/v{RTK_VERSION}/rtk-x86_64-unknown-linux-musl.tar.gz"
    tools = [".bun-version", "scripts/bun.sh", "scripts/bun.sha256"]
    packages = ["package.json", "bun.lock", "bunfig.toml", "scripts/ripgrep.sh", "scripts/ripgrep.sha256"]
    patches = code / "scripts/patches"
    for path in [*(code / name for name in tools + packages), patches, *patches.rglob("*")]:
        if path.is_symlink() or not path.resolve().is_relative_to(code.resolve()):
            raise SystemExit(f"image inputs must not be or pass through symlinks: {path.relative_to(code)}")
    built = (
        modal.Image.debian_slim(python_version=f"{sys.version_info.major}.{sys.version_info.minor}")
        .apt_install("git", "curl", "ca-certificates", "unzip", "procps", "xvfb", "dbus", "dunst")
        .env({"TMPDIR": "/tmp"})
    )
    for name in tools:
        built = built.add_local_file(code / name, f"{CHECKOUT}/{name}", copy=True)
    built = built.run_commands(
        f'ln -s "$(bash {CHECKOUT}/scripts/bun.sh)" /usr/local/bin/bun && ln -s bun /usr/local/bin/bunx',
        f"cd /tmp && bun x --bun playwright@{playwright} install --with-deps chromium",
        f"curl -fsSL {rtk} -o /tmp/rtk.tgz && echo '{RTK_SHA256}  /tmp/rtk.tgz' | sha256sum -c -"
        " && tar xzf /tmp/rtk.tgz -C /usr/local/bin rtk && rm /tmp/rtk.tgz",
    )
    for name in packages:
        built = built.add_local_file(code / name, f"{CHECKOUT}/{name}", copy=True)
    return (
        built.add_local_dir(patches, f"{CHECKOUT}/scripts/patches", copy=True)
        .run_commands(f"cd {CHECKOUT} && bun install --frozen-lockfile && bash scripts/ripgrep.sh")
        .add_local_dir(ship, "/ship")
    )


def execute(command, timeout):
    """Run command in its own process group; stop the whole group on timeout."""
    child = subprocess.Popen(
        command, cwd=CHECKOUT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True
    )
    try:
        output, _ = child.communicate(timeout=timeout)
        status = child.returncode
    except subprocess.TimeoutExpired:
        os.killpg(child.pid, signal.SIGKILL)
        output, _ = child.communicate()
        status = "timeout"
        output += f"\nTimed out after {timeout}s\n".encode()
    return status, output.decode(errors="replace")


def run_unit(unit):
    """Run one unit, preparing the checkout on the container's first unit."""
    kind, name = unit
    result = {"kind": kind, "name": name, "groups": {}, "setup": 0.0, "seconds": 0.0, "server_logs": {}}
    ready = Path("/tmp/recurse-tests-groups.json")
    if not ready.exists():
        started = time.time()
        prepared = subprocess.run(
            SETUP, shell=True, cwd=CHECKOUT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True
        )
        result["setup"] = time.time() - started
        if prepared.returncode:
            result.update(status="setup failed", output=prepared.stdout)
        else:
            ready.write_text(prepared.stdout.splitlines()[-1])
    if ready.exists():
        result["groups"] = json.loads(ready.read_text())
        command = (
            ["bun", "tests/mobile_browser/index.ts", "--workers", "1", name]
            if kind == "browser"
            else ["bash", "-c", STAGES[name]]
        )
        started = time.time()
        result["status"], result["output"] = execute(command, 900 if kind == "browser" else 2700)
        result["seconds"] = time.time() - started
        for path in map(Path, re.findall(r"^Browser server log: (\S+)$", result["output"], re.M)):
            try:
                lines = path.read_text(errors="replace").splitlines()
                result["server_logs"][path.name] = "\n".join(lines[-400:])
            except OSError:
                pass
    with open("/proc/uptime") as uptime:
        booted = time.time() - float(uptime.read().split()[0])
    with open("/proc/stat") as stat:
        ticks = [int(field) for field in stat.readline().split()[1:]]
    result.update(
        cpu=(sum(ticks) - ticks[3] - ticks[4]) / os.sysconf("SC_CLK_TCK"),
        container=os.environ.get("MODAL_TASK_ID", ""),
        booted=booted,
        finished=time.time(),
    )
    return result


def excerpt(output, test):
    lines = output.splitlines()
    if f"FAIL: {test}" not in lines:
        return []
    start = lines.index(f"FAIL: {test}")
    block = [lines[start]]
    for line in lines[start + 1 : start + 60]:
        if BOUNDARY.match(line):
            break
        block.append(line)
    return block


def browser_outcome(result, listing):
    """Count tests as tests/mobile_browser/parallel.ts counts a worker's output."""
    statuses = [match.groups() for match in map(STATUS.match, result["output"].splitlines()) if match]
    passed, failures = 0, []
    tests = listing.get(result["name"], [])
    for test in tests:
        name = f"{result['name']}/{test}"
        found = next((i for i, (_, label) in enumerate(statuses) if label == name), None)
        if found is None:
            failures.append(f"missing test: {name}")
        elif statuses.pop(found)[0] == "FAIL":
            failures.append(name)
        else:
            passed += 1
    failures += [f"unexpected test: {name}" for _, name in statuses]
    if not tests:
        failures.append(f"no tests found for group {result['name']}")
    if result["status"] != 0:
        failures.append(f"group {result['name']} exited {result['status']}")
    return passed, len(tests), failures


def report(result, logs, count, total, elapsed):
    prefix = f"[{count}/{total} +{elapsed:.0f}s]"
    if isinstance(result, BaseException):
        print(f"{prefix} Modal error: {result!r}", flush=True)
        return None
    (logs / f"{result['name']}.log").write_text(result["output"])
    for name, text in result["server_logs"].items():
        (logs / f"{result['name']}.server.{name}").write_text(text)
    setup = f" (+{result['setup']:.1f}s container setup)" if result["setup"] else ""
    if result["kind"] == "browser":
        passed, tests, failures = browser_outcome(result, result["groups"])
        print(f"{prefix} {result['name']}: {passed}/{tests} passed in {result['seconds']:.1f}s{setup}")
        for failure in failures:
            print(f"FAIL: {failure}")
    else:
        result["ok"] = result["status"] == 0
        outcome = "passed" if result["ok"] else f"FAILED ({result['status']})"
        print(f"{prefix} stage {result['name']}: {outcome} in {result['seconds']:.1f}s{setup}")
    sys.stdout.flush()
    return result


def usage(results):
    """Estimate the bill: CPU at max(request, use), memory at its request."""
    containers = {}
    for result in results:
        entry = containers.setdefault(result["container"], dict(start=result["booted"], end=0.0, cpu=0.0))
        entry.update(
            start=min(entry["start"], result["booted"]),
            end=max(entry["end"], result["finished"]),
            cpu=max(entry["cpu"], result["cpu"]),
        )
    seconds = sum(entry["end"] - entry["start"] + SCALEDOWN for entry in containers.values())
    cpu = sum(
        max(CPU[0] * (entry["end"] - entry["start"] + SCALEDOWN), entry["cpu"])
        for entry in containers.values()
    )
    cost = cpu * CPU_PRICE + MEMORY[0] / 1024 * seconds * MEMORY_PRICE
    return len(containers), seconds, cpu, cost


def summarize(results, units, logs, every_group):
    """Print the summaries; a unit without a result, or an unplanned group, fails the run."""
    finished = {(result["kind"], result["name"]): result for result in results if result}
    listing = next((result["groups"] for result in finished.values() if result["groups"]), {})
    groups = [name for kind, name in units if kind == "browser"]
    ok = True
    if groups:
        passed, total, failures = 0, 0, []
        for name in groups + [name for name in listing if every_group and name not in groups]:
            result = finished.get(("browser", name))
            if result is None:
                total += len(listing.get(name, []))
                failures.append(f"no result for group {name}" if name in groups else f"group not run: {name}")
                continue
            group_passed, group_total, group_failures = browser_outcome(result, listing)
            passed += group_passed
            total += group_total
            failures += group_failures
            for failure in group_failures:
                if lines := excerpt(result["output"], failure):
                    print(f"\n--- {failure} ({logs / name}.log)")
                    print("\n".join(lines))
        print(f"Browser summary: {passed}/{total} passed; {len(failures)} failures")
        if failures:
            print("BROWSER FAILURES\n" + "\n".join(failures))
            ok = False
    for kind, name in units:
        result = finished.get((kind, name))
        if kind != "stage":
            continue
        if result is None:
            print(f"Stage {name}: no result")
            ok = False
            continue
        print(f"Stage {name}: {'passed' if result['ok'] else 'FAILED'} ({logs / name}.log)")
        if not result["ok"]:
            ok = False
            lines = [line for line in result["output"].splitlines() if not line.startswith("WARNING: ")]
            print("\n".join(lines[-60:]))
    return ok


def main():
    parser = argparse.ArgumentParser(usage=USAGE)
    parser.add_argument("units", nargs="+", metavar="UNIT")
    parser.add_argument("--sha", help="test this commit instead of the working tree")
    parser.add_argument("--containers", type=int, default=24, help="most containers at once (default 24)")
    parser.add_argument("--environment", default=os.environ.get("MODAL_ENVIRONMENT"))
    parser.add_argument("--logs", help="directory for full logs (default: a new temporary directory)")
    args = parser.parse_args()
    if args.containers < 1:
        raise SystemExit("--containers must be positive")
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    repo = Path(git(Path.cwd(), "rev-parse", "--show-toplevel").strip())
    name = f"{os.environ.get('RECURSE_MODAL_TESTS_APP', 'recurse-tests')}-{uuid.uuid4().hex[:8]}"
    logs = Path(args.logs or tempfile.mkdtemp(prefix=f"{name}-"))
    logs.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=f"{name}-code-") as temporary:
        ship, code = Path(temporary, "ship"), Path(temporary, "code")
        ship.mkdir()
        code.mkdir()
        label = snapshot(repo, args.sha, ship, code)
        units = plan(code, args.units)
        app = modal.App(name)
        run = app.function(
            image=image(code, ship),
            serialized=True,
            name="run_unit",
            cpu=CPU,
            memory=MEMORY,
            timeout=3000,
            scaledown_window=SCALEDOWN,
            max_containers=args.containers,
            restrict_modal_access=True,
        )(run_unit)
        print(f"Testing {label}: {len(units)} units on up to {args.containers} containers in app {name}")
        print(f"Logs: {logs}", flush=True)
        started = time.time()
        results = []
        with modal.enable_output(), app.run(environment_name=args.environment):
            for result in run.map(units, order_outputs=False, return_exceptions=True):
                results.append(report(result, logs, len(results) + 1, len(units), time.time() - started))
    passed = summarize(results, units, logs, bool({"browser", "all"} & set(args.units)))
    containers, seconds, cpu, cost = usage([result for result in results if result])
    print(
        f"Modal: {containers} containers, {seconds:.0f} container-s, {cpu:.0f} CPU-s billed;"
        f" about ${cost:.3f} at list price. Wall time {time.time() - started:.0f}s."
        f" Exact cost later: modal billing report --for today --json (app {name})."
    )
    sys.exit(0 if passed else 1)


if __name__ == "__main__":
    main()
