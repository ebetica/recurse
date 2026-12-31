"""Offline tests for Modal deployment with real git, processes and HTTP.

Run: python3 playground/modal/test_deploy.py. tests/modal.py stands in for the
Modal SDK and a shell script for the modal CLI; nothing reaches Modal."""
import ast
import asyncio
from concurrent.futures import ThreadPoolExecutor
import contextlib
from datetime import datetime, timezone
import hashlib
import http.server
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest import mock
import urllib.error
import urllib.request

HERE = Path(__file__).resolve().parent
ORIGIN_URL = "https://example.invalid/recurse.git"
FAKE_CLI = """#!/bin/sh
case "$1" in
  app) echo '[{"description": "demo", "state": "deployed"}]' ;;
  container) echo "$FAKE_CONTAINERS" ;;
  secret) echo '[{"name": "demo-auth"}, {"name": "demo-github"}]' ;;
  volume) echo '[{"name": "demo-data"}]' ;;
  deploy) echo "$* pin=$RECURSE_MODAL_PIN name=$CHAT_APP_NAME" >> "$FAKE_MODAL_ROOT/deploys"
          if [ "$2" = "--strategy" ]; then
            printf '%s\\n%s\\n' "$RECURSE_MODAL_APT_PACKAGES" "$RECURSE_MODAL_PIP_PACKAGES" >> "$FAKE_MODAL_ROOT/packages"
          fi
          echo "image built" ;;
esac
"""
RESIST = ("import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); "
          "print('ready', flush=True); time.sleep(60)")
DESCENDANT = f"""import signal, subprocess, sys, time
child = subprocess.Popen([sys.executable, "-c", {RESIST!r}], stdout=subprocess.PIPE, text=True)
child.stdout.readline()
signal.signal(signal.SIGTERM, lambda *args: sys.exit(0))
print("ready", flush=True)
while True:
    time.sleep(1)
"""

# Starts a Web writer, prints its Bun pid, then: "writer" moves the writer elsewhere, "hang"
# blocks every Dict read, "stopping" blocks reads after the exit hook began. Exits 0 unless fenced.
FENCE_SCRIPT = """
import importlib.util, os, signal, sys, threading, time
from pathlib import Path
from types import SimpleNamespace
mode, bun, here = sys.argv[1], sys.argv[2], Path(sys.argv[3])
sys.path.insert(0, str(here / "tests"))
spec = importlib.util.spec_from_file_location("wrapper", here / "modal_app.py")
wrapper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wrapper)
wrapper.BUN, wrapper.SNAPSHOT, wrapper.DATA_DIR = bun, str(Path(bun).parent), str(Path(bun).parent)
wrapper.volume = SimpleNamespace(reload=lambda: None, commit=SimpleNamespace(aio=None))
wrapper._LEASE_RENEW_SECONDS = wrapper._WATCHDOG_SECONDS = 0.02
wrapper._FENCE_SECONDS = 0.2
web = wrapper.Web()
web.web()
while not Path(bun + ".env").exists():
    time.sleep(0.02)
print(f"bun-pid={web.child.pid}", flush=True)
if mode == "writer":
    wrapper.sleep_dict.put("writer", "elsewhere")
else:
    web.stopping = mode == "stopping"
    wrapper.sleep_dict.get = lambda *args, **kwargs: threading.Event().wait()
time.sleep(3)
print("not fenced", flush=True)
os.killpg(web.child.pid, signal.SIGKILL)
web.child.wait()
"""


