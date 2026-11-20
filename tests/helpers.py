from typing import Dict

from fastapi.testclient import TestClient


def register_user(
    client: TestClient,
    email: str = "reader@example.com",
    password: str = "correct horse battery staple",
) -> dict:
    response = client.post(
        "/api/v1/auth/register",
        json={"email": email, "password": password},
    )
    assert response.status_code == 201, response.text
    return response.json()


def login_user(
    client: TestClient,
    email: str = "reader@example.com",
    password: str = "correct horse battery staple",
) -> str:
    response = client.post(
        "/api/v1/auth/login",
        data={"username": email, "password": password},
    )
    assert response.status_code == 200, response.text
    return response.json()["access_token"]


def create_user_headers(
    client: TestClient,
    email: str = "reader@example.com",
    password: str = "correct horse battery staple",
) -> Dict[str, str]:
    register_user(client, email, password)
    token = login_user(client, email, password)
    return {"Authorization": f"Bearer {token}"}


def create_note(
    client: TestClient,
    headers: Dict[str, str],
    title: str = "First note",
    content: str = "Private content",
) -> dict:
    response = client.post(
        "/api/v1/notes",
        headers=headers,
        json={"title": title, "content": content},
    )
    assert response.status_code == 201, response.text
    return response.json()
