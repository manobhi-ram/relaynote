from typing import Annotated, List
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status

from app.api.dependencies import CurrentUser, DatabaseSession, client_generation
from app.schemas.note import NoteCreate, NoteRead, NoteUpdate
from app.services import notes as note_service
from app.services.exceptions import NoteNotFoundError, NoteVersionConflictError

router = APIRouter(prefix="/notes", tags=["notes"], dependencies=[Depends(client_generation)])


def not_found_error() -> HTTPException:
    return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Note not found")


@router.post("", response_model=NoteRead, status_code=status.HTTP_201_CREATED)
def create_note(
    payload: NoteCreate,
    db: DatabaseSession,
    current_user: CurrentUser,
) -> NoteRead:
    return note_service.create_note(db, current_user.id, payload)


@router.get("", response_model=List[NoteRead])
def list_notes(
    db: DatabaseSession,
    current_user: CurrentUser,
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> List[NoteRead]:
    return note_service.list_notes(db, current_user.id, offset, limit)


@router.get("/{note_id}", response_model=NoteRead)
def get_note(
    note_id: UUID,
    db: DatabaseSession,
    current_user: CurrentUser,
) -> NoteRead:
    try:
        return note_service.get_note(db, current_user.id, note_id)
    except NoteNotFoundError as exc:
        raise not_found_error() from exc


@router.patch("/{note_id}", response_model=NoteRead)
def update_note(
    note_id: UUID,
    payload: NoteUpdate,
    db: DatabaseSession,
    current_user: CurrentUser,
) -> NoteRead:
    try:
        return note_service.update_note(db, current_user.id, note_id, payload)
    except NoteNotFoundError as exc:
        raise not_found_error() from exc
    except NoteVersionConflictError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "version_conflict",
                "message": "The note was changed by another client",
                "current_version": exc.current_version,
            },
        ) from exc


@router.delete("/{note_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_note(
    note_id: UUID,
    db: DatabaseSession,
    current_user: CurrentUser,
) -> Response:
    try:
        note_service.delete_note(db, current_user.id, note_id)
    except NoteNotFoundError as exc:
        raise not_found_error() from exc
    return Response(status_code=status.HTTP_204_NO_CONTENT)
