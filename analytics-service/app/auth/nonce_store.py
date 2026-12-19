"""Shared store of used EIP-712 nonces.

Every uvicorn worker opens the same SQLite file, so a nonce accepted by one
worker is rejected by all the others, and the record survives restarts.
The primary key on (wallet, nonce) makes "insert if not already there" a
single atomic step, even when several processes race on the same nonce.
"""

from __future__ import annotations

import os
import sqlite3
import threading
import time
from contextlib import closing
from typing import Optional, Protocol


class NonceStore(Protocol):
    """Anything that can claim a nonce exactly once (SQLite now, Redis later)."""

    def claim(self, wallet: str, nonce: int, expires_at: int) -> bool: ...

    def clear(self, wallet: Optional[str] = None) -> None: ...


class SQLiteNonceStore:
    """Nonces kept in a SQLite file shared by all workers on the host."""

    def __init__(self, path: str) -> None:
        self._path = str(path)
        with closing(self._connect()) as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute(
                "CREATE TABLE IF NOT EXISTS used_nonces ("
                " wallet TEXT NOT NULL,"
                " nonce TEXT NOT NULL,"  # uint256 does not fit SQLite INTEGER
                " expires_at INTEGER NOT NULL,"
                " PRIMARY KEY (wallet, nonce))"
            )

    def _connect(self) -> sqlite3.Connection:
        # A fresh connection per call is safe across threads and processes.
        return sqlite3.connect(self._path, timeout=5.0, isolation_level=None)

    def claim(self, wallet: str, nonce: int, expires_at: int) -> bool:
        """Mark the nonce as used. Returns False if it was already used."""
        with closing(self._connect()) as conn:
            conn.execute("DELETE FROM used_nonces WHERE expires_at < ?", (int(time.time()),))
            cur = conn.execute(
                "INSERT OR IGNORE INTO used_nonces (wallet, nonce, expires_at) VALUES (?, ?, ?)",
                (wallet.lower(), str(nonce), int(expires_at)),
            )
            return cur.rowcount == 1

    def clear(self, wallet: Optional[str] = None) -> None:
        with closing(self._connect()) as conn:
            if wallet is None:
                conn.execute("DELETE FROM used_nonces")
            else:
                conn.execute("DELETE FROM used_nonces WHERE wallet = ?", (wallet.lower(),))


_store: Optional[NonceStore] = None
_store_lock = threading.Lock()


def get_nonce_store() -> NonceStore:
    """Return the process-wide store, creating it on first use."""
    global _store
    if _store is None:
        with _store_lock:
            if _store is None:
                _store = SQLiteNonceStore(os.getenv("NONCE_DB_PATH", "nonce_store.db"))
    return _store


def set_nonce_store(store: Optional[NonceStore]) -> None:
    """Replace the store (used by tests). None means 'create again on next use'."""
    global _store
    _store = store
