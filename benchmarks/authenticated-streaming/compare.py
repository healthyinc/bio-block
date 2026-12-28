"""Compare B1 and B2 runs grouped by input size and chunk size."""
import json
import statistics
import sys
from collections import defaultdict
from pathlib import Path

groups = defaultdict(list)
for line in Path(sys.argv[1]).read_text().splitlines():
    run = json.loads(line)
    if run["status"] == "ok":
        groups[run["size"], run["chunk"], run["variant"]].append(run)
    else:
        print(f'Failure {run["id"]}: {run["error"]}')

print("| Input MiB | Chunk KiB | Variant | Phase | Runs | Median ms | Min–max ms | SD ms | First disk output median ms | Median peak RSS MiB | Median RSS increase MiB | Retained output MiB |")
print("|---:|---:|:---|:---|---:|---:|---:|---:|---:|---:|---:|---:|")
for (size, chunk, variant), runs in sorted(groups.items()):
    for name in ("encrypt", "decrypt"):
        phases = [r["phases"][name] for r in runs]
        time = [p["ms"] for p in phases]
        first = [p["firstOutputMs"] for p in phases]
        rss = [max(s["rss"] for s in p["samples"]) for p in phases]
        delta = [peak - r["idle"]["rss"] for peak, r in zip(rss, runs)]
        retained = max(p.get("accumulatedBytes", 0) for p in phases)
        spread = statistics.stdev(time) if len(time) > 1 else 0
        print(f"| {size / 2**20:g} | {chunk / 1024:g} | {variant} | {name} | {len(time)} | "
              f"{statistics.median(time):.1f} | {min(time):.1f}–{max(time):.1f} | {spread:.1f} | "
              f"{statistics.median(first):.1f} | {statistics.median(rss) / 2**20:.1f} | "
              f"{statistics.median(delta) / 2**20:.1f} | {retained / 2**20:.2f} |")
