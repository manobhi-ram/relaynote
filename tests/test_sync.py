from sqlalchemy import select

from app.models.note import Note
from app.models.user import User
from app.services import sync as sync_service
from tests.helpers import create_note, create_user_headers


def test_sync_endpoints_require_authentication(client) -> None:
    assert client.get("/api/v1/sync/bootstrap").status_code == 401
    assert client.get("/api/v1/sync/changes?after_sequence=0").status_code == 401


def test_bootstrap_returns_one_owner_scoped_snapshot_with_pre_phase_notes(
    client,
    db_session,
) -> None:
    alice_headers = create_user_headers(client, "alice@example.com")
    bob_headers = create_user_headers(client, "bob@example.com")
    alice = db_session.scalar(select(User).where(User.email == "alice@example.com"))

    pre_phase_note = Note(
        owner_id=alice.id,
        title="Before change tracking",
        content="Must be present in the full snapshot",
    )
    db_session.add(pre_phase_note)
    db_session.commit()

    active = create_note(client, alice_headers, title="Active", content="Current state")
    deleted = create_note(client, alice_headers, title="Deleted")
    assert client.delete(f"/api/v1/notes/{deleted['id']}", headers=alice_headers).status_code == 204
    create_note(client, bob_headers, title="Bob only")

    response = client.get("/api/v1/sync/bootstrap", headers=alice_headers)

    assert response.status_code == 200
    body = response.json()
    assert body["snapshot_sequence"] == 3
    notes_by_id = {note["id"]: note for note in body["notes"]}
    assert set(notes_by_id) == {str(pre_phase_note.id), active["id"]}
    assert notes_by_id[str(pre_phase_note.id)]["title"] == "Before change tracking"
    assert notes_by_id[active["id"]]["version"] == 1
    assert set(notes_by_id[active["id"]]) == {
        "id",
        "title",
        "content",
        "version",
        "created_at",
        "updated_at",
    }

    empty_after_bootstrap = client.get(
        "/api/v1/sync/changes?after_sequence=3",
        headers=alice_headers,
    )
    assert empty_after_bootstrap.json() == {
        "changes": [],
        "next_sequence": 3,
        "snapshot_sequence": 3,
        "has_more": False,
    }


def test_bootstrap_rejects_snapshots_over_the_note_or_byte_limit(
    client,
    monkeypatch,
) -> None:
    headers = create_user_headers(client)
    create_note(client, headers, title="One")
    create_note(client, headers, title="Two")

    monkeypatch.setattr(sync_service, "BOOTSTRAP_MAX_NOTES", 1)
    too_many = client.get("/api/v1/sync/bootstrap", headers=headers)
    assert too_many.status_code == 413
    assert too_many.json()["detail"]["code"] == "bootstrap_too_large"
    assert too_many.json()["detail"]["max_notes"] == 1

    monkeypatch.setattr(sync_service, "BOOTSTRAP_MAX_NOTES", 500)
    monkeypatch.setattr(sync_service, "BOOTSTRAP_MAX_BYTES", 1)
    too_large = client.get("/api/v1/sync/bootstrap", headers=headers)
    assert too_large.status_code == 413
    assert too_large.json()["detail"]["max_bytes"] == 1


