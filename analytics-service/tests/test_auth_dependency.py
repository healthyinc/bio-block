"""Tests for the EIP-712 auth FastAPI dependency."""

import hashlib
import time

import pytest
import pytest_asyncio
from httpx import AsyncClient, ASGITransport

from app.auth.eip712 import clear_nonces
from app.auth.rate_limiter import rate_limiter
from app.main import app
from tests.signing import HashingClient


@pytest.fixture(autouse=True)
def _clean_state():
    """Reset auth state before each test."""
    clear_nonces()
    rate_limiter.reset()
    yield
    clear_nonces()
    rate_limiter.reset()


@pytest.fixture
def valid_form_data():
    return {
        "wallet_address": "0x1234567890abcdef1234567890abcdef12345678",
        "dataset_cid": "QmTestCID",
        "signature": "0xdeadbeef",
        "timestamp": str(int(time.time())),
        "nonce": "1",
        "request_hash": "sha256:abc",
    }


@pytest.fixture
def sample_csv():
    return b"age,glucose\n25,90\n30,110\n"


@pytest_asyncio.fixture
async def client():
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as c:
        yield HashingClient(c)


class TestAuthDependency:
    """Integration tests exercising require_eip712_auth through the /analytics/describe endpoint."""

    @pytest.mark.asyncio
    async def test_valid_auth(self, client, valid_form_data, sample_csv):
        resp = await client.post(
            "/analytics/describe",
            data=valid_form_data,
            files={"file": ("data.csv", sample_csv, "text/csv")},
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["source_dataset_cid"] == "QmTestCID"
        assert body["analysis_type"] == "descriptive"

    @pytest.mark.asyncio
    async def test_expired_timestamp_returns_401(self, client, valid_form_data, sample_csv):
        valid_form_data["timestamp"] = str(int(time.time()) - 600)
        resp = await client.post(
            "/analytics/describe",
            data=valid_form_data,
            files={"file": ("data.csv", sample_csv, "text/csv")},
        )
        assert resp.status_code == 401

    @pytest.mark.asyncio
    async def test_replay_nonce_returns_401(self, client, valid_form_data, sample_csv):
        # First request succeeds
        resp1 = await client.post(
            "/analytics/describe",
            data=valid_form_data,
            files={"file": ("data.csv", sample_csv, "text/csv")},
        )
        assert resp1.status_code == 200

        # Same nonce should be rejected
        valid_form_data["timestamp"] = str(int(time.time()))
        resp2 = await client.post(
            "/analytics/describe",
            data=valid_form_data,
            files={"file": ("data.csv", sample_csv, "text/csv")},
        )
        assert resp2.status_code == 401

    @pytest.mark.asyncio
    async def test_missing_wallet_returns_422(self, client, sample_csv):
        resp = await client.post(
            "/analytics/describe",
            data={
                "dataset_cid": "QmCID",
                "signature": "0xsig",
                "timestamp": str(int(time.time())),
                "nonce": "1",
                "request_hash": "hash",
            },
            files={"file": ("data.csv", sample_csv, "text/csv")},
        )
        assert resp.status_code == 422  # validation error


class TestRateLimitIntegration:
    """Tests that the rate limiter triggers 429 through the API."""

    @pytest.mark.asyncio
    async def test_rate_limit_returns_429(self, client, sample_csv):
        """Exhaust the rate limit then verify 429."""
        # Use a tight limiter for testing
        rate_limiter.max_requests = 3
        rate_limiter.window_seconds = 60

        wallet = "0xAAAA" + "a" * 36
        for i in range(3):
            data = {
                "wallet_address": wallet,
                "dataset_cid": "QmCID",
                "signature": "0xsig",
                "timestamp": str(int(time.time())),
                "nonce": str(i + 100),
                "request_hash": "hash",
            }
            resp = await client.post(
                "/analytics/describe",
                data=data,
                files={"file": ("data.csv", sample_csv, "text/csv")},
            )
            assert resp.status_code == 200

        # 4th request should be rate-limited
        data["nonce"] = "999"
        data["timestamp"] = str(int(time.time()))
        resp = await client.post(
            "/analytics/describe",
            data=data,
            files={"file": ("data.csv", sample_csv, "text/csv")},
        )
        assert resp.status_code == 429


@pytest_asyncio.fixture
async def raw_client():
    """Plain client: sends request_hash exactly as given (no auto-hashing)."""
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as c:
        yield c


class TestRequestHashBinding:
    """request_hash must be the SHA-256 of the uploaded file."""

    @pytest.mark.asyncio
    async def test_wrong_hash_returns_401(self, raw_client, valid_form_data, sample_csv):
        valid_form_data["request_hash"] = "0" * 64
        resp = await raw_client.post(
            "/analytics/describe",
            data=valid_form_data,
            files={"file": ("data.csv", sample_csv, "text/csv")},
        )
        assert resp.status_code == 401

    @pytest.mark.asyncio
    async def test_swapped_file_returns_401(self, raw_client, valid_form_data, sample_csv):
        # Signed for one file, but a different file is uploaded
        signed_for = b"age,glucose\n99,999\n98,998\n"
        valid_form_data["request_hash"] = hashlib.sha256(signed_for).hexdigest()
        resp = await raw_client.post(
            "/analytics/describe",
            data=valid_form_data,
            files={"file": ("data.csv", sample_csv, "text/csv")},
        )
        assert resp.status_code == 401

    @pytest.mark.asyncio
    async def test_0x_prefix_and_uppercase_accepted(self, raw_client, valid_form_data, sample_csv):
        valid_form_data["request_hash"] = "0x" + hashlib.sha256(sample_csv).hexdigest().upper()
        resp = await raw_client.post(
            "/analytics/describe",
            data=valid_form_data,
            files={"file": ("data.csv", sample_csv, "text/csv")},
        )
        assert resp.status_code == 200

    @pytest.mark.asyncio
    async def test_mismatch_does_not_use_up_nonce(self, raw_client, valid_form_data, sample_csv):
        valid_form_data["nonce"] = "7"
        valid_form_data["request_hash"] = "0" * 64
        bad = await raw_client.post(
            "/analytics/describe",
            data=valid_form_data,
            files={"file": ("data.csv", sample_csv, "text/csv")},
        )
        assert bad.status_code == 401

        # Same nonce, correct hash: still accepted, because the bad request didn't consume it
        valid_form_data["request_hash"] = hashlib.sha256(sample_csv).hexdigest()
        good = await raw_client.post(
            "/analytics/describe",
            data=valid_form_data,
            files={"file": ("data.csv", sample_csv, "text/csv")},
        )
        assert good.status_code == 200

    @pytest.mark.asyncio
    async def test_oversized_file_returns_413(self, raw_client, valid_form_data, monkeypatch):
        import app.auth.dependencies as deps

        monkeypatch.setattr(deps, "MAX_FILE_SIZE_BYTES", 16)
        big = b"a,b\n" + b"1,2\n" * 10  # 44 bytes, over the patched 16-byte limit
        valid_form_data["request_hash"] = hashlib.sha256(big).hexdigest()
        resp = await raw_client.post(
            "/analytics/describe",
            data=valid_form_data,
            files={"file": ("data.csv", big, "text/csv")},
        )
        assert resp.status_code == 413

    @pytest.mark.asyncio
    async def test_oversized_file_does_not_use_up_nonce(
        self, raw_client, valid_form_data, sample_csv, monkeypatch
    ):
        import app.auth.dependencies as deps

        valid_form_data["nonce"] = "8"
        big = sample_csv * 10
        valid_form_data["request_hash"] = hashlib.sha256(big).hexdigest()
        monkeypatch.setattr(deps, "MAX_FILE_SIZE_BYTES", len(sample_csv))
        bad = await raw_client.post(
            "/analytics/describe",
            data=valid_form_data,
            files={"file": ("data.csv", big, "text/csv")},
        )
        assert bad.status_code == 413

        valid_form_data["request_hash"] = hashlib.sha256(sample_csv).hexdigest()
        good = await raw_client.post(
            "/analytics/describe",
            data=valid_form_data,
            files={"file": ("data.csv", sample_csv, "text/csv")},
        )
        assert good.status_code == 200
