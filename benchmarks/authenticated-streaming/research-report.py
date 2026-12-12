"""Summarize controlled browser and range runs and generate publication plots."""
import argparse
import csv
import io
import json
import math
import statistics as stats
from collections import defaultdict
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

parser = argparse.ArgumentParser()
parser.add_argument("browser", type=Path)
parser.add_argument("ranges", type=Path)
parser.add_argument("destination", type=Path)
args = parser.parse_args()
out = args.destination
out.mkdir(parents=True, exist_ok=True)
MiB = 2**20

def read(path):
    return [json.loads(line) for line in path.read_text().splitlines() if line]

def tree(sample, metric, renderer=False):
    processes = sample.get("processes") or []
    if renderer and any("renderer" not in proc for proc in processes):
        return None
    values = [proc.get(metric) for proc in processes if not renderer or proc["renderer"]]
    return sum(values) / 1024 if values and all(value is not None for value in values) else None

def peak(samples, metric):
    return max((value for sample in samples if (value := metric(sample)) is not None), default=None)

def measure(run):
    active = [s for s in run["samples"] if s["phase"] in ("encrypt", "decrypt")]
    idle = [s for s in run["samples"] if s["phase"] == "idle"]
    result = {}
    for name, metric in {
        "PSS": lambda s: tree(s, "pssKiB"),
        "RSS": lambda s: tree(s, "rssKiB"),
        "renderer PSS": lambda s: tree(s, "pssKiB", True),
        "heap": lambda s: s["heap"]["usedSize"] / MiB if s.get("heap") else None,
    }.items():
        before, during = peak(idle, metric), peak(active, metric)
        result[name] = during
        result[name + " delta"] = during - before if during is not None and before is not None else None
    return {
        **result,
        "encrypt": 1000 * run["sizeMiB"] / run["phases"]["encrypt"]["ms"],
        "decrypt": 1000 * run["sizeMiB"] / run["phases"]["decrypt"]["ms"],
        "frame": run["phases"]["encrypt"]["peakFrameBytes"],
        "overhead": run["phases"]["encrypt"]["archiveBytes"] - run["sizeMiB"] * MiB,
    }

def median(values):
    values = [v for v in values if v is not None]
    return stats.median(values) if values else None

def cell(value, places=2):
    return "—" if value is None else f"{value:,.{places}f}"

def percentile(values, fraction):
    values = sorted(values)
    return values[math.ceil(fraction * len(values)) - 1]

runs = read(args.browser)
ok = defaultdict(list)
for run in runs:
    if run["status"] == "ok":
        chunk_kib = run["phases"]["encrypt"]["chunk"] // 1024
        ok[(run["variant"], run["sizeMiB"], chunk_kib)].append(measure(run))

rows = ["# Controlled Chromium and random-access measurements", "",
        "Grouped values are medians of successful trials. Throughput includes OPFS commit. Memory covers encryption and decryption. "
        "Above-idle values subtract the highest idle sample from each run's operation peak. PSS apportions shared pages.", "",
        "<!-- prettier-ignore -->",
        "| Variant | Input MiB | Chunk KiB | Runs | Encrypt MiB/s | Decrypt MiB/s | Tree RSS MiB | Tree PSS MiB | Tree PSS above idle MiB | Renderer PSS MiB | Page heap MiB | Internal frame bytes | Ciphertext overhead bytes |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"]
for (variant, size, chunk), group in sorted(ok.items()):
    fields = ("encrypt", "decrypt", "RSS", "PSS", "PSS delta", "renderer PSS", "heap", "frame", "overhead")
    formatted = [cell(median(m[key] for m in group), 0 if key in ("frame", "overhead") else 2) for key in fields]
    rows.append(f"| {variant} | {size} | {chunk} | {len(group)} | " + " | ".join(formatted) + " |")

rows += ["", "## Failed trials", ""]
for run in runs:
    if run["status"] != "ok":
        first_line = run.get("error", "Unknown error").splitlines()[0]
        rows.append(f"- {run['variant']}, {run['sizeMiB']} MiB, {run['chunkKiB']} KiB, trial {run['trial']} — {first_line}")
if all(run["status"] == "ok" for run in runs):
    rows.append("All recorded trials completed.")

