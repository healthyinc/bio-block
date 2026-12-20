import os
import importlib
import time
from unittest import mock

import pytest

import subprocess
import sys
from pathlib import Path

# conftest.py sets APP_ENV=test before we get here, so this import is safe.
from app.auth.eip712 import clear_nonces, verify_signature

WALLET = "0x1234567890abcdef1234567890abcdef12345678"


class TestVerifySignature:

    def setup_method(self):
        clear_nonces()

    def test_valid_signature(self):
        assert verify_signature(WALLET, "QmCID", "0xsig", int(time.time()), 1, "hash")

    def test_expired(self):
        assert not verify_signature(WALLET, "QmCID", "0xsig", int(time.time()) - 400, 2, "hash")

    def test_replay_blocked(self):
        ts = int(time.time())
        assert verify_signature(WALLET, "QmCID", "0xsig", ts, 42, "hash")
        assert not verify_signature(WALLET, "QmCID", "0xsig", ts, 42, "hash")

    def test_different_wallets_same_nonce(self):
        ts = int(time.time())
        assert verify_signature("0xAAAA" + "a" * 36, "QmCID", "0xsig", ts, 1, "hash")
        assert verify_signature("0xBBBB" + "b" * 36, "QmCID", "0xsig", ts, 1, "hash")

    def test_case_insensitive(self):
        ts = int(time.time())
        assert verify_signature("0xAbCd" + "e" * 36, "QmCID", "0xsig", ts, 99, "hash")
        # Same wallet different case — replay should be caught
        assert not verify_signature("0xabcd" + "e" * 36, "QmCID", "0xsig", ts, 99, "hash")

    def test_clear_nonces(self):
        ts = int(time.time())
        verify_signature(WALLET, "QmCID", "0xsig", ts, 1, "hash")
        clear_nonces(WALLET)
        assert verify_signature(WALLET, "QmCID", "0xsig", ts, 1, "hash")


class TestProductionGuard:
    """Verify that production mode does NOT silently bypass crypto checks."""

    def test_production_enforces_verification(self):
        import app.auth.eip712 as mod

        original_env = mod.APP_ENV
        try:
            mod.APP_ENV = "production"
            clear_nonces()
            if mod.Web3 is None:
                with pytest.raises(RuntimeError, match="web3.py is required"):
                    verify_signature(
                        WALLET, "QmCID", "0xsig", int(time.time()), 999, "hash"
                    )
            else:
                assert not verify_signature(
                    WALLET, "QmCID", "0xsig", int(time.time()), 999, "hash"
                )
        finally:
            mod.APP_ENV = original_env

    def test_import_fails_without_web3_in_production(self):
        with mock.patch.dict(os.environ, {"APP_ENV": "production"}):
            with mock.patch.dict("sys.modules", {"web3": None, "eth_account.messages": None}):
                with pytest.raises(RuntimeError, match="web3.py is required"):
                    importlib.reload(importlib.import_module("app.auth.eip712"))

        # Restore the module with test env so other tests aren't broken
        with mock.patch.dict(os.environ, {"APP_ENV": "test"}):
            importlib.reload(importlib.import_module("app.auth.eip712"))

    def test_test_env_skips_crypto(self):
        import app.auth.eip712 as mod

        assert mod.APP_ENV in mod._SAFE_ENVS
        clear_nonces()
        assert verify_signature(WALLET, "QmCID", "0xsig", int(time.time()), 777, "hash")


class TestTimestampWindow:

    def setup_method(self):
        clear_nonces()

    def test_future_timestamp_beyond_skew_rejected(self):
        assert not verify_signature(WALLET, "QmCID", "0xsig", int(time.time()) + 60, 501, "hash")

    def test_small_clock_skew_accepted(self):
        assert verify_signature(WALLET, "QmCID", "0xsig", int(time.time()) + 10, 502, "hash")

    def test_expired_still_rejected(self):
        assert not verify_signature(WALLET, "QmCID", "0xsig", int(time.time()) - 400, 503, "hash")


class TestConfigFromEnv:

    def test_contract_and_rpc_read_from_env(self):
        service_root = Path(__file__).resolve().parents[1]
        env = {
            **os.environ,
            "DOCUMENT_STORAGE_ADDRESS": "0x0000000000000000000000000000000000000001",
            "SEPOLIA_RPC_URL": "http://localhost:8545",
        }
        out = subprocess.run(
            [sys.executable, "-c",
             "from app.config import DOCUMENT_STORAGE_ADDRESS, SEPOLIA_RPC_URL;"
             "print(DOCUMENT_STORAGE_ADDRESS, SEPOLIA_RPC_URL)"],
            cwd=service_root, env=env, capture_output=True, text=True, check=True,
        )
        assert out.stdout.split() == [
            "0x0000000000000000000000000000000000000001",
            "http://localhost:8545",
        ]