"""Summarize observed file-backed Node experiments."""
import json
import statistics
import sys
from collections import defaultdict
from pathlib import Path

groups = defaultdict(list)
for line in Path(sys.argv[1]).read_text().splitlines():
    run = json.loads(line)
    if run["status"] == "ok":
        groups[run["size"], run["chunk"]].append(run)
    else:
        print(f'Failure {run["id"]}: {run["error"]}')

print("| MiB | KiB/chunk | n | Encrypt MiB/s | Decrypt MiB/s | Encrypt ms | Decrypt ms | Peak RSS MiB | Frame buffers MiB |")
print("|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
for (size, chunk), runs in sorted(groups.items()):
    enc = statistics.median(r["phases"]["encrypt"]["ms"] for r in runs)
    dec = statistics.median(r["phases"]["decrypt"]["ms"] for r in runs)
    rss = max(s["rss"] for r in runs for p in r["phases"].values() for s in p["samples"])
    buffers = max(p["peakFrameBytes"] for r in runs for p in r["phases"].values())
    mib = size / 2**20
    print(f"| {mib:g} | {chunk / 1024:g} | {len(runs)} | {mib * 1000 / enc:.1f} | {mib * 1000 / dec:.1f} | "
          f"{enc:.1f} | {dec:.1f} | {rss / 2**20:.1f} | {buffers / 2**20:.2f} |")

print()
print("| First 10 MiB / 1 MiB run | Requested bytes | Retrieved bytes | Reads | Total ms |")
print("|---|---:|---:|---:|---:|")
for run in groups.get((10 * 2**20, 2**20), [])[:1]:
    for name in ("aligned", "unaligned", "crossing"):
        phase = run["phases"][name]
        print(f'| {name} | {phase["requestedBytes"]} | {phase["retrievedBytes"]} | {phase["reads"]} | {phase["ms"]:.3f} |')
