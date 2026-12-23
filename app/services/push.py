import hashlib
import hmac
import json
from collections.abc import Callable
from dataclasses import dataclass
from typing import List, Literal, Optional, Tuple
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.db.base import utc_now
from app.models.note import Note
from app.models.note_change import CHANGE_CREATED, CHANGE_DELETED, CHANGE_UPDATED
from app.models.sync_operation import SyncOperation
from app.schemas.sync import (
    PushCreateOperation,
    PushDeleteOperation,
    PushOperation,
    PushOperationResult,
    PushRequest,
    PushResponse,
    PushUpdateOperation,
)
from app.services.change_tracking import (
    append_note_change,
    lock_user_change_stream,
    next_sync_sequence,
)
from app.services.exceptions import OperationIdReusedError

OperationOutcomeName = Literal["applied", "conflict", "not_found"]


@dataclass(frozen=True)
class OperationOutcome:
    outcome: OperationOutcomeName
    note_version: Optional[int] = None
    sync_sequence: Optional[int] = None


def operation_fingerprint(operation: PushOperation) -> str:
    """Hash normalized input without storing note content in the deduplication table."""

    canonical = json.dumps(
        operation.model_dump(mode="json"),
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    ).encode("utf-8")
    return hashlib.sha256(b"relaynote-push-v1\0" + canonical).hexdigest()


def _result_from_record(record: SyncOperation, *, replayed: bool) -> PushOperationResult:
    return PushOperationResult(
        operation_id=record.operation_id,
        outcome=record.outcome,
        note_version=record.note_version,
        sync_sequence=record.sync_sequence,
        replayed=replayed,
    )


def _find_note_collision(db: Session, note_id: UUID) -> Optional[Tuple[UUID, int]]:
    row = db.execute(select(Note.owner_id, Note.version).where(Note.id == note_id)).one_or_none()
    if row is None:
        return None
    return row.owner_id, row.version


def _collision_outcome(
    collision: Tuple[UUID, int],
    owner_id: UUID,
) -> OperationOutcome:
    colliding_owner_id, colliding_version = collision
    if colliding_owner_id == owner_id:
        return OperationOutcome("conflict", note_version=colliding_version)
    return OperationOutcome("not_found")


def _append_applied_change(
    db: Session,
    *,
    owner_id: UUID,
    note: Note,
    change_type: str,
) -> OperationOutcome:
    db.flush()
    sequence = next_sync_sequence(db, owner_id)
    append_note_change(
        db,
        owner_id=owner_id,
        sequence=sequence,
        note_id=note.id,
        note_version=note.version,
        change_type=change_type,
        changed_at=note.updated_at,
    )
    return OperationOutcome(
        "applied",
        note_version=note.version,
        sync_sequence=sequence,
    )


def _apply_create(
    db: Session,
    owner_id: UUID,
    operation: PushCreateOperation,
) -> OperationOutcome:
    collision = _find_note_collision(db, operation.note_id)
    if collision is not None:
        return _collision_outcome(collision, owner_id)

    note = Note(
        id=operation.note_id,
        owner_id=owner_id,
        title=operation.title,
        content=operation.content,
    )
    try:
        with db.begin_nested():
            db.add(note)
            db.flush()
    except IntegrityError:
        collision = _find_note_collision(db, operation.note_id)
        if collision is None:
            raise
        return _collision_outcome(collision, owner_id)

    return _append_applied_change(
        db,
        owner_id=owner_id,
        note=note,
        change_type=CHANGE_CREATED,
    )


