"""Append-only audit logger with SHA-256 hash-chain integrity."""

import hashlib
import json
import logging
import os
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from filelock import FileLock

logger = logging.getLogger(__name__)


class AuditLogger:
    """JSON-file-backed audit log with hash-chain tamper detection.

    Each entry's integrity_hash = SHA256(entry_id | timestamp | operation |
    wallet | cid | status | details | prev_hash). Changing any field
    or reordering entries breaks the chain.

    Uvicorn workers share one file, so every write holds a file lock and
    starts from the latest saved entries, and every read reloads the file.
    """

    def __init__(self, log_path: str = "audit_log.json"):
        self._path = log_path
        self._lock = FileLock(log_path + ".lock")
        self._entries: List[Dict[str, Any]] = []
        self._load()

    # -- persistence --

    def _read(self) -> List[Dict[str, Any]]:
        """Read the saved entries. A missing file means nothing is logged yet."""
        try:
            with open(self._path, "r") as f:
                entries = json.load(f)
        except FileNotFoundError:
            return []
        if not isinstance(entries, list):
            raise ValueError("audit log is not a list of entries")
        return entries

    def _load(self) -> List[Dict[str, Any]]:
        """For reads: the latest entries, or the last copy read if that fails."""
        try:
            self._entries = self._read()
        except (ValueError, OSError):
            logger.exception("Could not read audit log %s", self._path)
        return self._entries

    def _flush(self, entries: List[Dict[str, Any]]):
        tmp = self._path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(entries, f, indent=2)
        os.replace(tmp, self._path)

    # -- hashing --

    @staticmethod
    def _hash_entry(
        entry_id: str,
        timestamp: str,
        operation: str,
        wallet_address: str,
        dataset_cid: str,
        status: str,
        details: str,
        prev_hash: str,
    ) -> str:
        payload = (
            f"{entry_id}|{timestamp}|{operation}|{wallet_address}"
            f"|{dataset_cid}|{status}|{details}|{prev_hash}"
        )
        return hashlib.sha256(payload.encode("utf-8")).hexdigest()

    # -- public API --

    def log_operation(
        self,
        operation: str,
        wallet_address: str = "",
        dataset_cid: str = "",
        status: str = "SUCCESS",
        details: str = "",
    ) -> Optional[str]:
        """Append a new audit entry. Returns the entry_id.

        If the file can't be read, nothing is written and None is returned,
        so an older copy never replaces entries saved by other workers.
        """
        entry_id = str(uuid.uuid4())

        with self._lock:
            try:
                entries = self._read()
            except (ValueError, OSError):
                logger.exception(
                    "Could not read audit log %s; %s entry not saved",
                    self._path,
                    operation,
                )
                return None
            timestamp = datetime.now(timezone.utc).isoformat()
            prev_hash = entries[-1]["integrity_hash"] if entries else "genesis"

            integrity_hash = self._hash_entry(
                entry_id, timestamp, operation,
                wallet_address, dataset_cid, status, details, prev_hash,
            )

            entry = {
                "id": entry_id,
                "timestamp": timestamp,
                "operation": operation,
                "wallet_address": wallet_address,
                "dataset_cid": dataset_cid,
                "status": status,
                "details": details,
                "prev_hash": prev_hash,
                "integrity_hash": integrity_hash,
            }

            entries.append(entry)
            self._flush(entries)
            self._entries = entries

        return entry_id

    def verify_entry(self, entry_id: str) -> Dict[str, Any]:
        """Verify a single entry's hash and its chain link.

        Returns dict with valid (bool), entry data, and reason on failure.
        """
        entries = self._load()
        idx = next((i for i, e in enumerate(entries) if e["id"] == entry_id), -1)
        if idx == -1:
            return {"valid": False, "reason": "entry not found"}
        entry = entries[idx]

        # check prev_hash linkage
        expected_prev = entries[idx - 1]["integrity_hash"] if idx > 0 else "genesis"
        if entry["prev_hash"] != expected_prev:
            return {
                "valid": False,
                "entry": entry,
                "reason": "prev_hash chain broken",
            }

        # recompute this entry's hash
        expected_hash = self._hash_entry(
            entry["id"],
            entry["timestamp"],
            entry["operation"],
            entry["wallet_address"],
            entry["dataset_cid"],
            entry["status"],
            entry["details"],
            entry["prev_hash"],
        )
        if expected_hash != entry["integrity_hash"]:
            return {
                "valid": False,
                "entry": entry,
                "reason": "integrity_hash mismatch — data tampered",
            }

        return {"valid": True, "entry": entry}

    def verify_chain(self) -> Dict[str, Any]:
        """Walk the full chain and report first broken link."""
        entries = self._load()
        for i, entry in enumerate(entries):
            expected_prev = entries[i - 1]["integrity_hash"] if i > 0 else "genesis"
            if entry["prev_hash"] != expected_prev:
                return {
                    "valid": False,
                    "broken_at": entry["id"],
                    "index": i,
                    "reason": "prev_hash mismatch",
                }

            expected_hash = self._hash_entry(
                entry["id"],
                entry["timestamp"],
                entry["operation"],
                entry["wallet_address"],
                entry["dataset_cid"],
                entry["status"],
                entry["details"],
                entry["prev_hash"],
            )
            if expected_hash != entry["integrity_hash"]:
                return {
                    "valid": False,
                    "broken_at": entry["id"],
                    "index": i,
                    "reason": "integrity_hash mismatch",
                }

        return {"valid": True, "total_entries": len(entries)}

    def get_entry(self, entry_id: str) -> Optional[Dict[str, Any]]:
        return next((e for e in self._load() if e["id"] == entry_id), None)

    def query_logs(
        self,
        wallet_address: Optional[str] = None,
        operation: Optional[str] = None,
        dataset_cid: Optional[str] = None,
        limit: int = 50,
    ) -> List[Dict[str, Any]]:
        results = self._load()
        if wallet_address:
            results = [e for e in results if e["wallet_address"] == wallet_address]
        if operation:
            results = [e for e in results if e["operation"] == operation]
        if dataset_cid:
            results = [e for e in results if e["dataset_cid"] == dataset_cid]
        # newest first
        return list(reversed(results))[:limit]
