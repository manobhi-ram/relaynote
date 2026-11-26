from threading import Event, Thread

import pytest
from sqlalchemy import select

from app.models.user import User
from app.schemas.note import NoteCreate
from app.services import notes as note_service
from app.services import sync as sync_service
from tests.conftest import TestingSessionLocal, test_engine
from tests.helpers import create_note, create_user_headers


@pytest.mark.postgresql
def test_bootstrap_blocks_writer_and_returns_state_before_its_commit(
    client,
    db_session,
    monkeypatch,
) -> None:
    if test_engine.dialect.name != "postgresql":
        pytest.skip("PostgreSQL snapshot locking requires TEST_DATABASE_URL")

    headers = create_user_headers(client, "snapshot@example.com")
    initial = create_note(client, headers, title="Before concurrent write")
    owner = db_session.scalar(select(User).where(User.email == "snapshot@example.com"))
    owner_id = owner.id

    snapshot_lock_acquired = Event()
    writer_started = Event()
    writer_finished = Event()
    writer_results = []
    writer_errors = []
    writer_blocked = []
    real_load_active_notes = sync_service._load_active_notes

    def load_notes_while_writer_waits(db, requested_owner_id):
        snapshot_lock_acquired.set()
        assert writer_started.wait(timeout=2)
        writer_blocked.append(not writer_finished.wait(timeout=0.25))
        return real_load_active_notes(db, requested_owner_id)

    monkeypatch.setattr(sync_service, "_load_active_notes", load_notes_while_writer_waits)

    def write_concurrent_note() -> None:
        writer_session = TestingSessionLocal()
        try:
            assert snapshot_lock_acquired.wait(timeout=2)
            writer_started.set()
            created = note_service.create_note(
                writer_session,
                owner_id,
                NoteCreate(title="After snapshot"),
            )
            writer_results.append(created.id)
        except Exception as exc:  # pragma: no cover - diagnostic capture for thread failures
            writer_errors.append(exc)
        finally:
            writer_session.close()
            writer_finished.set()

    thread = Thread(target=write_concurrent_note, daemon=True)
    thread.start()
    try:
        response = client.get("/api/v1/sync/bootstrap", headers=headers)
        assert writer_finished.wait(timeout=5)
    finally:
        thread.join(timeout=5)

    assert response.status_code == 200
    assert writer_blocked == [True]
    assert not thread.is_alive()
    assert writer_errors == []
    assert len(writer_results) == 1
    assert response.json()["snapshot_sequence"] == 1
    assert [note["id"] for note in response.json()["notes"]] == [initial["id"]]

    later_changes = client.get(
        "/api/v1/sync/changes?after_sequence=1",
        headers=headers,
    ).json()
    assert later_changes["snapshot_sequence"] == 2
    assert later_changes["next_sequence"] == 2
    assert [change["note_id"] for change in later_changes["changes"]] == [str(writer_results[0])]


@pytest.mark.postgresql
def test_pull_pinned_window_defers_a_concurrent_writer_without_missing_it(
    client,
    db_session,
    monkeypatch,
) -> None:
    if test_engine.dialect.name != "postgresql":
        pytest.skip("PostgreSQL pull locking requires TEST_DATABASE_URL")

    headers = create_user_headers(client, "pull-snapshot@example.com")
    initial_ids = [
        create_note(client, headers, title=f"Initial {index}")["id"] for index in range(3)
    ]
    owner = db_session.scalar(select(User).where(User.email == "pull-snapshot@example.com"))
    owner_id = owner.id

    pull_lock_acquired = Event()
    writer_started = Event()
    writer_finished = Event()
    writer_results = []
    writer_errors = []
    writer_blocked = []
    real_load_change_rows = sync_service._load_change_rows

    def load_changes_while_writer_waits(
        db,
        requested_owner_id,
        *,
        after_sequence,
        upper_bound,
        limit,
    ):
        pull_lock_acquired.set()
        assert writer_started.wait(timeout=2)
        writer_blocked.append(not writer_finished.wait(timeout=0.25))
        return real_load_change_rows(
            db,
            requested_owner_id,
            after_sequence=after_sequence,
            upper_bound=upper_bound,
            limit=limit,
        )

    def write_concurrent_note() -> None:
        writer_session = TestingSessionLocal()
        try:
            assert pull_lock_acquired.wait(timeout=2)
            writer_started.set()
            created = note_service.create_note(
                writer_session,
                owner_id,
                NoteCreate(title="Committed after pinned pull window"),
            )
            writer_results.append(created.id)
        except Exception as exc:  # pragma: no cover - diagnostic capture for thread failures
            writer_errors.append(exc)
        finally:
            writer_session.close()
            writer_finished.set()

    thread = Thread(target=write_concurrent_note, daemon=True)
    with monkeypatch.context() as pull_patch:
        pull_patch.setattr(sync_service, "_load_change_rows", load_changes_while_writer_waits)
        thread.start()
        try:
            first_page_response = client.get(
                "/api/v1/sync/changes?after_sequence=0&limit=1",
                headers=headers,
            )
            assert writer_finished.wait(timeout=5)
        finally:
            thread.join(timeout=5)

    assert first_page_response.status_code == 200
    first_page = first_page_response.json()
    assert writer_blocked == [True]
    assert not thread.is_alive()
    assert writer_errors == []
    assert len(writer_results) == 1
    assert first_page["snapshot_sequence"] == 3
    assert first_page["next_sequence"] == 1
    assert first_page["has_more"] is True
    assert [change["note_id"] for change in first_page["changes"]] == initial_ids[:1]

    pinned_remainder = client.get(
        "/api/v1/sync/changes?after_sequence=1&limit=100&snapshot_sequence=3",
        headers=headers,
    )
    assert pinned_remainder.status_code == 200
    pinned_body = pinned_remainder.json()
    pinned_changes = first_page["changes"] + pinned_body["changes"]
    assert [change["sequence"] for change in pinned_changes] == [1, 2, 3]
    assert [change["note_id"] for change in pinned_changes] == initial_ids
    assert pinned_body["next_sequence"] == 3
    assert pinned_body["snapshot_sequence"] == 3
    assert pinned_body["has_more"] is False
    assert str(writer_results[0]) not in {change["note_id"] for change in pinned_changes}

    next_round = client.get(
        "/api/v1/sync/changes?after_sequence=3&limit=100",
        headers=headers,
    )
    assert next_round.status_code == 200
    next_body = next_round.json()
    assert next_body["snapshot_sequence"] == 4
    assert next_body["next_sequence"] == 4
    assert [change["sequence"] for change in next_body["changes"]] == [4]
    assert [change["note_id"] for change in next_body["changes"]] == [str(writer_results[0])]
