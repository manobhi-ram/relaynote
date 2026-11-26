from datetime import datetime
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models.note_change import NoteChange
from app.models.user import User


def lock_user_change_stream(db: Session, owner_id: UUID) -> User:
    """Take the per-user write lock shared by every note mutation path."""
    statement = (
        select(User)
        .where(User.id == owner_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    owner = db.scalar(statement)
    if owner is None:
        raise RuntimeError("cannot lock a sync stream for a missing user")
    return owner


def next_sync_sequence(db: Session, owner_id: UUID) -> int:
    """Lock one user's change stream and allocate its next transactional sequence."""

    owner = lock_user_change_stream(db, owner_id)

    owner.sync_sequence += 1
    db.flush()
    return owner.sync_sequence


def append_note_change(
    db: Session,
    *,
    owner_id: UUID,
    sequence: int,
    note_id: UUID,
    note_version: int,
    change_type: str,
    changed_at: datetime,
) -> NoteChange:
    """Append change metadata without committing the caller's transaction."""

    change = NoteChange(
        owner_id=owner_id,
        sequence=sequence,
        note_id=note_id,
        note_version=note_version,
        change_type=change_type,
        changed_at=changed_at,
    )
    db.add(change)
    db.flush()
    return change
