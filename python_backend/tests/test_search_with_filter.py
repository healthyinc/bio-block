import os
import sys

import pytest
from fastapi.testclient import TestClient

sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from main import app, metadata_collection  # noqa: E402

client = TestClient(app)

DOC_IDS = ["swf-doc-female", "swf-doc-male"]


@pytest.fixture
def stored_docs():
    metadata_collection.add(
        ids=DOC_IDS,
        documents=["diabetes cohort", "diabetes cohort"],
        metadatas=[
            {"cid": "swf-1", "dataType": "SearchWithFilterTest", "gender": "Female"},
            {"cid": "swf-2", "dataType": "SearchWithFilterTest", "gender": "Male"},
        ],
    )
    yield
    metadata_collection.delete(ids=DOC_IDS)


def _search_with_filter(filters):
    return client.post(
        "/search_with_filter",
        json={"query": "diabetes", "filters": filters, "n_results": 100},
    )


@pytest.mark.parametrize(
    "payload",
    [
        {"query": ""},
        {"filters": {"dataType": "Institution"}},
        {"query": "diabetes", "n_results": 0},
        {"query": "diabetes", "n_results": -3},
        {"query": "diabetes", "n_results": 101},
        {"query": "diabetes", "n_results": "ten"},
        {"query": "diabetes", "filters": "Institution"},
    ],
)
def test_search_with_filter_rejects_invalid_requests(payload):
    response = client.post("/search_with_filter", json=payload)

    assert response.status_code == 422


def test_search_with_filter_combines_two_filters(stored_docs):
    response = _search_with_filter(
        {"dataType": "SearchWithFilterTest", "gender": "Female"}
    )

    assert response.status_code == 200
    assert [r["id"] for r in response.json()["results"]] == ["swf-doc-female"]


def test_search_with_filter_ignores_a_blank_filter_value(stored_docs):
    response = _search_with_filter({"dataType": "SearchWithFilterTest", "gender": ""})

    assert response.status_code == 200
    assert sorted(r["id"] for r in response.json()["results"]) == DOC_IDS


def test_search_with_filter_with_only_blank_filters_searches_everything(stored_docs):
    response = _search_with_filter({"dataType": "", "gender": ""})

    assert response.status_code == 200
    assert len(response.json()["results"]) >= len(DOC_IDS)
