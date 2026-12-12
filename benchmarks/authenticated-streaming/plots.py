"""Generate research plots from successful Node benchmark records."""
import json
import statistics
import sys
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

data, destination = map(Path, sys.argv[1:3])
destination.mkdir(parents=True, exist_ok=True)
runs = [r for r in map(json.loads, data.read_text().splitlines()) if r["status"] == "ok"]


def save(fig, name):
    fig.savefig(destination / f"{name}.png", dpi=150, bbox_inches="tight")
    plt.close(fig)


fig, axes = plt.subplots(2, 1, sharex=True)
fixed = sorted((r for r in runs if r["chunk"] == 2**20), key=lambda r: r["size"])
sizes = [r["size"] / 2**20 for r in fixed]
for field, label in (("rss", "Process RSS"), ("heapUsed", "JS heap used")):
    axes[0].scatter(sizes, [max(s[field] for p in r["phases"].values() for s in p["samples"]) / 2**20
                            for r in fixed], label=label)
axes[0].set_ylabel("Peak sampled MiB")
axes[0].legend()
axes[0].set_title("Node memory with 1 MiB chunks")
axes[1].scatter(sizes, [r["phases"]["encrypt"]["peakFrameBytes"] / 2**20 for r in fixed])
axes[1].set_ylabel("Frame buffers, MiB")
axes[1].set_xscale("log")
axes[1].set_xlabel("Input size, MiB")
save(fig, "node-memory")

fig, ax = plt.subplots()
fixed = [r for r in runs if r["size"] == 100 * 2**20]
for phase in ("encrypt", "decrypt"):
    ax.scatter([r["chunk"] / 1024 for r in fixed], [100_000 / r["phases"][phase]["ms"] for r in fixed],
               label=phase.capitalize())
ax.set_xscale("log", base=2)
ax.set(xlabel="Chunk size, KiB", ylabel="MiB/s", title="Node throughput on 100 MiB inputs")
ax.legend()
save(fig, "node-throughput")

fig, axes = plt.subplots(1, 2, figsize=(9, 4))
range_runs = [r for r in runs if r["size"] == 10 * 2**20 and r["chunk"] == 2**20]
names = ["aligned", "unaligned", "crossing"]
latencies = []
amplification = []
for name in names:
    phases = [r["phases"][name] for r in range_runs]
    latencies.append(statistics.median(p["ms"] for p in phases))
    amplification.append(statistics.median(p["retrievedBytes"] / p["requestedBytes"] for p in phases))
axes[0].bar(names, amplification)
axes[0].set_ylabel("Retrieved / requested bytes")
axes[1].bar(names, latencies)
axes[1].set_ylabel("Median local latency, ms")
fig.suptitle("4 KiB authenticated reads from 10 MiB archives")
save(fig, "node-range")

if len(sys.argv) >= 4:
    controlled = [r for r in map(json.loads, Path(sys.argv[3]).read_text().splitlines()) if r["status"] == "ok"]
    fig, axes = plt.subplots(1, 2, figsize=(9, 4))
    for axis, phase in zip(axes, ("encrypt", "decrypt")):
        for variant in ("B1", "B2"):
            selected = [r for r in controlled if r["variant"] == variant]
            size = [r["size"] / 2**20 for r in selected]
            peak = [(max(s["rss"] for s in r["phases"][phase]["samples"]) - r["idle"]["rss"]) / 2**20
                    for r in selected]
            axis.scatter(size, peak, label=variant)
        axis.set(xlabel="Input MiB", ylabel="Sampled RSS increase, MiB", title=phase.capitalize())
        axis.legend()
    fig.suptitle("Accumulated output versus streaming to the same file destination")
    save(fig, "node-controlled")

if len(sys.argv) == 5:
    disk = [r for r in map(json.loads, Path(sys.argv[4]).read_text().splitlines()) if r["status"] == "ok"]
    fig, axes = plt.subplots(1, 2, figsize=(10, 4))
    for chunk in sorted({r["chunk"] for r in disk}):
        group = [r for r in disk if r["chunk"] == chunk]
        size = [r["size"] / 2**30 for r in group]
        label = f"{chunk // 1024} KiB"
        phases = [[r["phases"][name] for name in ("encrypt", "decrypt")] for r in group]
        axes[0].scatter(size, [max(s["rss"] for p in pair for s in p["samples"]) / 2**20 for pair in phases],
                        label=label)
        axes[1].scatter(size, [max(p["peakFrameBytes"] for p in pair) / 2**20 for pair in phases],
                        label=label)
    axes[0].set_ylabel("Peak sampled RSS, MiB")
    axes[1].set_ylabel("Tracked frame buffers, MiB")
    for axis in axes:
        axis.set_xlabel("Input size, GiB")
        axis.set_xticks([1, 2, 5])
    axes[1].legend(title="Chunk size")
    fig.suptitle("Disk-backed Node sweep")
    save(fig, "node-disk-memory")