def test_pull_returns_ordered_metadata_and_deletion_tombstone(client) -> None:
    headers = create_user_headers(client)
    note = create_note(client, headers, title="Version one", content="One")
    note_url = f"/api/v1/notes/{note['id']}"

    first_update = client.patch(
        note_url,
        headers=headers,
        json={"version": 1, "content": "Two"},
    )
    second_update = client.patch(
        note_url,
        headers=headers,
        json={"version": 2, "title": "Version three"},
    )
    deleted = client.delete(note_url, headers=headers)
    response = client.get(
        "/api/v1/sync/changes?after_sequence=0&limit=100",
        headers=headers,
    )

    assert first_update.status_code == 200
    assert second_update.status_code == 200
    assert deleted.status_code == 204
    assert response.status_code == 200
    body = response.json()
    assert body["snapshot_sequence"] == 4
    assert body["next_sequence"] == 4
    assert body["has_more"] is False
    assert [change["sequence"] for change in body["changes"]] == [1, 2, 3, 4]
    assert [change["note_version"] for change in body["changes"]] == [1, 2, 3, 4]
    assert [change["change_type"] for change in body["changes"]] == [
        "created",
        "updated",
        "updated",
        "deleted",
    ]
    assert {change["note_id"] for change in body["changes"]} == {note["id"]}
    assert all("title" not in change and "content" not in change for change in body["changes"])
    assert body["changes"][-1]["changed_at"]
    assert client.get(note_url, headers=headers).status_code == 404


def test_pull_uses_exact_exclusive_boundaries_and_a_pinned_snapshot(client) -> None:
    headers = create_user_headers(client)
    created_ids = [create_note(client, headers, title=f"Note {index}")["id"] for index in range(5)]

    first_page = client.get(
        "/api/v1/sync/changes?after_sequence=0&limit=2",
        headers=headers,
    ).json()
    assert first_page["snapshot_sequence"] == 5
    assert [change["sequence"] for change in first_page["changes"]] == [1, 2]
    assert first_page["next_sequence"] == 2
    assert first_page["has_more"] is True

    sixth = create_note(client, headers, title="Committed between pages")

    second_page = client.get(
        "/api/v1/sync/changes?after_sequence=2&limit=2&snapshot_sequence=5",
        headers=headers,
    ).json()
    final_page = client.get(
        "/api/v1/sync/changes?after_sequence=4&limit=2&snapshot_sequence=5",
        headers=headers,
    ).json()

    drained = first_page["changes"] + second_page["changes"] + final_page["changes"]
    assert [change["sequence"] for change in drained] == [1, 2, 3, 4, 5]
    assert [change["note_id"] for change in drained] == created_ids
    assert second_page["has_more"] is True
    assert final_page["has_more"] is False
    assert final_page["next_sequence"] == 5
    assert all(change["note_id"] != sixth["id"] for change in drained)

    next_round = client.get(
        "/api/v1/sync/changes?after_sequence=5&limit=2",
        headers=headers,
    ).json()
    assert next_round["snapshot_sequence"] == 6
    assert next_round["next_sequence"] == 6
    assert [change["sequence"] for change in next_round["changes"]] == [6]
    assert next_round["changes"][0]["note_id"] == sixth["id"]


def test_pull_validates_empty_invalid_and_future_cursors(client) -> None:
    headers = create_user_headers(client)

    empty = client.get(
        "/api/v1/sync/changes?after_sequence=0",
        headers=headers,
    )
    assert empty.status_code == 200
    assert empty.json() == {
        "changes": [],
        "next_sequence": 0,
        "snapshot_sequence": 0,
        "has_more": False,
    }

    assert client.get("/api/v1/sync/changes", headers=headers).status_code == 422
    assert client.get("/api/v1/sync/changes?after_sequence=-1", headers=headers).status_code == 422
    assert (
        client.get("/api/v1/sync/changes?after_sequence=0&limit=0", headers=headers).status_code
        == 422
    )
    assert (
        client.get("/api/v1/sync/changes?after_sequence=0&limit=101", headers=headers).status_code
        == 422
    )

    future = client.get(
        "/api/v1/sync/changes?after_sequence=1",
        headers=headers,
    )
    future_snapshot = client.get(
        "/api/v1/sync/changes?after_sequence=0&snapshot_sequence=1",
        headers=headers,
    )
    assert future.status_code == 409
    assert future.json()["detail"]["field"] == "after_sequence"
    assert future_snapshot.status_code == 409
    assert future_snapshot.json()["detail"]["field"] == "snapshot_sequence"

    create_note(client, headers, title="One")
    create_note(client, headers, title="Two")
    reversed_window = client.get(
        "/api/v1/sync/changes?after_sequence=2&snapshot_sequence=1",
        headers=headers,
    )
    assert reversed_window.status_code == 422
    assert reversed_window.json()["detail"]["code"] == "invalid_sync_window"


