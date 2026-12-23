from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.security import OAuth2PasswordRequestForm

from app.api.dependencies import DatabaseSession, active_generation
from app.core.config import get_settings
from app.core.security import create_access_token
from app.schemas.auth import TokenResponse
from app.schemas.user import UserCreate, UserRead
from app.services import auth as auth_service
from app.services.exceptions import EmailAlreadyRegisteredError

router = APIRouter(
    prefix="/auth", tags=["authentication"], dependencies=[Depends(active_generation)]
)
LoginForm = Annotated[OAuth2PasswordRequestForm, Depends()]


@router.post("/register", response_model=UserRead, status_code=status.HTTP_201_CREATED)
def register(payload: UserCreate, db: DatabaseSession) -> UserRead:
    if not get_settings().registration_enabled:
        raise HTTPException(status_code=403, detail={"code": "registration_disabled"})
    try:
        return auth_service.register_user(
            db,
            email=str(payload.email),
            password=payload.password.get_secret_value(),
        )
    except EmailAlreadyRegisteredError as exc:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="An account with this email already exists",
        ) from exc


@router.post("/login", response_model=TokenResponse)
def login(
    form_data: LoginForm,
    db: DatabaseSession,
) -> TokenResponse:
    if len(form_data.username) > 320 or len(form_data.password) > 128:
        user = None
    else:
        user = auth_service.authenticate_user(db, form_data.username, form_data.password)
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Incorrect email or password",
            headers={"WWW-Authenticate": "Bearer"},
        )

    settings = get_settings()
    return TokenResponse(
        access_token=create_access_token(user.id),
        expires_in=settings.access_token_expire_minutes * 60,
    )
