import json
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import func, select

from app.core.sync_history import GENERATION_HEADER, HistoryUnavailable
from app.main import app
from app.models import NoteChange, SyncOperation
from app.services import push
from tests.helpers import create_user_headers


def create_operation() -> dict:
    return {
        "operation_id": str(uuid4()),
        "type": "create",
        "note_id": str(uuid4()),
        "title": "Note",
    }


def test_expected_generation_is_required_and_stale_writes_are_unchanged(client, db_session):
    headers = create_user_headers(client)
    generation = client.headers.pop(GENERATION_HEADER)
    operation = create_operation()
    for invalid_headers, code, status in (
        (headers, "sync_generation_required", 428),
        ({**headers, GENERATION_HEADER: "invalid"}, "sync_generation_required", 428),
        ({**headers, GENERATION_HEADER: str(uuid4())}, "sync_generation_mismatch", 409),
    ):
        response = client.post(
            "/api/v1/sync/push", headers=invalid_headers, json={"operations": [operation]}
        )
        assert response.status_code == status
        assert response.json()["detail"]["code"] == code
    snapshot = client.get("/api/v1/sync/bootstrap", headers=headers).json()
    assert snapshot == {"generation": generation, "snapshot_sequence": 0, "notes": []}
    assert db_session.scalar(select(func.count()).select_from(SyncOperation)) == 0


def test_recovery_receipts_are_payload_bound_owner_scoped_and_read_only(client, db_session):
    owner = create_user_headers(client)
    other = create_user_headers(client, "other@example.com")
    operation = create_operation()
    push_response = client.post(
        "/api/v1/sync/push", headers=owner, json={"operations": [operation]}
    )
    assert push_response.status_code == 200
    url = "/api/v1/sync/recovery/receipts"
    found = client.post(url, headers=owner, json={"operations": [operation]})
    assert found.status_code == 200
    assert found.json() == {"receipts": [{**push_response.json()["results"][0], "replayed": True}]}
    assert client.post(url, headers=other, json={"operations": [operation]}).json() == {
        "receipts": []
    }
    modified = {**operation, "title": "Another payload"}
    assert client.post(url, headers=owner, json={"operations": [modified]}).json() == {
        "receipts": []
    }
    assert db_session.scalar(select(func.count()).select_from(NoteChange)) == 1
    assert db_session.scalar(select(func.count()).select_from(SyncOperation)) == 1


@pytest.mark.parametrize(
    "state", ["missing", "sealed", "mismatch", "repeated", "invalid", "duplicate_key"]
)
def test_startup_rejects_unverifiable_history(tmp_path, monkeypatch, state):
    existing = json.loads(app.state.sync_history_file.read_text())
    path = tmp_path / "history.json"
    if state == "sealed":
        existing["active"] = False
    elif state == "mismatch":
        existing["generations"] = [str(uuid4())]
    elif state == "repeated":
        existing["generations"] *= 2
    if state == "duplicate_key":
        path.write_text('{"active": false, ' + json.dumps(existing)[1:])
    elif state != "missing":
        path.write_text("corrupt" if state == "invalid" else json.dumps(existing))
    monkeypatch.setattr(app.state, "sync_history_file", path)
    with pytest.raises(HistoryUnavailable), TestClient(app):
        pytest.fail("unverifiable history allowed startup")


@pytest.mark.parametrize("corruption", ["duplicate_key", "excessive_nesting"])
def test_ledger_corruption_blocks_running_service(client, db_session, corruption):
    headers = create_user_headers(client)
    path = Path(app.state.sync_history_file)
    active = json.loads(path.read_text())
    if corruption == "duplicate_key":
        path.write_text('{"generations": [], ' + json.dumps(active)[1:])
    else:
        path.write_text("[" * 4000 + "]" * 4000)

    assert client.get("/ready").status_code == 503
    response = client.post(
        "/api/v1/sync/push", headers=headers, json={"operations": [create_operation()]}
    )
    assert response.status_code == 503
    assert response.json()["detail"] == {"code": "sync_history_unavailable"}
    assert db_session.scalar(select(func.count()).select_from(NoteChange)) == 0
    assert db_session.scalar(select(func.count()).select_from(SyncOperation)) == 0


def test_push_rechecks_the_witness_between_batch_transactions(client, db_session, monkeypatch):
    headers = create_user_headers(client)
    path = Path(app.state.sync_history_file)
    active = json.loads(path.read_text())
    original = push.process_operation

    def process(*args, **kwargs):
        result = original(*args, **kwargs)
        path.write_text(json.dumps({**active, "active": False}))
        return result

    monkeypatch.setattr(push, "process_operation", process)
    operations = [create_operation(), create_operation()]
    response = client.post("/api/v1/sync/push", headers=headers, json={"operations": operations})
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "sync_history_unavailable"
    assert (
        str(db_session.scalars(select(SyncOperation)).one().operation_id)
        == operations[0]["operation_id"]
    )
    assert db_session.scalar(select(func.count()).select_from(NoteChange)) == 1
