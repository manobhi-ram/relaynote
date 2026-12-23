import logging
from typing import Annotated, Optional
from uuid import UUID

import jwt
from fastapi import Depends, Header, HTTPException, Request, status
from fastapi.security import OAuth2PasswordBearer
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.security import decode_access_token
from app.core.sync_history import GENERATION_HEADER, parse_generation, require_active_history
from app.db.session import get_db
from app.models.user import User

logger = logging.getLogger(__name__)

oauth2_scheme = OAuth2PasswordBearer(tokenUrl="/api/v1/auth/login")
DatabaseSession = Annotated[Session, Depends(get_db)]
AccessToken = Annotated[str, Depends(oauth2_scheme)]


def credentials_error() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )


def get_current_user(
    token: AccessToken,
    db: DatabaseSession,
) -> User:
    try:
        user_id: UUID = decode_access_token(token)
    except jwt.InvalidTokenError as exc:
        raise credentials_error() from exc

    user = db.scalar(select(User).where(User.id == user_id))
    if user is None:
        raise credentials_error()
    return user


CurrentUser = Annotated[User, Depends(get_current_user)]


def active_generation(request: Request, db: DatabaseSession) -> UUID:
    return require_active_history(db, request.app.state.sync_history_file)


def verify_generation(request: Request, db: Session, expected: UUID) -> None:
    actual = active_generation(request, db)
    if expected != actual:
        logger.warning("sync_generation_mismatch")
        raise HTTPException(
            status_code=409,
            detail={"code": "sync_generation_mismatch", "generation": str(actual)},
        )


def client_generation(
    request: Request,
    db: DatabaseSession,
    _user: CurrentUser,
    supplied: Annotated[Optional[str], Header(alias=GENERATION_HEADER)] = None,
) -> UUID:
    try:
        if supplied is None:
            raise ValueError("missing generation")
        expected = parse_generation(supplied)
    except ValueError as exc:
        raise HTTPException(status_code=428, detail={"code": "sync_generation_required"}) from exc
    verify_generation(request, db, expected)
    return expected


ClientGeneration = Annotated[UUID, Depends(client_generation)]
