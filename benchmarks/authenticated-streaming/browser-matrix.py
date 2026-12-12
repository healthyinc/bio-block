"""Run fresh, sequential Chromium browser comparison trials."""
import argparse
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

parser = argparse.ArgumentParser()
parser.add_argument("output", type=Path)
parser.add_argument("--repeats", type=int, default=3)
parser.add_argument("--smoke", action="store_true")
args = parser.parse_args()
output = args.output.resolve()
root = Path(__file__).resolve().parent
(root / "temporary").mkdir(exist_ok=True)
revision = os.environ.get("GITHUB_SHA") or subprocess.check_output(
    ["git", "rev-parse", "HEAD"], cwd=root, text=True
).strip()

class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass

jobs = [("streaming", 10, 1024, 1), ("legacy", 10, 1024, 1)]
if not args.smoke:
    jobs = []
    for size in (10, 50, 100, 250, 500):
        jobs.extend((variant, size, 1024, 1) for variant in ("streaming", "legacy"))
    for trial in range(1, args.repeats + 1):
        for size in (10, 100, 500, 1024, 2048, 5120):
            if trial > 1 or size >= 1024:
                jobs.append(("streaming", size, 1024, trial))
        for chunk in (256, 4096, 8192):
            jobs.append(("streaming", 500, chunk, trial))

def records():
    return [json.loads(line) for line in output.read_text().splitlines()] if output.exists() else []

with ThreadingHTTPServer(("127.0.0.1", 0), partial(QuietHandler, directory=root)) as server:
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        for variant, size, chunk, trial in jobs:
            previous = records()
            if any((r.get("variant"), r["sizeMiB"], r["chunkKiB"], r.get("trial"))
                   == (variant, size, chunk, str(trial)) for r in previous):
                continue
            with tempfile.TemporaryDirectory(prefix="trial-", dir=root / "temporary") as profile:
                env = dict(os.environ, BIO_COMPARE=variant, BIO_SIZE_MIB=str(size), BIO_CHUNK_KIB=str(chunk),
                           BIO_TRIAL=str(trial), BIO_BROWSER="chromium",
                           BIO_DEMO_URL=f"http://127.0.0.1:{server.server_port}/comparison.html",
                           BIO_BROWSER_RESULTS=str(output), TMPDIR=profile, GITHUB_SHA=revision)
                with subprocess.Popen(["node", "browser.mjs"], env=env, cwd=root, start_new_session=True) as process:
                    try:
                        status = process.wait(timeout=180 if variant == "legacy" else 900)
                        reason = f"Process exited with status {status}"
                    except subprocess.TimeoutExpired:
                        try:
                            os.killpg(process.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                        process.wait()
                        reason = "Process exceeded the trial wall-clock timeout"
                current = records()
                if len(current) == len(previous):
                    record = dict(variant=variant, sizeMiB=size, chunkKiB=chunk, trial=str(trial),
                                  commit=revision, status="failed", error=reason)
                    with output.open("a") as stream:
                        print(json.dumps(record), file=stream)
                    current.append(record)
                print(f"{variant} {size} MiB {chunk} KiB trial {trial}: {current[-1]['status']}", flush=True)
                if args.smoke and current[-1]["status"] != "ok":
                    raise SystemExit(current[-1].get("error"))
    finally:
        server.shutdown()
