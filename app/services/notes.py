from typing import List
from uuid import UUID

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.db.base import utc_now
from app.models.note import Note
from app.models.note_change import CHANGE_CREATED, CHANGE_DELETED, CHANGE_UPDATED
from app.schemas.note import NoteCreate, NoteUpdate
from app.services.change_tracking import append_note_change, next_sync_sequence
from app.services.exceptions import NoteNotFoundError, NoteVersionConflictError


def create_note(db: Session, owner_id: UUID, payload: NoteCreate) -> Note:
    try:
        sequence = next_sync_sequence(db, owner_id)
        note = Note(owner_id=owner_id, title=payload.title, content=payload.content)
        db.add(note)
        db.flush()
        append_note_change(
            db,
            owner_id=owner_id,
            sequence=sequence,
            note_id=note.id,
            note_version=note.version,
            change_type=CHANGE_CREATED,
            changed_at=note.updated_at,
        )
        db.commit()
        return note
    except Exception:
        db.rollback()
        raise


def list_notes(db: Session, owner_id: UUID, offset: int, limit: int) -> List[Note]:
    statement = (
        select(Note)
        .where(Note.owner_id == owner_id, Note.deleted_at.is_(None))
        .order_by(Note.updated_at.desc(), Note.id.desc())
        .offset(offset)
        .limit(limit)
    )
    return list(db.scalars(statement).all())


def get_note(db: Session, owner_id: UUID, note_id: UUID) -> Note:
    note = db.scalar(
        select(Note).where(
            Note.id == note_id,
            Note.owner_id == owner_id,
            Note.deleted_at.is_(None),
        )
    )
    if note is None:
        raise NoteNotFoundError
    return note


def update_note(db: Session, owner_id: UUID, note_id: UUID, payload: NoteUpdate) -> Note:
    try:
        sequence = next_sync_sequence(db, owner_id)
        changes = payload.model_dump(exclude={"version"}, exclude_none=True)
        changes["version"] = Note.version + 1
        changes["updated_at"] = utc_now()

        statement = (
            update(Note)
            .where(
                Note.id == note_id,
                Note.owner_id == owner_id,
                Note.deleted_at.is_(None),
                Note.version == payload.version,
            )
            .values(**changes)
            .returning(Note)
            .execution_options(synchronize_session=False, populate_existing=True)
        )
        updated_note = db.execute(statement).scalar_one_or_none()
        if updated_note is None:
            current_version = db.scalar(
                select(Note.version).where(
                    Note.id == note_id,
                    Note.owner_id == owner_id,
                    Note.deleted_at.is_(None),
                )
            )
            if current_version is None:
                raise NoteNotFoundError
            raise NoteVersionConflictError(current_version)

        append_note_change(
            db,
            owner_id=owner_id,
            sequence=sequence,
            note_id=updated_note.id,
            note_version=updated_note.version,
            change_type=CHANGE_UPDATED,
            changed_at=updated_note.updated_at,
        )
        db.commit()
        return updated_note
    except Exception:
        db.rollback()
        raise


def delete_note(db: Session, owner_id: UUID, note_id: UUID) -> None:
    try:
        sequence = next_sync_sequence(db, owner_id)
        deleted_at = utc_now()
        statement = (
            update(Note)
            .where(
                Note.id == note_id,
                Note.owner_id == owner_id,
                Note.deleted_at.is_(None),
            )
            .values(
                title="",
                content="",
                version=Note.version + 1,
                updated_at=deleted_at,
                deleted_at=deleted_at,
            )
            .returning(Note)
            .execution_options(synchronize_session=False, populate_existing=True)
        )
        tombstone = db.execute(statement).scalar_one_or_none()
        if tombstone is None:
            raise NoteNotFoundError

        append_note_change(
            db,
            owner_id=owner_id,
            sequence=sequence,
            note_id=tombstone.id,
            note_version=tombstone.version,
            change_type=CHANGE_DELETED,
            changed_at=tombstone.updated_at,
        )
        db.commit()
    except Exception:
        db.rollback()
        raise
