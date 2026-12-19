"""Tests for the shared SQLite nonce store."""

import multiprocessing
import sqlite3
import time
from contextlib import closing

from app.auth.nonce_store import SQLiteNonceStore

WALLET = "0x1234567890abcdef1234567890abcdef12345678"
OTHER = "0x9999999999999999999999999999999999999999"


def _later():
    return int(time.time()) + 300


def _claim_in_subprocess(path):
    # Module-level so the "spawn" start method can pickle it.
    return SQLiteNonceStore(path).claim(WALLET, 42, int(time.time()) + 300)


class TestSQLiteNonceStore:

    def test_claim_once(self, tmp_path):
        store = SQLiteNonceStore(tmp_path / "n.db")
        assert store.claim(WALLET, 1, _later())
        assert not store.claim(WALLET, 1, _later())

    def test_wallet_case_does_not_matter(self, tmp_path):
        store = SQLiteNonceStore(tmp_path / "n.db")
        assert store.claim(WALLET.upper().replace("0X", "0x"), 5, _later())
        assert not store.claim(WALLET, 5, _later())

    def test_same_nonce_different_wallets(self, tmp_path):
        store = SQLiteNonceStore(tmp_path / "n.db")
        assert store.claim(WALLET, 1, _later())
        assert store.claim(OTHER, 1, _later())

    def test_shared_between_store_instances(self, tmp_path):
        """Two stores on one file = two workers, or one worker before and after a restart."""
        path = tmp_path / "n.db"
        assert SQLiteNonceStore(path).claim(WALLET, 7, _later())
        assert not SQLiteNonceStore(path).claim(WALLET, 7, _later())

    def test_expired_nonces_are_pruned(self, tmp_path):
        path = tmp_path / "n.db"
        store = SQLiteNonceStore(path)
        store.claim(WALLET, 1, int(time.time()) - 1)  # already expired
        store.claim(WALLET, 2, _later())  # next claim cleans up
        with closing(sqlite3.connect(path)) as conn:
            rows = conn.execute("SELECT nonce FROM used_nonces").fetchall()
        assert rows == [("2",)]

    def test_uint256_nonce(self, tmp_path):
        store = SQLiteNonceStore(tmp_path / "n.db")
        big = 2**255
        assert store.claim(WALLET, big, _later())
        assert not store.claim(WALLET, big, _later())

    def test_clear_one_wallet(self, tmp_path):
        store = SQLiteNonceStore(tmp_path / "n.db")
        store.claim(WALLET, 1, _later())
        store.claim(OTHER, 1, _later())
        store.clear(WALLET)
        assert store.claim(WALLET, 1, _later())
        assert not store.claim(OTHER, 1, _later())

    def test_concurrent_processes_only_one_wins(self, tmp_path):
        """8 separate processes race to claim the same nonce: exactly one succeeds."""
        path = str(tmp_path / "race.db")
        SQLiteNonceStore(path)  # create the table before the race
        with multiprocessing.get_context("spawn").Pool(8) as pool:
            results = pool.map(_claim_in_subprocess, [path] * 8)
        assert sum(results) == 1
