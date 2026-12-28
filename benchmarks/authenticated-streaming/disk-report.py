"""Summarize disk-only runs, including phase memory and range read costs."""
import json
import sys
from pathlib import Path

runs = [json.loads(line) for line in Path(sys.argv[1]).read_text().splitlines()]
print("| Input GiB | Chunk KiB | Run ID | Encode MiB/s | Decode MiB/s | Peak RSS MiB | Peak heap MiB | Peak external MiB | Frame buffers MiB |")
print("|---:|---:|:---|---:|---:|---:|---:|---:|---:|")
good = sorted((r for r in runs if r["status"] == "ok"), key=lambda r: (r["size"], r["chunk"]))
for run in good:
    size = run["size"]
    phases = run["phases"]
    encryption, decryption = phases["encrypt"], phases["decrypt"]
    samples = [sample for phase in (encryption, decryption) for sample in phase["samples"]]
    rss = max(s["rss"] for s in samples) / 2**20
    heap = max(s["heapUsed"] for s in samples) / 2**20
    external = max(s["external"] for s in samples) / 2**20
    buffers = max(encryption["peakFrameBytes"], decryption["peakFrameBytes"]) / 2**20
    print(f"| {size / 2**30:g} | {run['chunk'] / 1024:g} | {run['id'][:8]} | {size / 2**20 * 1000 / encryption['ms']:.1f} | "
          f"{size / 2**20 * 1000 / decryption['ms']:.1f} | {rss:.1f} | {heap:.2f} | {external:.2f} | {buffers:.2f} |")

print()
print("| 5 GiB trials | Range | Requested bytes | Retrieved bytes | Reads | Amplification | Latency ms |")
print("|---:|:---|---:|---:|---:|---:|---:|")
for run in good:
    if run["size"] != 5 * 2**30:
        continue
    for name in ("aligned", "unaligned", "crossing"):
        phase = run["phases"][name]
        requested = phase["requestedBytes"]
        actual = phase["retrievedBytes"]
        print(f"| {run['chunk'] / 1024:g} KiB | {name} | {requested} | {actual} | {phase['reads']} | "
              f"{actual / requested:.2f}× | {phase['ms']:.2f} |")

for run in runs:
    if run["status"] != "ok":
        print(f"\nFailure {run['id']}: {run['error']}")
