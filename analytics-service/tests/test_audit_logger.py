"""Tests for the audit log when several workers share one file."""

import json
import multiprocessing
from concurrent.futures import ThreadPoolExecutor

import pytest

from app.services.audit_logger import AuditLogger

WORKERS = 4
ENTRIES_PER_WORKER = 25


@pytest.fixture
def log_path(tmp_path):
    return str(tmp_path / "audit_log.json")


def _worker(path, name, barrier):
    log = AuditLogger(path)
    barrier.wait()  # every worker has started before anything is logged
    for i in range(ENTRIES_PER_WORKER):
        log.log_operation(f"{name}-{i}")


def test_no_entries_lost_across_processes(log_path):
    ctx = multiprocessing.get_context("spawn")
    barrier = ctx.Barrier(WORKERS)
    procs = [
        ctx.Process(target=_worker, args=(log_path, f"w{n}", barrier))
        for n in range(WORKERS)
    ]
    for p in procs:
        p.start()
    for p in procs:
        p.join(timeout=60)

    assert [p.exitcode for p in procs] == [0] * WORKERS
    log = AuditLogger(log_path)
    logged = {e["operation"] for e in log.query_logs(limit=1000)}
    assert logged == {
        f"w{n}-{i}" for n in range(WORKERS) for i in range(ENTRIES_PER_WORKER)
    }
    assert log.verify_chain() == {
        "valid": True,
        "total_entries": WORKERS * ENTRIES_PER_WORKER,
    }


def test_workers_do_not_overwrite_each_other(log_path):
    worker_1, worker_2 = AuditLogger(log_path), AuditLogger(log_path)
    worker_1.log_operation("request 1")
    worker_2.log_operation("request 2")

    with open(log_path) as f:
        assert [e["operation"] for e in json.load(f)] == ["request 1", "request 2"]


def test_every_worker_sees_the_latest_entries(log_path):
    worker_1, worker_2 = AuditLogger(log_path), AuditLogger(log_path)
    entry_id = worker_1.log_operation("describe")

    assert worker_2.get_entry(entry_id)["operation"] == "describe"
    assert worker_2.verify_entry(entry_id)["valid"]
    assert worker_2.verify_chain()["total_entries"] == 1
    assert len(worker_2.query_logs()) == 1


def test_chain_stays_valid_with_threads(log_path):
    log = AuditLogger(log_path)
    with ThreadPoolExecutor(8) as pool:
        list(pool.map(lambda i: log.log_operation(f"r{i}"), range(50)))

    assert log.verify_chain() == {"valid": True, "total_entries": 50}


def test_damaged_file_does_not_drop_entries_in_memory(log_path):
    log = AuditLogger(log_path)
    for i in range(3):
        log.log_operation(f"r{i}")
    with open(log_path, "w") as f:
        f.write("[{ not json")

    log.log_operation("r3")

    assert AuditLogger(log_path).verify_chain() == {"valid": True, "total_entries": 4}


def test_tampered_entry_is_still_detected(log_path):
    log = AuditLogger(log_path)
    entry_id = log.log_operation("describe")
    with open(log_path) as f:
        entries = json.load(f)
    entries[0]["status"] = "CHANGED"
    with open(log_path, "w") as f:
        json.dump(entries, f)

    assert not log.verify_entry(entry_id)["valid"]
    assert not log.verify_chain()["valid"]
