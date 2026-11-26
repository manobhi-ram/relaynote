from sqlalchemy import select

from app.models.note_change import NoteChange
from app.models.user import User
from tests.helpers import create_note, create_user_headers


def test_create_retrieve_and_list_note(client) -> None:
    headers = create_user_headers(client)
    created = create_note(client, headers, title="  Shopping list  ", content="Apples")

    assert created["title"] == "Shopping list"
    assert created["content"] == "Apples"
    assert created["version"] == 1
    assert created["created_at"]
    assert created["updated_at"]

    retrieved = client.get(f"/api/v1/notes/{created['id']}", headers=headers)
    listed = client.get("/api/v1/notes", headers=headers)

    assert retrieved.status_code == 200
    assert retrieved.json() == created
    assert listed.status_code == 200
    assert listed.json() == [created]


def test_note_input_and_pagination_validation(client) -> None:
    headers = create_user_headers(client)
    blank_title = client.post(
        "/api/v1/notes",
        headers=headers,
        json={"title": "   ", "content": "content"},
    )
    invalid_limit = client.get("/api/v1/notes?limit=101", headers=headers)

    assert blank_title.status_code == 422
    assert invalid_limit.status_code == 422


def test_update_uses_version_compare_and_swap(client, db_session) -> None:
    headers = create_user_headers(client)
    note = create_note(client, headers)

    updated = client.patch(
        f"/api/v1/notes/{note['id']}",
        headers=headers,
        json={"version": 1, "title": "Updated title"},
    )

    assert updated.status_code == 200
    assert updated.json()["title"] == "Updated title"
    assert updated.json()["content"] == note["content"]
    assert updated.json()["version"] == 2

    stale = client.patch(
        f"/api/v1/notes/{note['id']}",
        headers=headers,
        json={"version": 1, "content": "Stale write"},
    )
    assert stale.status_code == 409
    assert stale.json()["detail"]["code"] == "version_conflict"
    assert stale.json()["detail"]["current_version"] == 2

    current = client.get(f"/api/v1/notes/{note['id']}", headers=headers)
    assert current.json()["content"] == note["content"]

    owner = db_session.scalar(select(User).where(User.email == "reader@example.com"))
    changes = list(
        db_session.scalars(
            select(NoteChange).where(NoteChange.owner_id == owner.id).order_by(NoteChange.sequence)
        )
    )
    assert owner.sync_sequence == 2
    assert [(change.sequence, change.change_type) for change in changes] == [
        (1, "created"),
        (2, "updated"),
    ]


def test_update_requires_a_change_and_rejects_null_fields(client) -> None:
    headers = create_user_headers(client)
    note = create_note(client, headers)

    no_change = client.patch(
        f"/api/v1/notes/{note['id']}",
        headers=headers,
        json={"version": 1},
    )
    null_title = client.patch(
        f"/api/v1/notes/{note['id']}",
        headers=headers,
        json={"version": 1, "title": None},
    )

    assert no_change.status_code == 422
    assert null_title.status_code == 422


def test_delete_hides_note_from_active_crud(client) -> None:
    headers = create_user_headers(client)
    note = create_note(client, headers)

    deleted = client.delete(f"/api/v1/notes/{note['id']}", headers=headers)
    missing = client.get(f"/api/v1/notes/{note['id']}", headers=headers)

    assert deleted.status_code == 204
    assert deleted.content == b""
    assert missing.status_code == 404


def test_missing_note_returns_404(client) -> None:
    from uuid import uuid4

    headers = create_user_headers(client)
    response = client.get(f"/api/v1/notes/{uuid4()}", headers=headers)
    assert response.status_code == 404
