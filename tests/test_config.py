import pytest
from pydantic import ValidationError

from app.core.config import Settings


def test_settings_reject_example_credentials() -> None:
    with pytest.raises(ValidationError, match="example credential"):
        Settings(
            environment="production",
            database_url=("postgresql+psycopg://relaynote:replace-with-password@db:5432/relaynote"),
            secret_key="a" * 32,
        )

    with pytest.raises(ValidationError, match="randomly generated"):
        Settings(
            environment="production",
            database_url="postgresql+psycopg://relaynote:secure@db:5432/relaynote",
            secret_key="replace-with-at-least-32-random-characters",
        )


def test_settings_allow_sqlite_only_for_tests() -> None:
    with pytest.raises(ValidationError, match="SQLite is supported only"):
        Settings(
            environment="development",
            database_url="sqlite+pysqlite:///:memory:",
            secret_key="a" * 32,
        )

    settings = Settings(
        environment="test",
        database_url="sqlite+pysqlite:///:memory:",
        secret_key="a" * 32,
    )
    assert settings.environment == "test"