browser_ranges = defaultdict(list)
for run in runs:
    if run["status"] != "ok" or run["variant"] != "streaming" or run["sizeMiB"] != 500:
        continue
    for query in run.get("ranges", []):
        kind = "aligned" if query["offset"] == 0 else "cross-frame"
        browser_ranges[(run["chunkKiB"], kind)].append(query)

rows += ["", "## Chromium OPFS queries on the 500 MiB archive", "",
         "<!-- prettier-ignore -->",
         "| Chunk KiB | 4 KiB query | Count | p50 ms | p95 ms | Source reads | Payload bytes |",
         "| ---: | --- | ---: | ---: | ---: | ---: | ---: |"]
for (chunk, kind), group in sorted(browser_ranges.items()):
    ms = [query["ms"] for query in group]
    rows.append(f"| {chunk} | {kind} | {len(group)} | {cell(stats.median(ms))} | "
                f"{cell(percentile(ms, .95))} | {cell(stats.median(q['reads'] for q in group), 0)} | "
                f"{cell(stats.median(q['bytes'] for q in group), 0)} |")

ranges = defaultdict(list)
for row in read(args.ranges):
    ranges[(row["chunk"] // 1024, row["adapter"], row["length"] // 1024, row["kind"])].append(row)
buf = io.StringIO()
csv_out = csv.writer(buf, lineterminator="\n")
csv_out.writerow(("chunk_kib", "adapter", "request_kib", "distribution", "count",
                  "p50_ms", "p95_ms", "median_reads", "median_payload_bytes", "median_amplification"))
for key, group in sorted(ranges.items()):
    values = [row["ms"] for row in group]
    csv_out.writerow((*key, len(group), f"{stats.median(values):.3f}", f"{percentile(values, .95):.3f}",
                      stats.median(len(r["reads"]) for r in group), stats.median(r["bytes"] for r in group),
                      f"{stats.median(r['bytes'] / r['length'] for r in group):.5f}"))
(out / "research-ranges.csv").write_text(buf.getvalue())

rows += ["", "## Seeded 4 KiB random query subset", "",
         "<!-- prettier-ignore -->",
         "| Chunk KiB | Adapter | Queries | p50 ms | p95 ms | Median payload amplification |",
         "| ---: | --- | ---: | ---: | ---: | ---: |"]
for (chunk, adapter, size, kind), group in sorted(ranges.items()):
    if size == 4 and kind == "random":
        ms = [r["ms"] for r in group]
        rows.append(f"| {chunk} | {adapter} | {len(group)} | {cell(stats.median(ms))} | "
                    f"{cell(percentile(ms, .95))} | {cell(stats.median(r['bytes'] / r['length'] for r in group))}× |")
rows += ["", "See [the full range summary](research-ranges.csv) for all sizes and distributions. "
         "The nearest-rank p95 with 16 observations is the largest observation.", ""]
(out / "research-tables.md").write_text("\n".join(rows))

plot_dir = out / "plots"
plot_dir.mkdir(exist_ok=True)
for name, fields, ylabel in (
    ("browser-research-memory", ("PSS", "PSS delta"), "Chromium process-tree MiB"),
    ("browser-research-throughput", ("encrypt", "decrypt"), "Throughput (MiB/s)"),
):
    fig, ax = plt.subplots(figsize=(8, 4.5))
    for variant, color in (("streaming", "tab:blue"), ("legacy", "tab:orange")):
        points = sorted((size, values) for (mode, size, chunk), values in ok.items()
                        if mode == variant and (mode == "legacy" or chunk == 1024))
        for field, linestyle in zip(fields, ("-", "--")):
            x = [size for size, _ in points]
            ys = [[m[field] for m in group if m[field] is not None] for _, group in points]
            y = [median(values) for values in ys]
            ax.plot(x, y, linestyle, marker="o", label=f"{variant} {field}", color=color)
            for size, values in zip(x, ys):
                ax.scatter([size] * len(values), values, color=color, alpha=.35, s=17)
    if name.endswith("memory"):
        ax.axhline(150_000_000 / MiB, color="grey", linestyle=":", label="150 MB decimal")
        ax.set_yscale("symlog", linthresh=150)
        ylabel += " (symmetric log scale)"
    ax.set_xscale("log")
    ax.set_xlabel("Plaintext input (MiB, log scale)")
    ax.set_ylabel(ylabel)
    ax.grid(alpha=.25)
    ax.legend()
    fig.savefig(plot_dir / f"{name}.png", dpi=160, bbox_inches="tight")
    plt.close(fig)
