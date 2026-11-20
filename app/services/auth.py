from typing import Optional

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.security import dummy_password_hash, hash_password, verify_password
from app.models.user import User
from app.services.exceptions import EmailAlreadyRegisteredError


def normalize_email(email: str) -> str:
    return email.strip().casefold()


def register_user(db: Session, email: str, password: str) -> User:
    user = User(email=normalize_email(email), password_hash=hash_password(password))
    db.add(user)
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise EmailAlreadyRegisteredError from exc
    db.refresh(user)
    return user


def authenticate_user(db: Session, email: str, password: str) -> Optional[User]:
    user = db.scalar(select(User).where(User.email == normalize_email(email)))
    encoded_hash = user.password_hash if user is not None else dummy_password_hash()
    password_is_valid = verify_password(password, encoded_hash)
    if user is None or not password_is_valid:
        return None
    return user
