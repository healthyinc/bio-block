"""Resume a serial Node benchmark matrix from its JSONL results."""
import argparse
from collections import Counter
import json
import os
from pathlib import Path
import subprocess

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("profile", choices=("smoke", "small", "disk", "control"))
parser.add_argument("results", type=Path)
parser.add_argument("--runtime", default="node")
parser.add_argument("--repetitions", type=int)
args = parser.parse_args()
if args.repetitions is not None and args.repetitions < 1:
    parser.error("--repetitions must be positive")

bench = Path(__file__).resolve().parent / "file-benchmark.mjs"
if args.profile == "smoke":
    jobs = [("B2", size, 1024) for size in (10, 100)]
elif args.profile == "small":
    jobs = [("B2", size, chunk) for size in (10, 100, 500) for chunk in (256, 1024, 4096, 8192)]
elif args.profile == "control":
    jobs = [(variant, size, 1024) for variant in ("B1", "B2") for size in (10, 100)]
else:
    jobs = [("B2", size, chunk) for size in (1024, 2048, 5120) for chunk in (256, 1024, 4096, 8192)]

target = args.repetitions or (5 if args.profile == "control" else 1)
completed = Counter()
if args.results.exists():
    for number, line in enumerate(args.results.read_text().splitlines(), 1):
        try:
            record = json.loads(line)
            if record["status"] == "ok":
                job = (record["variant"], record["size"] / 2**20, record["chunk"] / 1024)
                completed[job] += 1
        except (ValueError, KeyError, TypeError) as error:
            parser.error(f"invalid record at line {number}: {error}")

for variant, size, chunk in jobs:
    job = (variant, size, chunk)
    missing = max(0, target - completed[job])
    print(f"{variant} {size} MiB / {chunk} KiB: {missing} remaining", flush=True)
    for _ in range(missing):
        env = {**os.environ, "BIO_VARIANT": variant}
        result = subprocess.run(
            [args.runtime, bench, str(size), str(chunk), args.results],
            env=env, check=False,
        )
        if result.returncode:
            raise SystemExit(result.returncode)