class SignIn(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(self.server.code)
        self.send_header("Content-Length", "7")
        self.end_headers()
        self.wfile.write(b"Sign in")

    def log_message(self, *args):
        pass


class DeployTest(unittest.TestCase):
    def test_deploy_status_lock_takeover_and_failed_verification(self):
        root = Path(tempfile.mkdtemp(prefix="modal-test-"))
        self.addCleanup(shutil.rmtree, root)
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SignIn)
        server.code = 401
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        url = f"http://127.0.0.1:{server.server_port}/"
        env = {**os.environ, "GIT_CONFIG_COUNT": "1", "GIT_CONFIG_VALUE_0": ORIGIN_URL,
               "GIT_CONFIG_KEY_0": f"url.{(root / 'origin.git').as_uri()}.insteadOf"}

        def git(*args):
            return subprocess.run(["git", *args], cwd=root / "repo", env=env, check=True,
                                  capture_output=True, text=True).stdout.strip()
        (root / "repo/playground/modal").mkdir(parents=True)
        subprocess.run(["git", "init", "-q", "--bare", str(root / "origin.git")], check=True)
        shutil.copy(HERE / "deploy.py", root / "repo/playground/modal/deploy.py")
        (root / "repo/playground/modal/modal_app.py").write_text("app = None\n")
        git("init", "-q", "-b", "main")
        git("add", ".")
        git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "Wrapper")
        git("remote", "add", "origin", ORIGIN_URL)
        git("push", "-q", "origin", "main")
        sha = git("rev-parse", "HEAD")
        state = root / "demo-data/data/deploy-state"
        state.mkdir(parents=True)
        (state / "settings.json").write_text(json.dumps(
            {"version": 1, "repoUrl": None, "displayName": "Demo", "webExtraSecrets": []}))
        (root / "bin").mkdir()
        (root / "bin/modal").write_text(FAKE_CLI)
        (root / "bin/modal").chmod(0o755)
        env.update(PATH=f"{root / 'bin'}:{env['PATH']}", PYTHONPATH=str(HERE / "tests"), PYTHONDONTWRITEBYTECODE="1",
                   FAKE_MODAL_ROOT=str(root), FAKE_MODAL_WEB_URL=url)
        tool = [sys.executable, str(root / "repo/playground/modal/deploy.py")]

        def deploy(served=sha):
            return subprocess.run([*tool, "deploy", "demo"], capture_output=True,
                                  text=True, env={**env, "FAKE_MODAL_SERVED_PIN": served})
        status_file = state / "status.json"
        first = deploy()
        self.assertEqual(first.returncode, 0, first.stderr)
        status = json.loads(status_file.read_text())
        self.assertEqual((status["result"], status["sha"], status["url"], status["lastSucceededSha"]),
                         ("succeeded", sha, url, sha))
        deploy_log = (root / "demo-data" / status["log"]).read_text()
        self.assertIn("image built", deploy_log)
        self.assertIn(f"GET {url} /api/relay/requests -> 401", deploy_log)
        shown = subprocess.run([*tool, "status", "demo"], capture_output=True, text=True, env=env).stdout
        for text in ('App demo: [{"description": "demo"', "Last deploy: succeeded", "image built"):
            self.assertIn(text, shown)
        self.assertEqual((root / "packages").read_text().splitlines(), ["[]", "[]"])
        record = {"version": 1, "repoUrl": ORIGIN_URL, "displayName": "Demo", "webExtraSecrets": [],
                  "aptPackages": ["ffmpeg", "librsvg2-bin", "libstdc++-12-dev", "python3.11"], "pipPackages": ["Pillow"]}
        settings_file = root / "settings.json"
        settings_file.write_text(json.dumps(record))
        save = [*tool, "settings-save", "demo", "--file", str(settings_file), "--replace"]
        saved = subprocess.run(save, capture_output=True, text=True, env=env)
        self.assertEqual(saved.returncode, 0, saved.stderr)
        self.assertEqual(json.loads((state / "settings.json").read_text()), record)
        for key, bad in (("aptPackages", ["ffmpeg;touch-pwned"]), ("aptPackages", ["-o"]),
                         ("aptPackages", ["git-"]), ("aptPackages", ["git+"]), ("aptPackages", ["git."]),
                         ("aptPackages", ["git..core"]),
                         ("pipPackages", ["pillow>=1"]), ("pipPackages", ["pkg$(id)"]),
                         ("pipPackages", ["a"] * 33), ("aptPackages", ["a" * 129]),
                         ("aptPackages", "ffmpeg")):
            settings_file.write_text(json.dumps({**record, key: bad}))
            rejected = subprocess.run(save, capture_output=True, text=True, env=env)
            self.assertNotEqual(rejected.returncode, 0, (key, bad))
            self.assertEqual(json.loads((state / "settings.json").read_text()), record)
        self.assertEqual(deploy().returncode, 0)
        package_lines = (root / "packages").read_text().splitlines()
        self.assertEqual([json.loads(line) for line in package_lines[-2:]],
                         [record["aptPackages"], record["pipPackages"]])
        image_script = ("import importlib.util,json; "
                        f"s=importlib.util.spec_from_file_location('wrapper', {str(HERE / 'modal_app.py')!r}); "
                        "m=importlib.util.module_from_spec(s); s.loader.exec_module(m); "
                        "print(json.dumps(m.image.layers))")
        image_env = {**env, "RECURSE_MODAL_APP": "demo", "RECURSE_MODAL_VOLUME": "demo-data",
                     "RECURSE_MODAL_PIN": sha, "RECURSE_MODAL_WEB_EXTRA_SECRETS": "[]",
                     "RECURSE_MODAL_APT_PACKAGES": json.dumps(record["aptPackages"]),
                     "RECURSE_MODAL_PIP_PACKAGES": json.dumps(record["pipPackages"])}
        built = subprocess.run([sys.executable, "-c", image_script], capture_output=True, text=True, env=image_env)
        self.assertEqual(built.returncode, 0, built.stderr)
        layers = json.loads(built.stdout)
        self.assertEqual(layers[-4:-2], [["apt_install", record["aptPackages"]],
                                        ["pip_install", record["pipPackages"]]])
        self.assertEqual([layer[0] for layer in layers[-5:]],
                         ["env", "apt_install", "pip_install", "run_commands", "env"])
        empty = subprocess.run([sys.executable, "-c", image_script], capture_output=True, text=True,
                               env={**image_env, "RECURSE_MODAL_APT_PACKAGES": "[]", "RECURSE_MODAL_PIP_PACKAGES": "[]"})
        self.assertEqual(empty.returncode, 0, empty.stderr)
        empty_layers = json.loads(empty.stdout)
        self.assertEqual(layers[:-4] + layers[-2:], empty_layers)
        invalid = subprocess.run([sys.executable, "-c", image_script], capture_output=True, text=True,
                                 env={**image_env, "RECURSE_MODAL_PIP_PACKAGES": '["pillow;id"]'})
        self.assertNotEqual(invalid.returncode, 0)
        for bad in ("git;id", "git-", "git+", "git.", "git..core"):
            invalid_apt = subprocess.run([sys.executable, "-c", image_script], capture_output=True, text=True,
                                         env={**image_env, "RECURSE_MODAL_APT_PACKAGES": json.dumps([bad])})
            self.assertNotEqual(invalid_apt.returncode, 0, bad)
        now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        status_file.write_text(json.dumps({**status, "result": "running", "heartbeatAt": now}))
        refused = deploy()
        self.assertEqual(refused.returncode, 1)
        self.assertIn("already running", refused.stderr)
        status_file.write_text(json.dumps({**status, "result": "running", "heartbeatAt": "2026-01-01T00:00:00Z"}))
        self.assertEqual(deploy("0" * 40).returncode, 1)
        failed = json.loads(status_file.read_text())
        self.assertEqual((failed["result"], failed["lastSucceededSha"]), ("failed", sha))
        self.assertIn(f"deployed commit {'0' * 40} is not {sha}", failed["error"])
        wrappers = [line for line in (root / "deploys").read_text().splitlines()
                    if line.startswith("deploy --strategy recreate")]
        self.assertEqual(len(wrappers), 3)
        server.code = 504
        self.assertEqual(deploy().returncode, 1)
        failed = json.loads(status_file.read_text())
        self.assertEqual(failed["result"], "failed")
        self.assertIn("modal container list", failed["error"])
        self.assertIn("deploy.py unblock demo", failed["error"])
        self.assertTrue(wrappers[0].endswith(f"modal_app.py pin={sha} name=Demo"), wrappers[0])

    def test_only_unfinished_durable_work_keeps_an_open_session_warm(self):
        tree = ast.parse((HERE / "modal_app.py").read_text())
        names = {"_durable_work", "_running_shell", "_WARM_TURN_MAX_AGE_SECONDS",
                 "_SCAN_CAP", "_MAX_SHELL_RECORDS", "_MAX_RECORD_BYTES"}
        nodes = [node for node in tree.body if getattr(node, "name", "") in names or
                 isinstance(node, ast.Assign) and any(getattr(target, "id", "") in names for target in node.targets)]
        from itertools import islice
        namespace = dict(Path=Path, time=time, json=json, islice=islice)
        exec(compile(ast.Module(body=nodes, type_ignores=[]), "modal_app.py", "exec"), namespace)
        root = Path(tempfile.mkdtemp(prefix="modal-durable-"))
        self.addCleanup(shutil.rmtree, root)
        script = """
import { fauxHost, held, until } from './tests/backend/fixtures/durable_host/host.ts';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
const { host, faux } = fauxHost(process.argv[1]);
const activity = join(dirname(host.storagePath('c1')), 'activity');
const input = Bun.stdin.stream().getReader();
await host.open('c1');
console.log('idle');
await input.read();
const answer = held(fauxAssistantMessage('finished'));
faux.setResponses([answer.step]);
await host.send('c1', 'hello', 'op:operator::keepalive');
await answer.started;
await until(() => existsSync(activity));
console.log('active');
await input.read();
answer.release();
await until(() => host.runningCount() === 0 && !existsSync(activity));
console.log('settled');
await input.read();
await host.close();
process.exit(0);
"""
        child = subprocess.Popen(["bun", "-e", script, str(root)], cwd=HERE.parents[1],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, start_new_session=True)
        try:
            for phase in ("idle", "active", "settled"):
                self.assertEqual(child.stdout.readline().strip(), phase)
                self.assertTrue((root / "conversations/c1/durable/session.sqlite-wal").exists())
                reason = namespace["_durable_work"](root / "conversations", time.time())
                if phase == "active":
                    self.assertIn("durable work active:", reason)
                else:
                    self.assertIsNone(reason)
                child.stdin.write("\n")
                child.stdin.flush()
            self.assertEqual(child.wait(timeout=30), 0)
        finally:
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
            child.stdin.close()
            child.stdout.close()

    # Regression: #4397 a clean stop in the middle of a turn removed the marker, so nothing started the server again
    def test_a_clean_stop_wakes_the_server_only_for_unfinished_work(self):
        root = Path(tempfile.mkdtemp(prefix="modal-stop-"))
        self.addCleanup(shutil.rmtree, root)
        web = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SignIn)
        web.code = 401
        threading.Thread(target=web.serve_forever, daemon=True).start()
        self.addCleanup(web.server_close)
        self.addCleanup(web.shutdown)
        data = root / "data"
        environment = mock.patch.dict(os.environ, {
            "RECURSE_MODAL_APP": "demo", "RECURSE_MODAL_VOLUME": "demo-data", "RECURSE_MODAL_PIN": "a" * 40,
            "FAKE_MODAL_ROOT": str(root), "FAKE_MODAL_WEB_URL": f"http://127.0.0.1:{web.server_port}/",
            "PI_BG_SHELL_STATE_DIR": str(root / "pi-bg")})
        environment.start()
        self.addCleanup(environment.stop)
        with mock.patch.dict(sys.modules), mock.patch.object(sys, "path", [str(HERE / "tests"), *sys.path]):
            sys.modules.pop("modal", None)
            spec = importlib.util.spec_from_file_location("stop_wrapper", HERE / "modal_app.py")
            wrapper = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(wrapper)
        wrapper.DATA_DIR = str(data)
        wrapper.volume = SimpleNamespace(reload=lambda: None)
        script = """
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import * as server from './tests/dev/private_server.ts';
import { startProvider } from './tests/dev/scripted_provider.ts';
const root = process.argv[1], data = join(root, 'data');
mkdirSync(join(root, 'repo'), { recursive: true });
let release;
const gate = new Promise((done) => (release = done));
let turns = 0;
const provider = startProvider({ name: 'hotpath', async next(_step, tools) { if (tools) turns++; await gate; } });
await server.scriptedModel(data, 'hotpath', provider.port, 'RECURSE_HOTPATH_KEY');
const env = server.privateEnv(root, data, { RECURSE_HOTPATH_KEY: 'loopback-only' });
const input = Bun.stdin.stream().getReader();
let owned;
const start = () => server.startPrivateServer({ env, logFile: join(root, 'server.log'), port: 0,
  owned: (pid, exited) => (owned = { pid, exited }), signal: AbortSignal.timeout(120_000) });
const stop = async (phase) => {
  await server.stopPrivateServer(owned.pid, owned.exited);
  console.log(phase, await owned.exited);
  await input.read();
};
const api = async (path, body) => (await fetch(running.base + path, {
  headers: { cookie: running.cookie, 'content-type': 'application/json' },
  ...(body && { method: 'POST', body: JSON.stringify(body) }) })).json();
const until = async (check) => {
  for (const end = Date.now() + 60_000; !(await check()); await Bun.sleep(20))
    if (Date.now() > end) throw new Error('timed out');
};
let running;
try {
  running = await start();
  const { id } = await api('/api/conversations', {});
  const marker = join(data, 'conversations', id, 'durable', 'activity');
  await api(`/api/conversations/${id}/deliver`, { content: 'HOTPATH-GATE' });
  await until(() => turns === 1);
  await stop('mid-turn');
  running = await start();
  await until(() => turns === 2);
  release();
  await until(async () => (await api(`/api/conversations/${id}`)).status === 'idle' && !existsSync(marker));
  await stop('idle');
} finally {
  await server.stopPrivateServer(owned.pid, owned.exited);
  await server.killDataDirGroups(data);
}
process.exit(0);
"""
        child = subprocess.Popen(["bun", "-e", script, str(root)], cwd=HERE.parents[1],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, start_new_session=True)
        try:
            self.assertEqual(child.stdout.readline().strip(), "mid-turn 0")
            self.assertIn("durable work active:", wrapper.warm_reason_for(data) or "nothing wakes the server")
            marker, = data.glob("conversations/*/durable/activity")
            stopped_at = time.time() - 3600
            os.utime(marker, (stopped_at - 1, stopped_at - 1))
            wrapper.sleep_dict.put("writer", "stopped")
            wrapper.sleep_dict.put("last_stop", {"token": "stopped", "stopped_at": stopped_at})
            with contextlib.redirect_stdout(io.StringIO()) as log:
                self.assertIn("durable work active:", wrapper.keepalive() or "nothing wakes the server")
                wrapper.sleep_dict.put("writer", "replacement")
                self.assertIsNone(wrapper.keepalive())
            self.assertEqual(log.getvalue().count("[keepalive] poked"), 1)
            child.stdin.write("\n")
            child.stdin.flush()
            self.assertEqual(child.stdout.readline().strip(), "idle 0")
            self.assertIsNone(wrapper.warm_reason_for(data))
            child.stdin.write("\n")
            child.stdin.flush()
            self.assertEqual(child.wait(timeout=60), 0)
        finally:
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
            child.stdin.close()
            child.stdout.close()

    # Regression: #4305 a provably stopped server whose final commit was skipped left no stop receipt
    # Regression: #4398 a crashed server's final commit was skipped, so its replacement waited two minutes
    def test_forced_web_cleanup_skips_the_final_commit_but_confirms_the_stop(self):
        tree = ast.parse((HERE / "modal_app.py").read_text())
        nodes = [node for node in tree.body if getattr(node, "name", "") in ("_commit", "_stop_web", "Web")]
        web = nodes[-1]
        web.decorator_list = []
        web.body = [node for node in web.body if getattr(node, "name", "") == "stop"]
        web.body[0].decorator_list = []
        commits, published = [], {}

        async def commit():
            commits.append(True)

        async def update(updates):
            published.update(updates)
        namespace = dict(asyncio=asyncio, json=json, os=os, signal=signal, time=time, DATA_DIR="",
                         sleep_state_for=lambda data_dir: None,
                         sleep_dict=SimpleNamespace(update=SimpleNamespace(aio=update)),
                         volume=SimpleNamespace(commit=SimpleNamespace(aio=commit)))
        exec(compile(ast.Module(body=nodes, type_ignores=[]), "modal_app.py", "exec"), namespace)
        for code, exit_code, killed, commit_count, outcome in (
                (RESIST, -signal.SIGKILL, False, 2, "ok"), (DESCENDANT, 0, True, 1, "skipped")):
            child = subprocess.Popen([sys.executable, "-c", code], start_new_session=True,
                                     stdout=subprocess.PIPE, text=True)
            self.assertEqual(child.stdout.readline().strip(), "ready")
            if code == RESIST:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
            instance = namespace["Web"]()
            instance.child, instance.sleep_token = child, f"token-{exit_code}"
            commits.clear()
            asyncio.run(instance.stop())
            child.stdout.close()
            self.assertEqual(commits, [True] * commit_count)
            self.assertEqual(published[f"stopped:token-{exit_code}"], f"token-{exit_code}")
            last = published["last_stop"]
            self.assertEqual((last["exit_code"], last["killed"], last["commit"]), (exit_code, killed, outcome))
            with self.assertRaises(ProcessLookupError):
                os.killpg(child.pid, 0)

    # Regression: #4305 a final commit timeout after a clean exit blocked every replacement until a manual unblock
    # Regression: #4321 a preempted writer ran no exit hook and blocked every replacement for ten hours
    def test_sleep_check_answers_each_home_from_the_exit_hook_state(self):
        root = Path(tempfile.mkdtemp(prefix="modal-sleep-"))
        self.addCleanup(shutil.rmtree, root)
        check_url = "https://demo--demo-sleep-check.example.invalid"
        (root / "modal").write_text(FAKE_CLI)
        (root / "modal").chmod(0o755)
        env = {"RECURSE_MODAL_APP": "demo", "RECURSE_MODAL_VOLUME": "demo-data", "RECURSE_MODAL_PIN": "a" * 40,
               "FAKE_MODAL_ROOT": str(root), "FAKE_MODAL_WEB_URL": check_url, "PATH": f"{root}:{os.environ['PATH']}"}
        environment = mock.patch.dict(os.environ, env)
        environment.start()
        self.addCleanup(environment.stop)
        with mock.patch.dict(sys.modules), mock.patch.object(sys, "path", [str(HERE / "tests"), *sys.path]):
            sys.modules.pop("modal", None)
            spec = importlib.util.spec_from_file_location("wrapper", HERE / "modal_app.py")
            wrapper = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(wrapper)
            import deploy
        laptop, home = "1" * 16, "2" * 16
        secret = {laptop: "a" * 64, home: "b" * 64}
        data = root / "data"
        data.mkdir()
        (data / "backend-keys.json").write_text(json.dumps([
            {"id": key, "name": name, "created": 1, "last_used": None,
             "sha256": hashlib.sha256(secret[key].encode()).hexdigest()}
            for key, name in ((laptop, "Laptop"), (home, "Home"))]))
        (data / "relay-queue.json").write_text(json.dumps({
            "labels": {"Laptop": {"name": "Laptop", "key": laptop}, "Home": {"name": "Home", "key": home},
                       "Phone": {"name": "Phone", "key": None}},
            "requests": [{"id": "m1", "agent": "a1", "label": "Laptop", "sender": "s1", "title": None,
                          "content": "private words", "interrupt": False}]}))

        commits = []
        commit_seconds = []

        async def commit():
            token = wrapper.sleep_dict.get("writer")
            commits.append(token)
            loop = asyncio.get_running_loop()
            done = loop.create_future()
            loop.call_soon(lambda: done.done() or done.set_result(None))
            clock = loop.time
            seconds = commit_seconds.pop(0) if commit_seconds else 9
            loop.time = lambda: clock() + seconds
            await done
            self.assertIsNone(wrapper.sleep_dict.get(f"stopped:{token}"))

        bun = root / "bun"
        bun.write_text(f"#!{sys.executable}\n"
                       "import json, os, signal, sys, time\n"
                       "signal.signal(signal.SIGTERM, lambda *a: sys.exit(0))\n"
                       "if os.environ.get('FAKE_BUN_ESCAPE') and os.fork() == 0:\n"
                       "    if os.fork() == 0: os._exit(0)\n"
                       "    os.setpgid(0, 0)\n"
                       "    open(sys.argv[0] + '.escaped', 'w').write(str(os.getpid()))\n"
                       "    while True: time.sleep(1)\n"
                       "while os.environ.get('FAKE_BUN_ESCAPE') and not os.path.exists(sys.argv[0] + '.escaped'):\n"
                       "    time.sleep(0.01)\n"
                       "open(sys.argv[0] + '.tmp', 'w').write(json.dumps(dict(os.environ)))\n"
                       "os.replace(sys.argv[0] + '.tmp', sys.argv[0] + '.env')\n"
                       "while True: time.sleep(1)\n")
        bun.chmod(0o755)
        wrapper.BUN, wrapper.SNAPSHOT, wrapper.DATA_DIR = str(bun), str(root), str(data)
        wrapper._LEASE_RENEW_SECONDS = 0.05
        reloads = []
        wrapper.volume = SimpleNamespace(reload=lambda: reloads.append(True), commit=SimpleNamespace(aio=commit))
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            wrapper.PORT = probe.getsockname()[1]

        def launch():
            web = wrapper.Web()
            web.web()

            def cleanup():
                if not web.stopping and (not hasattr(web, "child") or web.child.poll() is None):
                    asyncio.run(web.stop())
            self.addCleanup(cleanup)
            return web

        def running(web):
            deadline = time.monotonic() + 30
            while not Path(f"{bun}.env").exists() and time.monotonic() < deadline:
                time.sleep(0.05)
            return web

        def start():
            return running(launch())

        def blocked():
            count = len(reloads)
            with contextlib.redirect_stdout(io.StringIO()) as log:
                web = launch()
            with self.assertRaises(urllib.error.HTTPError) as answer:
                urllib.request.urlopen(f"http://127.0.0.1:{wrapper.PORT}/", timeout=10)
            answer.exception.close()
            asyncio.run(web.stop())
            self.assertEqual(answer.exception.code, 503)
            self.assertIn("deploy.py unblock demo", log.getvalue())
            self.assertFalse(hasattr(web, "child"))
            self.assertEqual(len(reloads), count)

        web = start()
        blocked()
        started = json.loads(Path(f"{bun}.env").read_text())
        self.assertEqual((started["RECURSE_SLEEP_CHECK_URL"], started["RECURSE_SLEEP_WHEN_IDLE"]), (check_url, "1"))
        self.assertEqual(wrapper.sleep_dict.get("awake"), web.sleep_token)
        asyncio.run(web.stop())
        self.assertEqual(commits, [web.sleep_token] * 2)
        self.assertEqual(wrapper.sleep_dict.get("last_stop")["commit"], "ok")
        self.assertEqual(wrapper.sleep_dict.get(f"stopped:{web.sleep_token}"), web.sleep_token)
        self.assertEqual(wrapper.sleep_dict.get("asleep")["token"], web.sleep_token)
        self.assertNotIn("private words", json.dumps(wrapper.sleep_dict.data))
        app = wrapper.sleep_check()

        def call(authorization=None, path="/api/relay/requests"):
            sent = []

            async def send(message):
                sent.append(message)
            headers = [(b"authorization", authorization.encode())] if authorization else []
            asyncio.run(app({"type": "http", "method": "GET", "path": path, "headers": headers}, None, send))
            return sent[0]["status"], json.loads(sent[1]["body"])

        def key(key_id, secret_of=None):
            return f"Bearer recurse-link_{key_id}_{secret[secret_of or key_id]}"
        asleep = (200, {"requests": [], "sleep_seconds": 3600})
        wake = (200, {"requests": []})
        self.assertEqual(call(key(home)), asleep)
        self.assertEqual(call(key(laptop)), wake)
        for refused in (key(home, laptop), key("3" * 16, home), None, key(home)[:-1], "Basic " + key(home)[7:]):
            self.assertEqual(call(refused)[0], 401, refused)
        self.assertEqual(call(key(home), "/api/tree")[0], 404)
        Path(f"{bun}.env").unlink()
        barrier = threading.Barrier(2, timeout=10)
        put = wrapper.sleep_dict.put

        def race(key, value, **kwargs):
            if key.startswith("claimed:"):
                barrier.wait()
            return put(key, value, **kwargs)

        with mock.patch.object(wrapper.sleep_dict, "put", race), ThreadPoolExecutor(2) as pool:
            attempts = list(pool.map(lambda _: launch(), range(2)))
        winner, = [running(web) for web in attempts if hasattr(web, "child")]
        waiting, = [web for web in attempts if not hasattr(web, "child")]
        asyncio.run(waiting.stop())
        self.assertFalse(hasattr(waiting, "child"))
        self.assertEqual(len(reloads), 2)
        self.assertEqual(call(key(home))[0], 503)
        self.assertEqual(call(key("3" * 16, home))[0], 503)
        self.assertEqual(call(None)[0], 401)

        (data / "relay-queue.json").write_text("{")
        asyncio.run(winner.stop())
        self.assertEqual(call(key(home))[0], 503)
        Path(f"{bun}.env").unlink()
        timed_out = start()
        Path(f"{bun}.env").unlink()
        commit_seconds[:] = [1, 30]
        with contextlib.redirect_stdout(io.StringIO()) as log:
            replacement = launch()
            asyncio.run(timed_out.stop())
            self.assertEqual(wrapper.sleep_dict.get(f"stopped:{timed_out.sleep_token}"), timed_out.sleep_token)
            self.assertFalse(wrapper._claim_writer("too-early"))
            wrapper.sleep_dict.get("last_stop")["stopped_at"] -= wrapper._LATE_COMMIT_SECONDS
            running(replacement)
        self.assertIn("final Volume commit was timeout", log.getvalue())
        self.assertIsNone(replacement.child.poll())
        with contextlib.redirect_stdout(io.StringIO()) as status:
            deploy.main(["status", "demo"])
        self.assertIn(f"Web writer {replacement.sleep_token}: running", status.getvalue())
        self.assertIn("WARNING: that stop's final Volume commit was timeout", status.getvalue())

        async def failed_commit():
            raise OSError("commit failed")
        wrapper.volume.commit.aio = failed_commit
        asyncio.run(replacement.stop())
        wrapper.volume.commit.aio = commit
        self.assertIn("OSError('commit failed')", wrapper.sleep_dict.get("last_stop")["commit"])
        wrapper.sleep_dict.get("last_stop")["stopped_at"] -= wrapper._LATE_COMMIT_SECONDS
        Path(f"{bun}.env").unlink()
        with mock.patch.dict(os.environ, {"FAKE_BUN_ESCAPE": "1"}):
            survivor = start()
        escaped = int(Path(f"{bun}.escaped").read_text())
        try:
            with self.assertRaisesRegex(RuntimeError, "survived shutdown"):
                asyncio.run(survivor.stop())
            blocked()
        finally:
            os.kill(escaped, signal.SIGKILL)
        Path(f"{bun}.env").unlink()
        with mock.patch.dict(os.environ, {"MODAL_TASK_ID": "ta-waiting"}):
            waiting = launch()
        reloading, resume, published = threading.Event(), threading.Event(), threading.Event()

        def publish(key, value, **kwargs):
            applied = put(key, value, **kwargs)
            if key == f"stopped:{waiting.sleep_token}":
                published.set()
            return applied

        def slow_reload():
            reloading.set()
            resume.wait(30)
            reloads.append(True)
        wrapper.volume.reload = slow_reload
        os.environ["FAKE_CONTAINERS"] = json.dumps([{"app_name": "demo", "container_id": container}
                                                    for container in ("ta-waiting", "ta-live")])
        with self.assertRaisesRegex(SystemExit, "Containers still listed"):
            deploy.main(["unblock", "demo"])
        os.environ["FAKE_CONTAINERS"] = '[{"app_name":"demo","container_id":"ta-waiting"}]'
        with mock.patch.object(wrapper.sleep_dict, "put", publish):
            self.assertEqual(deploy.main(["unblock", "demo"]), 0)
            self.assertTrue(reloading.wait(30))
            with self.assertRaisesRegex(RuntimeError, "claim still in progress"):
                asyncio.run(waiting.stop())
            resume.set()
            self.assertTrue(published.wait(30))
        wrapper.volume.reload = lambda: reloads.append(True)
        self.assertFalse(Path(f"{bun}.env").exists())
        after_slow_claim = start()
        self.assertIsNone(after_slow_claim.child.poll())
        os.killpg(after_slow_claim.child.pid, signal.SIGKILL)
        after_slow_claim.child.wait()
        asyncio.run(after_slow_claim.stop())
        last = wrapper.sleep_dict.get("last_stop")
        self.assertEqual((last["exit_code"], last["commit"]), (-signal.SIGKILL, "ok"))
        Path(f"{bun}.env").unlink()
        after_crash = launch()
        self.assertTrue(hasattr(after_crash, "child"), "replacement waited after a crash")
        asyncio.run(running(after_crash).stop())
        broken = wrapper.Web()
        with mock.patch.object(wrapper, "BUN", str(root / "missing-bun")):
            with self.assertRaises(FileNotFoundError):
                broken.web()
        self.assertFalse(hasattr(broken, "child"))

        lost_replies = []

        def lost_reply(key, value, **kwargs):
            applied = put(key, value, **kwargs)
            if key.startswith("claimed:") and not lost_replies:
                try:
                    lost_replies.append(deploy.main(["unblock", "demo"]))
                except SystemExit as refused:
                    lost_replies.append(str(refused))
                raise ConnectionError("lost reply")
            return applied

        Path(f"{bun}.env").unlink()
        with mock.patch.object(wrapper.sleep_dict, "put", lost_reply):
            resumed = running(launch())
        self.assertEqual(len(lost_replies), 1)
        self.assertIn("replacement claimed", lost_replies[0])
        self.assertIsNone(resumed.child.poll())
        resumed.child.kill()
        resumed.child.wait()
        # Preemption: the container dies with its lease thread and runs no exit hook (2026-12-18 outage).
        resumed.stopping = True
        blocked()
        wrapper.sleep_dict.put(f"alive:{resumed.sleep_token}", time.time() - 3600)
        Path(f"{bun}.env").unlink()
        with contextlib.redirect_stdout(io.StringIO()) as log:
            after_preemption = launch()
        self.assertTrue(hasattr(after_preemption, "child"), "replacement stayed blocked behind a lost writer")
        running(after_preemption)
        self.assertIn("stopped renewing its lease", log.getvalue())
        self.assertEqual(wrapper.sleep_dict.get(f"stopped:{resumed.sleep_token}"), f"lost:{resumed.sleep_token}")
        asyncio.run(after_preemption.stop())
        # A writer lost after its claim but before Bun started holds a lease that expires.
        self.assertTrue(wrapper._claim_writer("lost-before-bun"))
        Path(f"{bun}.env").unlink()
        with mock.patch.object(wrapper, "_LOST_SECONDS", 0.05), contextlib.redirect_stdout(io.StringIO()):
            time.sleep(0.1)
            before_bun = launch()
        self.assertTrue(hasattr(before_bun, "child"), "replacement stayed blocked behind a writer lost before Bun")
        asyncio.run(running(before_bun).stop())
        # A fenced writer exits its whole process, so each case runs in its own interpreter.
        fenced_bun = root / "fenced-bun"
        shutil.copy(bun, fenced_bun)
        script = root / "fence.py"
        script.write_text(FENCE_SCRIPT)
        for mode, code in (("writer", 1), ("hang", 1), ("stopping", 0)):
            run = subprocess.run([sys.executable, str(script), mode, str(fenced_bun), str(HERE)],
                                 capture_output=True, text=True, timeout=60)
            self.assertEqual(run.returncode, code, run.stdout + run.stderr)
            self.assertEqual("stopping this server without a handoff" in run.stdout, code == 1, run.stdout)
            with self.assertRaises(ProcessLookupError):
                os.killpg(int(run.stdout.split("bun-pid=")[1].split()[0]), 0)
            Path(f"{fenced_bun}.env").unlink()
        wrapper.sleep_dict.put("writer", "unblocked-elsewhere")
        blocked()
        os.environ["FAKE_CONTAINERS"] = '[{"app_name":"demo","container_id":"ta-keepalive"}]'
        self.assertEqual(deploy.main(["unblock", "demo", "--force"]), 0)
        Path(f"{bun}.env").unlink()
        asyncio.run(start().stop())

        async def unavailable(*args):
            raise ConnectionError("dict down")
        wrapper.sleep_dict = SimpleNamespace(get=SimpleNamespace(aio=unavailable))
        self.assertEqual((call(key(home))[0], call(None)[0]), (503, 401))
        (data / "relay-queue.json").write_text("{")
        self.assertIsNone(wrapper.sleep_state_for(data))

        events = iter([{"type": "lifespan.startup"}, {"type": "lifespan.shutdown"}])
        sent = []

        async def receive():
            return next(events)

        async def send(message):
            sent.append(message["type"])
        asyncio.run(app({"type": "lifespan"}, receive, send))
        self.assertEqual(sent, ["lifespan.startup.complete", "lifespan.shutdown.complete"])


if __name__ == "__main__":
    unittest.main()
