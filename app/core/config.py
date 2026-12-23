from functools import lru_cache
from pathlib import Path
from typing import Literal, Optional

from pydantic import Field, SecretStr, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Settings loaded from environment variables and an optional local .env file."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
        hide_input_in_errors=True,
    )

    app_name: str = "RelayNote API"
    environment: Literal["development", "test", "production"] = "development"
    api_docs_enabled: Optional[bool] = None
    registration_enabled: bool = True
    database_url: str = Field(min_length=1)
    secret_key: SecretStr
    access_token_expire_minutes: int = Field(default=30, ge=1, le=1440)
    jwt_algorithm: Literal["HS256"] = "HS256"
    jwt_issuer: str = "relaynote-api"
    jwt_audience: str = "relaynote-clients"
    sync_history_file: Optional[Path] = None

    @field_validator("database_url")
    @classmethod
    def validate_database_url(cls, value: str) -> str:
        supported_prefixes = (
            "postgresql+psycopg://",
            "sqlite+pysqlite://",
        )
        if not value.startswith(supported_prefixes):
            raise ValueError("DATABASE_URL must use PostgreSQL with psycopg or SQLite for tests")
        if "replace-with-" in value:
            raise ValueError("DATABASE_URL still contains an example credential")
        return value

    @field_validator("secret_key")
    @classmethod
    def validate_secret_key(cls, value: SecretStr) -> SecretStr:
        raw_value = value.get_secret_value()
        if len(raw_value) < 32:
            raise ValueError("SECRET_KEY must contain at least 32 characters")
        if raw_value == "replace-with-at-least-32-random-characters":
            raise ValueError("SECRET_KEY must be replaced with a randomly generated value")
        return value

    @model_validator(mode="after")
    def require_postgresql_outside_tests(self) -> "Settings":
        if self.environment != "test" and self.database_url.startswith("sqlite+"):
            raise ValueError("SQLite is supported only when ENVIRONMENT=test")
        return self


@lru_cache
def get_settings() -> Settings:
    return Settings()