def _load_owned_note_for_update(
    db: Session,
    owner_id: UUID,
    note_id: UUID,
) -> Optional[Note]:
    return db.scalar(
        select(Note)
        .where(Note.id == note_id, Note.owner_id == owner_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )


def _apply_update(
    db: Session,
    owner_id: UUID,
    operation: PushUpdateOperation,
) -> OperationOutcome:
    note = _load_owned_note_for_update(db, owner_id, operation.note_id)
    if note is None or note.deleted_at is not None:
        return OperationOutcome("not_found")
    if note.version != operation.base_version:
        return OperationOutcome("conflict", note_version=note.version)

    if operation.title is not None:
        note.title = operation.title
    if operation.content is not None:
        note.content = operation.content
    note.version += 1
    note.updated_at = utc_now()
    return _append_applied_change(
        db,
        owner_id=owner_id,
        note=note,
        change_type=CHANGE_UPDATED,
    )


def _apply_delete(
    db: Session,
    owner_id: UUID,
    operation: PushDeleteOperation,
) -> OperationOutcome:
    note = _load_owned_note_for_update(db, owner_id, operation.note_id)
    if note is None or note.deleted_at is not None:
        return OperationOutcome("not_found")
    if note.version != operation.base_version:
        return OperationOutcome("conflict", note_version=note.version)

    deleted_at = utc_now()
    note.title = ""
    note.content = ""
    note.version += 1
    note.updated_at = deleted_at
    note.deleted_at = deleted_at
    return _append_applied_change(
        db,
        owner_id=owner_id,
        note=note,
        change_type=CHANGE_DELETED,
    )


def _apply_operation(
    db: Session,
    owner_id: UUID,
    operation: PushOperation,
) -> OperationOutcome:
    if isinstance(operation, PushCreateOperation):
        return _apply_create(db, owner_id, operation)
    if isinstance(operation, PushUpdateOperation):
        return _apply_update(db, owner_id, operation)
    if isinstance(operation, PushDeleteOperation):
        return _apply_delete(db, owner_id, operation)
    # The discriminated request schema makes this branch unreachable.
    raise TypeError("unsupported push operation")  # pragma: no cover


def process_operation(
    db: Session,
    owner_id: UUID,
    operation: PushOperation,
    *,
    verify_history: Optional[Callable[[], None]] = None,
) -> PushOperationResult:
    """Process one durable result and commit exactly one operation transaction."""

    fingerprint = operation_fingerprint(operation)
    try:
        if verify_history is not None:
            verify_history()
        lock_user_change_stream(db, owner_id)
        existing = db.scalar(
            select(SyncOperation).where(
                SyncOperation.owner_id == owner_id,
                SyncOperation.operation_id == operation.operation_id,
            )
        )
        if existing is not None:
            if not hmac.compare_digest(existing.request_fingerprint, fingerprint):
                raise OperationIdReusedError(operation.operation_id)
            result = _result_from_record(existing, replayed=True)
            db.commit()
            return result

        outcome = _apply_operation(db, owner_id, operation)
        record = SyncOperation(
            owner_id=owner_id,
            operation_id=operation.operation_id,
            request_fingerprint=fingerprint,
            operation_type=operation.type,
            note_id=operation.note_id,
            outcome=outcome.outcome,
            note_version=outcome.note_version,
            sync_sequence=outcome.sync_sequence,
        )
        db.add(record)
        db.flush()
        result = _result_from_record(record, replayed=False)
        db.commit()
        return result
    except Exception:
        db.rollback()
        raise


def push_batch(
    db: Session,
    owner_id: UUID,
    payload: PushRequest,
    *,
    verify_history: Optional[Callable[[], None]] = None,
) -> PushResponse:
    """Process validated operations in order with one independent transaction each."""

    results: List[PushOperationResult] = []
    for operation in payload.operations:
        if verify_history is None:
            result = process_operation(db, owner_id, operation)
        else:
            result = process_operation(db, owner_id, operation, verify_history=verify_history)
        results.append(result)
    return PushResponse(results=results)


def surviving_receipts(
    db: Session, owner_id: UUID, payload: PushRequest
) -> List[PushOperationResult]:
    operations = {operation.operation_id: operation for operation in payload.operations}
    records = db.scalars(
        select(SyncOperation).where(
            SyncOperation.owner_id == owner_id, SyncOperation.operation_id.in_(operations)
        )
    )
    return [
        _result_from_record(record, replayed=True)
        for record in records
        if hmac.compare_digest(
            record.request_fingerprint, operation_fingerprint(operations[record.operation_id])
        )
    ]
