"""Test helper: a client that sets request_hash the way the real browser client does."""

import hashlib


class HashingClient:
    """Wraps httpx.AsyncClient.

    Before each POST that uploads a file, request_hash is replaced with the
    SHA-256 of that file, which is exactly what a real client signs.
    Tests that need a wrong hash use a plain AsyncClient instead.
    """

    def __init__(self, inner):
        self._inner = inner

    async def post(self, url, *, data=None, files=None, **kwargs):
        if data is not None and files and "file" in files and "request_hash" in data:
            file_bytes = files["file"][1]
            data = {**data, "request_hash": hashlib.sha256(file_bytes).hexdigest()}
        return await self._inner.post(url, data=data, files=files, **kwargs)

    def __getattr__(self, name):
        # get(), put(), etc. go straight to the real client
        return getattr(self._inner, name)
