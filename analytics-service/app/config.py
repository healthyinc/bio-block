"""Centralized configuration for the Bio-Block Analytics API.

Loads environment variables with sensible defaults for local development.
"""

from __future__ import annotations

import os
import logging

from dotenv import load_dotenv

load_dotenv()  

logger = logging.getLogger(__name__)


def _get(key: str, default: str = "") -> str:
    return os.environ.get(key, default)


JS_BACKEND_URL: str = _get("JS_BACKEND_URL", "http://127.0.0.1:3001")

SEPOLIA_RPC_URL: str = _get("SEPOLIA_RPC_URL", "")
ANALYTICS_PRIVATE_KEY: str = _get("ANALYTICS_PRIVATE_KEY", "")
ANALYTICS_REGISTRY_ADDRESS: str = _get(
    "ANALYTICS_REGISTRY_ADDRESS",
    "0x8D7eE1371509CA824ad85f146dFBE0875Dd60610",
)

PINATA_GATEWAY_URL: str = _get(
    "PINATA_GATEWAY_URL", "https://gateway.pinata.cloud/ipfs"
)

# ── EIP-712 signature verification ─────────────────────────────────────
# Chain the signatures are bound to (Sepolia by default).
CHAIN_ID: int = int(_get("CHAIN_ID", "11155111"))

# DocumentStorage contract used as verifyingContract and for hasPurchased().
DOCUMENT_STORAGE_ADDRESS: str = _get(
    "DOCUMENT_STORAGE_ADDRESS",
    "0xd58de64aac08d5412b8020c7c61b215fec0c9644",
)

# How long a signature stays valid, and how far in the future a timestamp may be.
SIGNATURE_EXPIRY_SECONDS: int = 300
MAX_CLOCK_SKEW_SECONDS: int = 30
