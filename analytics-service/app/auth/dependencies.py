"""FastAPI dependency for EIP-712 wallet authentication.

Extracts the common auth parameters (wallet, signature, nonce, etc.) from
multipart form data and runs ``verify_signature`` so that individual route
handlers do not need to repeat the same boilerplate.
"""

from __future__ import annotations

import hashlib
import logging
from dataclasses import dataclass

from fastapi import File, Form, HTTPException, UploadFile

from app.auth.eip712 import verify_signature

from app.utils.csv_parser import MAX_FILE_SIZE_BYTES

logger = logging.getLogger(__name__)


@dataclass
class AuthenticatedWallet:
    """Result returned by a successful EIP-712 auth check."""

    wallet_address: str
    dataset_cid: str
    nonce: int

_HASH_CHUNK_BYTES = 1024 * 1024  # 1 MB

def _too_large() -> HTTPException:
    limit_mb = MAX_FILE_SIZE_BYTES // (1024 * 1024)
    return HTTPException(status_code=413, detail=f"File is larger than {limit_mb}MB.")


async def _sha256_of_upload(file: UploadFile) -> str:
    """Hash the upload in chunks, stopping as soon as it exceeds the size limit."""
    if file.size is not None and file.size > MAX_FILE_SIZE_BYTES:
        raise _too_large()
    digest = hashlib.sha256()
    total = 0
    while chunk := await file.read(_HASH_CHUNK_BYTES):
        total += len(chunk)
        if total > MAX_FILE_SIZE_BYTES:
            raise _too_large()
        digest.update(chunk)
    await file.seek(0)  # let the route handler read the file again
    return digest.hexdigest()

def _normalise_hash(value: str) -> str:
    """Accept the hex digest with or without a 0x prefix, in any case."""
    value = value.strip().lower()
    return value[2:] if value.startswith("0x") else value


async def require_eip712_auth(
    wallet_address: str = Form(..., description="Ethereum wallet address (0x…)"),
    dataset_cid: str = Form(..., description="IPFS CID of the target dataset"),
    signature: str = Form(..., description="EIP-712 hex signature"),
    timestamp: int = Form(..., description="Unix epoch seconds when the request was signed"),
    nonce: int = Form(..., description="Single-use nonce for replay protection"),
    request_hash: str = Form(..., description="SHA-256 hash of the request payload"),
    file: UploadFile = File(..., description="Dataset file covered by request_hash"),
) -> AuthenticatedWallet:
    """FastAPI dependency that gates a route behind EIP-712 auth.

    Usage::

        @app.post("/analytics/describe")
        async def describe(
            auth: AuthenticatedWallet = Depends(require_eip712_auth),
            file: UploadFile = File(...),
        ):
            ...

    Raises:
        HTTPException 413 – if the upload is larger than MAX_FILE_SIZE_BYTES.
        HTTPException 401 – if any auth check fails.
    """

    # ── Bind the signature to the uploaded file ────────────────────────
    actual_hash = await _sha256_of_upload(file)
    if _normalise_hash(request_hash) != actual_hash:
        logger.warning(
            "requestHash mismatch for wallet=%s dataset=%s", wallet_address, dataset_cid
        )
        raise HTTPException(status_code=401, detail="request_hash does not match uploaded file.")

    if not verify_signature(
        wallet_address=wallet_address,
        dataset_cid=dataset_cid,
        signature=signature,
        timestamp=timestamp,
        nonce=nonce,
        request_hash=request_hash,
    ):
        logger.warning(
            "EIP-712 auth failed for wallet=%s dataset=%s nonce=%d",
            wallet_address,
            dataset_cid,
            nonce,
        )
        raise HTTPException(status_code=401, detail="Invalid or expired signature.")

    logger.info(
        "EIP-712 auth OK for wallet=%s dataset=%s nonce=%d",
        wallet_address,
        dataset_cid,
        nonce,
    )
    return AuthenticatedWallet(
        wallet_address=wallet_address,
        dataset_cid=dataset_cid,
        nonce=nonce,
    )
