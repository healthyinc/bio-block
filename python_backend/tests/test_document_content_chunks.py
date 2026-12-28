"""Deleting or updating a document must also reach its content chunks."""

import os
import sys

import pytest
from eth_account import Account
from eth_account.messages import encode_defunct
from fastapi.testclient import TestClient

sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from main import app, content_collection  # noqa: E402

pytestmark = pytest.mark.usefixtures("simulated_production_detectors")

client = TestClient(app)

# Long enough to be split into more than one chunk.
CONTENT = "\n".join(f"Row {i}: dosage response measured." for i in range(100))


@pytest.fixture
def owner():
    return Account.create()


def _store(owner, title="asthma cohort"):
    response = client.post(
        "/store",
        json={
            "summary": "aggregate outcomes",
            "dataset_title": title,
            "cid": "test-cid-chunks",
            "metadata": {"owner_address": owner.address, "disease_tags": "asthma"},
            "extracted_content": CONTENT,
        },
    )
    assert response.status_code == 200
    return response.json()["doc_id"]


def _signed(owner, action, doc_id):
    message = f"{action} {doc_id}"
    signature = owner.sign_message(encode_defunct(text=message)).signature
    return {
        "owner_address": owner.address,
        "signature": "0x" + bytes(signature).hex(),
        "message": message,
    }


def _chunks(doc_id):
    return content_collection.get(where={"parent_doc_id": doc_id})


def test_delete_removes_only_the_chunks_of_that_document(owner):
    deleted_id = _store(owner)
    kept_id = _store(owner)
    kept_before = _chunks(kept_id)["ids"]
    assert len(_chunks(deleted_id)["ids"]) > 1

    response = client.request(
        "DELETE",
        f"/documents/{deleted_id}",
        json=_signed(owner, "delete", deleted_id),
    )

    assert response.status_code == 200
    assert _chunks(deleted_id)["ids"] == []
    assert _chunks(kept_id)["ids"] == kept_before


def test_delete_by_another_wallet_keeps_the_chunks(owner):
    doc_id = _store(owner)
    before = _chunks(doc_id)["ids"]

    response = client.request(
        "DELETE",
        f"/documents/{doc_id}",
        json=_signed(Account.create(), "delete", doc_id),
    )

    assert response.status_code == 403
    assert _chunks(doc_id)["ids"] == before


def test_update_refreshes_chunk_metadata_and_keeps_the_text(owner):
    doc_id = _store(owner)
    before = _chunks(doc_id)

    response = client.put(
        f"/documents/{doc_id}",
        json={
            "dataset_title": "diabetes cohort",
            "metadata": {"disease_tags": "diabetes"},
            **_signed(owner, "update", doc_id),
        },
    )

    assert response.status_code == 200
    after = _chunks(doc_id)
    assert after["ids"] == before["ids"]
    assert after["documents"] == before["documents"]
    for old, new in zip(before["metadatas"], after["metadatas"]):
        assert new == {
            **old,
            "dataset_title": "diabetes cohort",
            "disease_tags": "diabetes",
        }
