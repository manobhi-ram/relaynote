from uuid import uuid4

import pytest
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from app.core.security import hash_password
from app.models.note import Note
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


def test_deleting_user_cascades_to_notes(db_session) -> None:
    user = User(email="person@example.com", password_hash=hash_password("a secure password"))
    note = Note(owner=user, title="Temporary", content="")
    db_session.add_all([user, note])
    db_session.commit()
    note_id = note.id

    db_session.delete(user)
    db_session.commit()

    assert db_session.scalar(select(Note).where(Note.id == note_id)) is None
