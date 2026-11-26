from threading import Event, Thread

import pytest
from sqlalchemy import func, select

from app.core.security import hash_password
from app.models.note import Note
from app.models.note_change import CHANGE_CREATED, NoteChange
from app.models.user import User
from app.schemas.note import NoteCreate
from app.services import notes as note_service
from app.services.change_tracking import append_note_change, next_sync_sequence
from tests.conftest import TestingSessionLocal, test_engine


@pytest.mark.postgresql
def test_same_user_changes_wait_for_prior_transaction_commit(db_session) -> None:
    if test_engine.dialect.name != "postgresql":
        pytest.skip("PostgreSQL row-lock behavior requires TEST_DATABASE_URL")

    user = User(
        email="locking@example.com",
        password_hash=hash_password("a secure password"),
    )
    db_session.add(user)
    db_session.commit()
    owner_id = user.id

    first_session = TestingSessionLocal()
    second_started = Event()
    second_finished = Event()
    second_result = []
    second_errors = []

    first_sequence = next_sync_sequence(first_session, owner_id)
    first_note = Note(owner_id=owner_id, title="First", content="")
    first_session.add(first_note)
    first_session.flush()
    append_note_change(
        first_session,
        owner_id=owner_id,
        sequence=first_sequence,
        note_id=first_note.id,
        note_version=first_note.version,
        change_type=CHANGE_CREATED,
        changed_at=first_note.updated_at,
    )

    def write_second_note() -> None:
        second_session = TestingSessionLocal()
        try:
            second_started.set()
            second_note = note_service.create_note(
                second_session,
                owner_id,
                NoteCreate(title="Second"),
            )
            second_result.append(second_note.id)
        except Exception as exc:  # pragma: no cover - diagnostic capture for thread failures
            second_errors.append(exc)
        finally:
            second_session.close()
            second_finished.set()

    thread = Thread(target=write_second_note, daemon=True)
    thread.start()
    blocked_while_first_uncommitted = False
    second_completed_after_commit = False
    try:
        assert second_started.wait(timeout=2)
        observer = TestingSessionLocal()
        try:
            assert observer.scalar(select(func.count()).select_from(NoteChange)) == 0
        finally:
            observer.close()
        blocked_while_first_uncommitted = not second_finished.wait(timeout=0.25)

        first_session.commit()
        second_completed_after_commit = second_finished.wait(timeout=5)
    finally:
        if first_session.in_transaction():
            first_session.rollback()
        first_session.close()
        thread.join(timeout=5)

    assert blocked_while_first_uncommitted
    assert second_completed_after_commit
    assert not thread.is_alive()
    assert second_errors == []
    assert len(second_result) == 1
    db_session.expire_all()
    changes = list(
        db_session.scalars(
            select(NoteChange).where(NoteChange.owner_id == owner_id).order_by(NoteChange.sequence)
        )
    )
    assert [change.sequence for change in changes] == [1, 2]
    assert [change.note_id for change in changes] == [first_note.id, second_result[0]]
    assert db_session.get(User, owner_id).sync_sequence == 2


@pytest.mark.postgresql
def test_waiting_change_reuses_sequence_after_prior_transaction_rolls_back(db_session) -> None:
    if test_engine.dialect.name != "postgresql":
        pytest.skip("PostgreSQL row-lock behavior requires TEST_DATABASE_URL")

    user = User(
        email="rollback-locking@example.com",
        password_hash=hash_password("a secure password"),
    )
    db_session.add(user)
    db_session.commit()
    owner_id = user.id

    first_session = TestingSessionLocal()
    assert next_sync_sequence(first_session, owner_id) == 1

    second_started = Event()
    second_finished = Event()
    second_result = []
    second_errors = []

    def write_waiting_note() -> None:
        second_session = TestingSessionLocal()
        try:
            second_started.set()
            second_note = note_service.create_note(
                second_session,
                owner_id,
                NoteCreate(title="After rollback"),
            )
            second_result.append(second_note.id)
        except Exception as exc:  # pragma: no cover - diagnostic capture for thread failures
            second_errors.append(exc)
        finally:
            second_session.close()
            second_finished.set()

    thread = Thread(target=write_waiting_note, daemon=True)
    thread.start()
    blocked_while_first_uncommitted = False
    second_completed_after_rollback = False
    try:
        assert second_started.wait(timeout=2)
        blocked_while_first_uncommitted = not second_finished.wait(timeout=0.25)

        first_session.rollback()
        second_completed_after_rollback = second_finished.wait(timeout=5)
    finally:
        if first_session.in_transaction():
            first_session.rollback()
        first_session.close()
        thread.join(timeout=5)

    assert blocked_while_first_uncommitted
    assert second_completed_after_rollback
    assert not thread.is_alive()
    assert second_errors == []
    assert len(second_result) == 1
    db_session.expire_all()
    changes = list(
        db_session.scalars(
            select(NoteChange).where(NoteChange.owner_id == owner_id).order_by(NoteChange.sequence)
        )
    )
    assert [(change.sequence, change.note_id) for change in changes] == [(1, second_result[0])]
    assert db_session.get(User, owner_id).sync_sequence == 1