def test_bootstrap_and_pull_never_return_another_users_data(client) -> None:
    alice_headers = create_user_headers(client, "alice@example.com")
    bob_headers = create_user_headers(client, "bob@example.com")
    alice_note = create_note(client, alice_headers, title="Alice private")
    bob_note = create_note(client, bob_headers, title="Bob private")

    alice_bootstrap = client.get("/api/v1/sync/bootstrap", headers=alice_headers).json()
    alice_pull = client.get(
        "/api/v1/sync/changes?after_sequence=0",
        headers=alice_headers,
    ).json()

    assert [note["id"] for note in alice_bootstrap["notes"]] == [alice_note["id"]]
    assert [change["note_id"] for change in alice_pull["changes"]] == [alice_note["id"]]
    assert bob_note["id"] not in str(alice_bootstrap)
    assert bob_note["id"] not in str(alice_pull)
    assert alice_bootstrap["snapshot_sequence"] == 1
    assert alice_pull["snapshot_sequence"] == 1


def test_pull_rejects_expired_cursor_but_bootstrap_and_floor_cursor_remain_valid(
    client,
    db_session,
) -> None:
    headers = create_user_headers(client, "retention@example.com")
    create_note(client, headers, title="One")
    create_note(client, headers, title="Two")
    third = create_note(client, headers, title="Three")
    owner = db_session.scalar(select(User).where(User.email == "retention@example.com"))
    owner.minimum_valid_cursor = 2
    db_session.commit()

    expired = client.get(
        "/api/v1/sync/changes?after_sequence=1",
        headers=headers,
    )
    assert expired.status_code == 410
    assert expired.json() == {
        "detail": {
            "code": "sync_cursor_expired",
            "message": "The synchronization cursor is older than retained history",
            "provided": 1,
            "minimum_valid_cursor": 2,
            "bootstrap_required": True,
        }
    }

    at_floor = client.get(
        "/api/v1/sync/changes?after_sequence=2",
        headers=headers,
    )
    assert at_floor.status_code == 200
    assert [change["sequence"] for change in at_floor.json()["changes"]] == [3]
    assert [change["note_id"] for change in at_floor.json()["changes"]] == [third["id"]]

    bootstrap = client.get("/api/v1/sync/bootstrap", headers=headers)
    assert bootstrap.status_code == 200
    assert bootstrap.json()["snapshot_sequence"] == 3
    assert len(bootstrap.json()["notes"]) == 3


def test_minimum_valid_cursor_is_user_scoped(client, db_session) -> None:
    alice_headers = create_user_headers(client, "alice-retention@example.com")
    bob_headers = create_user_headers(client, "bob-retention@example.com")
    create_note(client, alice_headers, title="Alice one")
    create_note(client, alice_headers, title="Alice two")
    bob_note = create_note(client, bob_headers, title="Bob one")
    users = {
        user.email: user
        for user in db_session.scalars(
            select(User).where(
                User.email.in_(["alice-retention@example.com", "bob-retention@example.com"])
            )
        )
    }
    users["alice-retention@example.com"].minimum_valid_cursor = 1
    db_session.commit()

    alice_expired = client.get(
        "/api/v1/sync/changes?after_sequence=0",
        headers=alice_headers,
    )
    bob_pull = client.get(
        "/api/v1/sync/changes?after_sequence=0",
        headers=bob_headers,
    )

    assert alice_expired.status_code == 410
    assert bob_pull.status_code == 200
    assert [change["note_id"] for change in bob_pull.json()["changes"]] == [bob_note["id"]]
