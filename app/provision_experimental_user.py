"""Provision a synthetic account from the maintenance environment."""

import argparse
import sys
from getpass import getpass

from pydantic import ValidationError
from sqlalchemy.exc import SQLAlchemyError

from app.core.config import get_settings
from app.core.sync_history import HistoryUnavailable, require_active_history
from app.db.session import SessionLocal
from app.schemas.user import UserCreate
from app.services.auth import register_user
from app.services.exceptions import EmailAlreadyRegisteredError


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("email", help="Synthetic address ending in @example.com")
    parser.add_argument("--password-stdin", action="store_true", help="Read one password line")
    args = parser.parse_args()
    settings = get_settings()
    if settings.environment != "production" or settings.registration_enabled:
        parser.exit(1, "Account provisioning requires disabled registration in production mode.\n")
    if not args.email.casefold().endswith("@example.com"):
        parser.exit(1, "Use a synthetic @example.com account.\n")
    try:
        password = sys.stdin.readline().rstrip("\r\n") if args.password_stdin else getpass()
        payload = UserCreate(email=args.email, password=password)
        with SessionLocal() as db:
            require_active_history(db, settings.sync_history_file)
            register_user(db, str(payload.email), payload.password.get_secret_value())
    except (ValidationError, SQLAlchemyError, HistoryUnavailable, EmailAlreadyRegisteredError):
        parser.exit(1, "Account provisioning failed. Check input and maintenance readiness.\n")
    print("Synthetic account provisioned.")


if __name__ == "__main__":
    main()
