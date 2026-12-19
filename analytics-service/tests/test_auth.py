import os
import importlib
import time
from unittest import mock

import pytest

import subprocess
import sys
from pathlib import Path

from eth_account import Account
from eth_account.messages import encode_typed_data
from web3 import Web3

import app.auth.eip712 as eip712_mod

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


# ── Helpers for real-signature tests ───────────────────────────────────

def _fake_w3(purchased=True):
    """Real signer recovery; only the on-chain hasPurchased() call is stubbed."""
    w3 = mock.MagicMock()
    w3.eth.account = Account
    w3.eth.contract.return_value.functions.hasPurchased.return_value.call.return_value = purchased
    return w3


def _sign(acct, nonce, ts, chain_id):
    """Sign an AnalyticsRequest the way the browser client does.

    chain_id=None reproduces the old domain (no chainId) for regression tests.
    """
    domain_types = [
        {"name": "name", "type": "string"},
        {"name": "version", "type": "string"},
    ]
    domain = {"name": "BioBlockAnalytics", "version": "1"}
    if chain_id is not None:
        domain_types.append({"name": "chainId", "type": "uint256"})
        domain["chainId"] = chain_id
    domain_types.append({"name": "verifyingContract", "type": "address"})
    domain["verifyingContract"] = eip712_mod.DOCUMENT_STORAGE_ADDRESS

    typed = {
        "types": {"EIP712Domain": domain_types, **eip712_mod.EIP712_TYPES},
        "primaryType": "AnalyticsRequest",
        "domain": domain,
        "message": {
            "datasetCID": "QmCID",
            "timestamp": ts,
            "nonce": nonce,
            "requestHash": "hash",
        },
    }
    signed = acct.sign_message(encode_typed_data(full_message=typed))
    return Web3.to_hex(signed.signature)


class TestTimestampWindow:

    def setup_method(self):
        clear_nonces()

    def test_future_timestamp_beyond_skew_rejected(self):
        assert not verify_signature(WALLET, "QmCID", "0xsig", int(time.time()) + 60, 501, "hash")

    def test_small_clock_skew_accepted(self):
        assert verify_signature(WALLET, "QmCID", "0xsig", int(time.time()) + 10, 502, "hash")

    def test_expired_still_rejected(self):
        assert not verify_signature(WALLET, "QmCID", "0xsig", int(time.time()) - 400, 503, "hash")


class TestChainIdBinding:
    """Production mode with real EIP-712 signatures."""

    @pytest.fixture(autouse=True)
    def _production(self, monkeypatch):
        monkeypatch.setattr(eip712_mod, "APP_ENV", "production")
        clear_nonces()

    def test_signature_for_configured_chain_accepted(self):
        acct = Account.create()
        ts = int(time.time())
        sig = _sign(acct, 601, ts, chain_id=eip712_mod.CHAIN_ID)
        assert verify_signature(acct.address, "QmCID", sig, ts, 601, "hash", w3=_fake_w3())

    def test_signature_for_other_chain_rejected(self):
        acct = Account.create()
        ts = int(time.time())
        sig = _sign(acct, 602, ts, chain_id=1)  # mainnet
        assert not verify_signature(acct.address, "QmCID", sig, ts, 602, "hash", w3=_fake_w3())

    def test_signature_without_chain_id_rejected(self):
        acct = Account.create()
        ts = int(time.time())
        sig = _sign(acct, 603, ts, chain_id=None)  # old domain format
        assert not verify_signature(acct.address, "QmCID", sig, ts, 603, "hash", w3=_fake_w3())


class TestConfigFromEnv:

    def test_chain_id_and_contract_read_from_env(self):
        service_root = Path(__file__).resolve().parents[1]
        env = {
            **os.environ,
            "CHAIN_ID": "31337",
            "DOCUMENT_STORAGE_ADDRESS": "0x0000000000000000000000000000000000000001",
        }
        out = subprocess.run(
            [sys.executable, "-c",
             "from app.config import CHAIN_ID, DOCUMENT_STORAGE_ADDRESS;"
             "print(CHAIN_ID, DOCUMENT_STORAGE_ADDRESS)"],
            cwd=service_root, env=env, capture_output=True, text=True, check=True,
        )
        assert out.stdout.split() == ["31337", "0x0000000000000000000000000000000000000001"]