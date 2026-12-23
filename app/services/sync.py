from typing import List, Optional, Tuple
from uuid import UUID

from sqlalchemy import LargeBinary, cast, func, select
from sqlalchemy.orm import Session

from app.models.note import Note
from app.models.note_change import NoteChange
from app.models.user import User
from app.schemas.note import NoteRead
from app.schemas.sync import BootstrapResponse, NoteChangeRead, PullResponse
from app.services.exceptions import (
    BootstrapTooLargeError,
    ExpiredSyncCursorError,
    FutureSyncCursorError,
    InvalidSyncWindowError,
)

BOOTSTRAP_MAX_NOTES = 500
BOOTSTRAP_MAX_BYTES = 5 * 1024 * 1024


def _lock_user_stream(db: Session, owner_id: UUID) -> User:
    """Acquire the read barrier shared by bootstrap and pull operations."""

    statement = (
        select(User)
        .where(User.id == owner_id)
        .with_for_update(read=True)
        .execution_options(populate_existing=True)
    )
    owner = db.scalar(statement)
    if owner is None:
        raise RuntimeError("cannot read a sync stream for a missing user")
    return owner


def _load_active_notes(db: Session, owner_id: UUID) -> List[Note]:
    statement = (
        select(Note)
        .where(Note.owner_id == owner_id, Note.deleted_at.is_(None))
        .order_by(Note.id)
        .limit(BOOTSTRAP_MAX_NOTES + 1)
    )
    return list(db.scalars(statement).all())


def _measure_bootstrap(db: Session, owner_id: UUID) -> Tuple[int, int]:
    if db.get_bind().dialect.name == "postgresql":
        title_bytes = func.octet_length(Note.title)
        content_bytes = func.octet_length(Note.content)
    else:
        title_bytes = func.length(cast(Note.title, LargeBinary))
        content_bytes = func.length(cast(Note.content, LargeBinary))

    statement = select(
        func.count(Note.id),
        func.coalesce(func.sum(title_bytes + content_bytes), 0),
    ).where(Note.owner_id == owner_id, Note.deleted_at.is_(None))
    note_count, text_bytes = db.execute(statement).one()
    return int(note_count), int(text_bytes)


def _load_change_rows(
    db: Session,
    owner_id: UUID,
    *,
    after_sequence: int,
    upper_bound: int,
    limit: int,
) -> List[NoteChange]:
    statement = (
        select(NoteChange)
        .where(
            NoteChange.owner_id == owner_id,
            NoteChange.sequence > after_sequence,
            NoteChange.sequence <= upper_bound,
        )
        .order_by(NoteChange.sequence)
        .limit(limit + 1)
    )
    return list(db.scalars(statement).all())


def bootstrap(db: Session, owner_id: UUID, generation: UUID) -> BootstrapResponse:
    try:
        owner = _lock_user_stream(db, owner_id)
        note_count, text_bytes = _measure_bootstrap(db, owner_id)
        if note_count > BOOTSTRAP_MAX_NOTES or text_bytes > BOOTSTRAP_MAX_BYTES:
            raise BootstrapTooLargeError(BOOTSTRAP_MAX_NOTES, BOOTSTRAP_MAX_BYTES)

        notes = _load_active_notes(db, owner_id)
        response = BootstrapResponse(
            generation=generation,
            snapshot_sequence=owner.sync_sequence,
            notes=[NoteRead.model_validate(note) for note in notes],
        )
        if len(response.model_dump_json().encode("utf-8")) > BOOTSTRAP_MAX_BYTES:
            raise BootstrapTooLargeError(BOOTSTRAP_MAX_NOTES, BOOTSTRAP_MAX_BYTES)

        db.commit()
        return response
    except Exception:
        db.rollback()
        raise


def pull_changes(
    db: Session,
    owner_id: UUID,
    *,
    after_sequence: int,
    limit: int,
    snapshot_sequence: Optional[int],
) -> PullResponse:
    try:
        owner = _lock_user_stream(db, owner_id)
        current_sequence = owner.sync_sequence

        if after_sequence < owner.minimum_valid_cursor:
            raise ExpiredSyncCursorError(
                after_sequence,
                owner.minimum_valid_cursor,
            )
        if after_sequence > current_sequence:
            raise FutureSyncCursorError(
                "after_sequence",
                after_sequence,
                current_sequence,
            )

        upper_bound = current_sequence if snapshot_sequence is None else snapshot_sequence
        if upper_bound > current_sequence:
            raise FutureSyncCursorError(
                "snapshot_sequence",
                upper_bound,
                current_sequence,
            )
        if upper_bound < after_sequence:
            raise InvalidSyncWindowError(after_sequence, upper_bound)

        rows = _load_change_rows(
            db,
            owner_id,
            after_sequence=after_sequence,
            upper_bound=upper_bound,
            limit=limit,
        )
        has_more = len(rows) > limit
        page = rows[:limit]
        next_sequence = page[-1].sequence if page else after_sequence
        response = PullResponse(
            changes=[NoteChangeRead.model_validate(change) for change in page],
            next_sequence=next_sequence,
            snapshot_sequence=upper_bound,
            has_more=has_more,
        )

        db.commit()
        return response
    except Exception:
        db.rollback()
        raise
