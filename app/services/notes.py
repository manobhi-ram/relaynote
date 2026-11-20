from typing import List
from uuid import UUID

from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.db.base import utc_now
from app.models.note import Note
from app.schemas.note import NoteCreate, NoteUpdate
from app.services.exceptions import NoteNotFoundError, NoteVersionConflictError


def create_note(db: Session, owner_id: UUID, payload: NoteCreate) -> Note:
    note = Note(owner_id=owner_id, title=payload.title, content=payload.content)
    db.add(note)
    db.commit()
    db.refresh(note)
    return note


def list_notes(db: Session, owner_id: UUID, offset: int, limit: int) -> List[Note]:
    statement = (
        select(Note)
        .where(Note.owner_id == owner_id)
        .order_by(Note.updated_at.desc(), Note.id.desc())
        .offset(offset)
        .limit(limit)
    )
    return list(db.scalars(statement).all())


def get_note(db: Session, owner_id: UUID, note_id: UUID) -> Note:
    note = db.scalar(select(Note).where(Note.id == note_id, Note.owner_id == owner_id))
    if note is None:
        raise NoteNotFoundError
    return note


def update_note(db: Session, owner_id: UUID, note_id: UUID, payload: NoteUpdate) -> Note:
    changes = payload.model_dump(exclude={"version"}, exclude_none=True)
    changes["version"] = Note.version + 1
    changes["updated_at"] = utc_now()

    statement = (
        update(Note)
        .where(
            Note.id == note_id,
            Note.owner_id == owner_id,
            Note.version == payload.version,
        )
        .values(**changes)
        .returning(Note)
        .execution_options(synchronize_session=False)
    )
    updated_note = db.execute(statement).scalar_one_or_none()
    if updated_note is None:
        current_version = db.scalar(
            select(Note.version).where(Note.id == note_id, Note.owner_id == owner_id)
        )
        db.rollback()
        if current_version is None:
            raise NoteNotFoundError
        raise NoteVersionConflictError(current_version)

    db.commit()
    return updated_note


def delete_note(db: Session, owner_id: UUID, note_id: UUID) -> None:
    note = get_note(db, owner_id, note_id)
    db.delete(note)
    db.commit()
