import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.exc import DataError, OperationalError
from sqlalchemy.orm import Session

from app.core import http_safety
from app.core.config import Settings, get_settings
from app.main import create_app
from app.models.user import User
from app.services import notes
from tests.helpers import create_user_headers


def test_personal_api_responses_are_not_cacheable(client) -> None:
    headers = create_user_headers(client)
    for response in (
        client.get("/api/v1/sync/bootstrap", headers=headers),
        client.get("/api/v1/notes"),
        client.post("/api/v1/auth/login", data={"username": "x", "password": "y"}),
    ):
        assert response.headers["Cache-Control"] == "no-store"
        assert response.headers["X-Content-Type-Options"] == "nosniff"
        assert response.headers["Referrer-Policy"] == "no-referrer"
        assert response.headers["X-Frame-Options"] == "DENY"


def test_disabled_registration_rejects_valid_requests_without_creating_users(
    client, db_session, monkeypatch
) -> None:
    disabled = get_settings().model_copy(update={"registration_enabled": False})
    monkeypatch.setattr("app.api.routers.auth.get_settings", lambda: disabled)
    response = client.post(
        "/api/v1/auth/register",
        json={"email": "tester@example.com", "password": "synthetic-passphrase"},
    )
    assert response.status_code == 403
    assert response.json()["detail"]["code"] == "registration_disabled"
    assert db_session.scalar(select(User.id)) is None


@pytest.mark.parametrize("streamed", [False, True])
def test_oversized_registration_stops_before_a_database_write(client, db_session, streamed) -> None:
    body = b'{"email":"test@example.com","password":"' + b"p" * http_safety.AUTH_BODY_LIMIT + b'"}'
    response = client.post(
        "/api/v1/auth/register",
        headers={"Content-Type": "application/json"},
        content=(body[index : index + 1024] for index in range(0, len(body), 1024))
        if streamed
        else body,
    )

    assert response.status_code == 413
    assert response.headers["Cache-Control"] == "no-store"
    assert response.json()["detail"] == {
        "code": "request_body_too_large",
        "message": "Request body exceeds the size limit.",
        "max_bytes": http_safety.AUTH_BODY_LIMIT,
    }
    assert db_session.scalar(select(User.id)) is None


def test_auth_form_body_is_limited_without_a_content_length(client, monkeypatch) -> None:
    monkeypatch.setattr(http_safety, "AUTH_BODY_LIMIT", 32)
    response = client.post(
        "/api/v1/auth/login",
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        content=iter([b"username=reader%40example.com&", b"password=abcdefghijkl"]),
    )
    assert response.status_code == 413


def test_validation_response_does_not_echo_user_controlled_fields_or_tags(client) -> None:
    headers = create_user_headers(client)
    response = client.post(
        "/api/v1/sync/push",
        headers=headers,
        json={
            "operations": [{"type": "PRIVATE-TAG"}],
            "PRIVATE-FIELD": "PRIVATE-VALUE",
        },
    )
    assert response.status_code == 422
    assert "PRIVATE-" not in response.text
    details = response.json()["detail"]
    assert {error["type"] for error in details} == {"union_tag_invalid", "extra_forbidden"}
    assert ["body", "operations", 0] in [error["loc"] for error in details]


def test_database_failure_omits_sensitive_driver_details(client, monkeypatch, caplog) -> None:
    headers = create_user_headers(client)

    def fail(*_args, **_kwargs):
        raise DataError("SELECT :content", {"content": "PRIVATE-VALUE"}, Exception("PRIVATE-ROW"))

    monkeypatch.setattr(notes, "list_notes", fail)
    response = client.get("/api/v1/notes", headers=headers)
    assert response.status_code == 500
    assert response.json() == {"detail": "Database request failed"}
    assert response.headers["Cache-Control"] == "no-store"
    assert "Database request failed (DataError)" in caplog.text
    assert "PRIVATE-" not in response.text + caplog.text


def test_readiness_detects_database_failure_without_affecting_liveness(client, monkeypatch) -> None:
    assert client.get("/ready").json() == {"status": "ready"}

    def fail(*_args, **_kwargs):
        raise OperationalError(None, None, Exception("PRIVATE-DB-DETAIL"))

    monkeypatch.setattr(Session, "execute", fail)
    response = client.get("/ready")
    assert response.status_code == 503
    assert response.json() == {"status": "unavailable"}
    assert client.get("/health").json() == {"status": "ok"}


@pytest.mark.parametrize("override, expected", [(None, 404), (True, 200)])
def test_production_api_docs_default_to_disabled(monkeypatch, override, expected) -> None:
    production = Settings(
        environment="production",
        database_url="postgresql+psycopg://runtime@localhost/relaynote",
        api_docs_enabled=override,
    )
    monkeypatch.setattr("app.main.get_settings", lambda: production)
    from app.db.session import get_db
    from app.main import app

    application = create_app()
    application.dependency_overrides[get_db] = app.dependency_overrides[get_db]
    with TestClient(application) as client:
        for route in ("/docs", "/redoc", "/openapi.json"):
            assert client.get(route).status_code == expected


def test_settings_validation_error_hides_connection_value() -> None:
    with pytest.raises(ValidationError) as failure:
        Settings(database_url="unrecognized://user:PRIVATE-DB-PASSWORD@localhost/db")
    assert "DATABASE_URL must use PostgreSQL" in str(failure.value)
    assert "PRIVATE-DB-PASSWORD" not in str(failure.value)
