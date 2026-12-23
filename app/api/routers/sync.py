from typing import Annotated, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status

from app.api.dependencies import (
    ClientGeneration,
    CurrentUser,
    DatabaseSession,
    active_generation,
    verify_generation,
)
from app.schemas.sync import (
    BootstrapResponse,
    PullResponse,
    PushRequest,
    PushResponse,
    RecoveryReceipts,
)
from app.services import push as push_service
from app.services import sync as sync_service
from app.services.exceptions import (
    BootstrapTooLargeError,
    ExpiredSyncCursorError,
    FutureSyncCursorError,
    InvalidSyncWindowError,
    OperationIdReusedError,
)

router = APIRouter(prefix="/sync", tags=["synchronization"])


@router.get(
    "/bootstrap",
    response_model=BootstrapResponse,
    summary="Bootstrap a new device from one consistent note snapshot",
    description=(
        "Returns all active notes and their authoritative sequence from one lock-gated database "
        "state. Accounts over 500 notes or a 5 MiB serialized response receive 413."
    ),
    responses={413: {"description": "Bootstrap snapshot exceeds the documented size limit."}},
)
def bootstrap(
    db: DatabaseSession,
    current_user: CurrentUser,
    generation: Annotated[UUID, Depends(active_generation)],
) -> BootstrapResponse:
    try:
        return sync_service.bootstrap(db, current_user.id, generation)
    except BootstrapTooLargeError as exc:
        raise HTTPException(
            status_code=413,
            detail={
                "code": "bootstrap_too_large",
                "message": "The account is too large for one bootstrap response",
                "max_notes": exc.max_notes,
                "max_bytes": exc.max_bytes,
            },
        ) from exc


@router.get(
    "/changes",
    response_model=PullResponse,
    summary="Pull an ordered page of note change metadata",
    description=(
        "Change rows contain metadata only, not historical note bodies. Reuse the returned "
        "snapshot_sequence on later pages to keep one stable upper bound."
    ),
    responses={
        409: {"description": "A supplied cursor is ahead of the server."},
        410: {"description": "The cursor is older than retained synchronization history."},
    },
)
def pull_changes(
    after_sequence: Annotated[
        int,
        Query(ge=0, description="Exclusive per-user synchronization cursor."),
    ],
    db: DatabaseSession,
    current_user: CurrentUser,
    _generation: ClientGeneration,
    limit: Annotated[int, Query(ge=1, le=100)] = 100,
    snapshot_sequence: Annotated[
        Optional[int],
        Query(ge=0, description="Pinned inclusive upper bound from the first page."),
    ] = None,
) -> PullResponse:
    try:
        return sync_service.pull_changes(
            db,
            current_user.id,
            after_sequence=after_sequence,
            limit=limit,
            snapshot_sequence=snapshot_sequence,
        )
    except ExpiredSyncCursorError as exc:
        raise HTTPException(
            status_code=status.HTTP_410_GONE,
            detail={
                "code": "sync_cursor_expired",
                "message": "The synchronization cursor is older than retained history",
                "provided": exc.provided,
                "minimum_valid_cursor": exc.minimum_valid_cursor,
                "bootstrap_required": True,
            },
        ) from exc
    except FutureSyncCursorError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "future_cursor",
                "message": f"{exc.field} is ahead of the server",
                "field": exc.field,
                "provided": exc.provided,
                "current_sequence": exc.current_sequence,
            },
        ) from exc
    except InvalidSyncWindowError as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "invalid_sync_window",
                "message": "snapshot_sequence must be at least after_sequence",
                "after_sequence": exc.after_sequence,
                "snapshot_sequence": exc.snapshot_sequence,
            },
        ) from exc


@router.post(
    "/push",
    response_model=PushResponse,
    summary="Apply an ordered batch of idempotent note operations",
    description=(
        "Processes 1 to 50 validated operations in submission order. Each operation commits "
        "independently, so a version conflict does not roll back unrelated operations. Identical "
        "operation IDs replay their durable original result without another mutation."
    ),
    responses={
        409: {"description": "An operation ID was reused with a different payload."},
        422: {"description": "The complete batch was rejected before any operation ran."},
    },
)
def push_changes(
    payload: PushRequest,
    request: Request,
    db: DatabaseSession,
    current_user: CurrentUser,
    generation: ClientGeneration,
) -> PushResponse:
    owner_id = current_user.id
    try:
        return push_service.push_batch(
            db,
            owner_id,
            payload,
            verify_history=lambda: verify_generation(request, db, generation),
        )
    except OperationIdReusedError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "operation_id_reused",
                "message": "operation_id was previously used with a different request",
                "operation_id": str(exc.operation_id),
            },
        ) from exc


@router.post("/recovery/receipts", response_model=RecoveryReceipts)
def recovery_receipts(
    payload: PushRequest,
    db: DatabaseSession,
    current_user: CurrentUser,
    _generation: ClientGeneration,
) -> RecoveryReceipts:
    """Read exact, surviving operation records without replaying any mutation."""
    return RecoveryReceipts(receipts=push_service.surviving_receipts(db, current_user.id, payload))
