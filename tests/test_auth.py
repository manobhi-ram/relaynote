from datetime import timedelta
from uuid import UUID

from sqlalchemy import select

from app.core.security import create_access_token
from app.models.user import User
from tests.helpers import create_user_headers, login_user, register_user


def test_registration_normalizes_email_and_hashes_password(client, db_session) -> None:
    raw_password = "correct horse battery staple"
    response = client.post(
        "/api/v1/auth/register",
        json={"email": "  Person@Example.COM ", "password": raw_password},
    )

    assert response.status_code == 201
    body = response.json()
    assert body["email"] == "person@example.com"
    assert UUID(body["id"])
    assert "password" not in body

    user = db_session.scalar(select(User).where(User.email == "person@example.com"))
    assert user is not None
    assert user.password_hash != raw_password
    assert raw_password not in user.password_hash


def test_registration_rejects_duplicate_email_case_insensitively(client) -> None:
    register_user(client, "person@example.com")
    response = client.post(
        "/api/v1/auth/register",
        json={
            "email": "PERSON@example.com",
            "password": "another secure password",
        },
    )

    assert response.status_code == 409


def test_registration_validates_email_and_password(client) -> None:
    invalid_email = client.post(
        "/api/v1/auth/register",
        json={"email": "not-an-email", "password": "long enough password"},
    )
    short_password = client.post(
        "/api/v1/auth/register",
        json={"email": "person@example.com", "password": "too-short"},
    )

    assert invalid_email.status_code == 422
    assert short_password.status_code == 422
    assert "too-short" not in short_password.text


def test_login_returns_expiring_bearer_token(client) -> None:
    register_user(client)
    response = client.post(
        "/api/v1/auth/login",
        data={
            "username": "reader@example.com",
            "password": "correct horse battery staple",
        },
    )

    assert response.status_code == 200
    assert response.json()["token_type"] == "bearer"
    assert response.json()["expires_in"] == 1800
    assert response.json()["access_token"]


def test_login_uses_generic_error_for_unknown_email_and_bad_password(client) -> None:
    register_user(client)
    unknown = client.post(
        "/api/v1/auth/login",
        data={"username": "missing@example.com", "password": "wrong password value"},
    )
    wrong_password = client.post(
        "/api/v1/auth/login",
        data={"username": "reader@example.com", "password": "wrong password value"},
    )

    assert unknown.status_code == 401
    assert wrong_password.status_code == 401
    assert unknown.json() == wrong_password.json()


def test_protected_route_rejects_missing_invalid_and_expired_tokens(client) -> None:
    user = register_user(client)
    missing = client.get("/api/v1/notes")
    invalid = client.get(
        "/api/v1/notes",
        headers={"Authorization": "Bearer definitely-not-a-jwt"},
    )
    expired_token = create_access_token(UUID(user["id"]), timedelta(seconds=-1))
    expired = client.get(
        "/api/v1/notes",
        headers={"Authorization": f"Bearer {expired_token}"},
    )

    assert missing.status_code == 401
    assert invalid.status_code == 401
    assert expired.status_code == 401


def test_valid_token_authenticates_protected_route(client) -> None:
    headers = create_user_headers(client)
    response = client.get("/api/v1/notes", headers=headers)

    assert response.status_code == 200
    assert response.json() == []


def test_login_accepts_normalized_email(client) -> None:
    register_user(client, "person@example.com")
    token = login_user(client, "PERSON@example.com")
    assert token
