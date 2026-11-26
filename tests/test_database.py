from uuid import uuid4

import pytest
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from app.core.security import hash_password
from app.models.note import Note
from app.models.note_change import NoteChange
from app.models.sync_operation import SyncOperation
from app.models.user import User


def test_database_rejects_orphan_note(db_session) -> None:
    db_session.add(
        Note(
            owner_id=uuid4(),
            title="Orphan",
            content="Must not persist",
        )
    )

    with pytest.raises(IntegrityError):
        db_session.commit()
    db_session.rollback()


def test_database_enforces_positive_note_version(db_session) -> None:
    user = User(email="person@example.com", password_hash=hash_password("a secure password"))
    db_session.add(user)
    db_session.flush()
    db_session.add(Note(owner_id=user.id, title="Invalid", content="", version=0))

    with pytest.raises(IntegrityError):
        db_session.commit()
    db_session.rollback()


def test_database_rejects_change_log_owner_mismatch(db_session) -> None:
    alice = User(email="alice@example.com", password_hash=hash_password("a secure password"))
    bob = User(email="bob@example.com", password_hash=hash_password("a secure password"))
    note = Note(owner=alice, title="Alice only", content="")
    db_session.add_all([alice, bob, note])
    db_session.flush()
    bob.sync_sequence = 1
    db_session.add(
        NoteChange(
            owner_id=bob.id,
            sequence=1,
            note_id=note.id,
            note_version=1,
            change_type="created",
            changed_at=note.updated_at,
        )
    )

    with pytest.raises(IntegrityError):
        db_session.commit()
    db_session.rollback()


def test_deleting_user_cascades_to_notes(db_session) -> None:
    user = User(email="person@example.com", password_hash=hash_password("a secure password"))
    note = Note(owner=user, title="Temporary", content="")
    db_session.add_all([user, note])
    db_session.flush()
    user.sync_sequence = 1
    db_session.add(
        NoteChange(
            owner_id=user.id,
            sequence=1,
            note_id=note.id,
            note_version=1,
            change_type="created",
            changed_at=note.updated_at,
        )
    )
    operation_id = uuid4()
    db_session.add(
        SyncOperation(
            owner_id=user.id,
            operation_id=operation_id,
            request_fingerprint="a" * 64,
            operation_type="create",
            note_id=note.id,
            outcome="applied",
            note_version=1,
            sync_sequence=1,
        )
    )
    db_session.commit()
    note_id = note.id

    db_session.delete(user)
    db_session.commit()

    assert db_session.scalar(select(Note).where(Note.id == note_id)) is None
    assert db_session.scalar(select(NoteChange).where(NoteChange.note_id == note_id)) is None
    assert (
        db_session.scalar(select(SyncOperation).where(SyncOperation.operation_id == operation_id))
        is None
    )


def test_sync_operation_idempotency_key_is_unique_per_owner(db_session) -> None:
    alice = User(email="alice-ops@example.com", password_hash=hash_password("a secure password"))
    bob = User(email="bob-ops@example.com", password_hash=hash_password("a secure password"))
    db_session.add_all([alice, bob])
    db_session.flush()
    shared_operation_id = uuid4()

    for owner in (alice, bob):
        db_session.add(
            SyncOperation(
                owner_id=owner.id,
                operation_id=shared_operation_id,
                request_fingerprint="b" * 64,
                operation_type="update",
                note_id=uuid4(),
                outcome="not_found",
            )
        )
    db_session.commit()

    assert (
        len(
            list(
                db_session.scalars(
                    select(SyncOperation).where(SyncOperation.operation_id == shared_operation_id)
                )
            )
        )
        == 2
    )

    db_session.add(
        SyncOperation(
            owner_id=alice.id,
            operation_id=shared_operation_id,
            request_fingerprint="c" * 64,
            operation_type="delete",
            note_id=uuid4(),
            outcome="not_found",
        )
    )
    with pytest.raises(IntegrityError):
        db_session.commit()
    db_session.rollback()


@pytest.mark.parametrize(
    "values",
    [
        {"operation_type": "merge", "outcome": "not_found"},
        {"operation_type": "create", "outcome": "unknown"},
        {"operation_type": "create", "outcome": "applied"},
        {"operation_type": "update", "outcome": "conflict"},
        {
            "operation_type": "delete",
            "outcome": "not_found",
            "note_version": 1,
        },
    ],
)
def test_database_rejects_invalid_sync_operation_outcome_fields(db_session, values) -> None:
    user = User(
        email=f"invalid-op-{uuid4()}@example.com",
        password_hash=hash_password("a secure password"),
    )
    db_session.add(user)
    db_session.flush()
    db_session.add(
        SyncOperation(
            owner_id=user.id,
            operation_id=uuid4(),
            request_fingerprint="d" * 64,
            note_id=uuid4(),
            **values,
        )
    )

    with pytest.raises(IntegrityError):
        db_session.commit()
    db_session.rollback()


@pytest.mark.parametrize(
    ("sync_sequence", "minimum_valid_cursor"),
    [(0, -1), (1, 2)],
)
def test_database_rejects_invalid_minimum_valid_cursor(
    db_session,
    sync_sequence: int,
    minimum_valid_cursor: int,
) -> None:
    db_session.add(
        User(
            email=f"invalid-cursor-{uuid4()}@example.com",
            password_hash=hash_password("a secure password"),
            sync_sequence=sync_sequence,
            minimum_valid_cursor=minimum_valid_cursor,
        )
    )

    with pytest.raises(IntegrityError):
        db_session.commit()
    db_session.rollback()
