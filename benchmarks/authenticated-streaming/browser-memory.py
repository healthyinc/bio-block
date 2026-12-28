"""Report browser memory by scope from Chromium harness JSONL."""
import json
import sys
from pathlib import Path


def process_total(sample, field, renderers_only):
    processes = sample.get("processes") or []
    # When a process could not be attributed, the renderer aggregate is incomplete.
    if renderers_only and any("renderer" not in process for process in processes):
        return None
    values = [p.get(field) for p in processes if not renderers_only or p["renderer"]]
    if not values or any(value is None for value in values):
        return None
    return sum(values) / 1024


def values(samples, metric):
    return [value for sample in samples if (value := metric(sample)) is not None]


metrics = {
    "Process tree RSS": lambda s: process_total(s, "rssKiB", False),
    "Process tree PSS": lambda s: process_total(s, "pssKiB", False),
    "Renderer RSS": lambda s: process_total(s, "rssKiB", True),
    "Renderer PSS": lambda s: process_total(s, "pssKiB", True),
    "Page target JS heap used": lambda s: s["heap"]["usedSize"] / 2**20 if s.get("heap") else None,
}
for line in Path(sys.argv[1]).read_text().splitlines():
    run = json.loads(line)
    print(f"\n## {run['id']} · {run['status']}\n")
    if run["status"] != "ok":
        print(run.get("error", "No error details"))
    samples = run["samples"]
    if not samples:
        print("No browser memory samples.")
        continue
    idle = [s for s in samples if s["phase"] == "idle"]
    active = [s for s in samples if s["phase"] in ("encrypt", "decrypt")]
    print("| Metric | Idle peak MiB | Active peak MiB | Difference MiB | Active samples |")
    print("|---|---:|---:|---:|---:|")
    for name, metric in metrics.items():
        before = max(values(idle, metric), default=None)
        during_values = values(active, metric)
        during = max(during_values, default=None)
        delta = during - before if during is not None and before is not None else None
        formatted = [f"{value:.2f}" if value is not None else "Unavailable" for value in (before, during, delta)]
        print(f"| {name} | {' | '.join(formatted)} | {len(during_values)}/{len(active)} |")
    print("\n150 MB decimal corresponds to approximately 143.05 MiB. Evaluate the target only against an agreed scope.")
