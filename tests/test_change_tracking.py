from uuid import UUID

import pytest
from sqlalchemy import func, select

from app.core.security import hash_password
from app.models.note import Note
from app.models.note_change import NoteChange
from app.models.user import User
from app.schemas.note import NoteCreate, NoteUpdate
from app.services import notes as note_service
from tests.helpers import create_note, create_user_headers


def test_note_lifecycle_writes_ordered_changes_and_retains_tombstone(
    client,
    db_session,
) -> None:
    headers = create_user_headers(client)
    created = create_note(client, headers, title="Lifecycle", content="Private body")
    note_id = UUID(created["id"])

    updated = client.patch(
        f"/api/v1/notes/{note_id}",
        headers=headers,
        json={"version": 1, "content": "Updated body"},
    )
    deleted = client.delete(f"/api/v1/notes/{note_id}", headers=headers)

    assert updated.status_code == 200
    assert updated.json()["version"] == 2
    assert deleted.status_code == 204
    assert client.get(f"/api/v1/notes/{note_id}", headers=headers).status_code == 404
    assert client.get("/api/v1/notes", headers=headers).json() == []
    assert (
        client.patch(
            f"/api/v1/notes/{note_id}",
            headers=headers,
            json={"version": 2, "content": "Cannot resurrect"},
        ).status_code
        == 404
    )

    owner = db_session.scalar(select(User).where(User.email == "reader@example.com"))
    tombstone = db_session.get(Note, note_id)
    changes = list(
        db_session.scalars(
            select(NoteChange).where(NoteChange.owner_id == owner.id).order_by(NoteChange.sequence)
        )
    )

    assert owner.sync_sequence == 3
    assert [change.sequence for change in changes] == [1, 2, 3]
    assert [change.change_type for change in changes] == ["created", "updated", "deleted"]
    assert [change.note_version for change in changes] == [1, 2, 3]
    assert {change.note_id for change in changes} == {note_id}
    assert tombstone is not None
    assert tombstone.version == 3
    assert tombstone.deleted_at is not None
    assert tombstone.title == ""
    assert tombstone.content == ""


def test_users_have_independent_change_sequences_and_failed_cross_user_writes_are_invisible(
    client,
    db_session,
) -> None:
    alice_headers = create_user_headers(client, "alice@example.com")
    bob_headers = create_user_headers(client, "bob@example.com")
    alice_note = create_note(client, alice_headers, title="Alice")
    bob_note = create_note(client, bob_headers, title="Bob")

    hidden_update = client.patch(
        f"/api/v1/notes/{alice_note['id']}",
        headers=bob_headers,
        json={"version": 1, "title": "Intrusion"},
    )
    hidden_delete = client.delete(
        f"/api/v1/notes/{alice_note['id']}",
        headers=bob_headers,
    )

    assert hidden_update.status_code == 404
    assert hidden_delete.status_code == 404

    users = {
        user.email: user
        for user in db_session.scalars(
            select(User).where(User.email.in_(["alice@example.com", "bob@example.com"]))
        )
    }
    alice_changes = list(
        db_session.scalars(
            select(NoteChange).where(NoteChange.owner_id == users["alice@example.com"].id)
        )
    )
    bob_changes = list(
        db_session.scalars(
            select(NoteChange).where(NoteChange.owner_id == users["bob@example.com"].id)
        )
    )

    assert users["alice@example.com"].sync_sequence == 1
    assert users["bob@example.com"].sync_sequence == 1
    assert [(change.sequence, change.note_id) for change in alice_changes] == [
        (1, UUID(alice_note["id"]))
    ]
    assert [(change.sequence, change.note_id) for change in bob_changes] == [
        (1, UUID(bob_note["id"]))
    ]


def test_failed_change_append_rolls_back_create_and_reuses_sequence(
    db_session,
    monkeypatch,
) -> None:
    user = User(
        email="atomic-create@example.com",
        password_hash=hash_password("a secure password"),
    )
    db_session.add(user)
    db_session.commit()
    owner_id = user.id
    real_append = note_service.append_note_change

    def append_then_fail(*args, **kwargs):
        real_append(*args, **kwargs)
        raise RuntimeError("injected change-log failure")

    with monkeypatch.context() as patch:
        patch.setattr(note_service, "append_note_change", append_then_fail)
        with pytest.raises(RuntimeError, match="injected change-log failure"):
            note_service.create_note(db_session, owner_id, NoteCreate(title="Rolled back"))

    db_session.expire_all()
    assert db_session.get(User, owner_id).sync_sequence == 0
    assert db_session.scalar(select(func.count()).select_from(Note)) == 0
    assert db_session.scalar(select(func.count()).select_from(NoteChange)) == 0

    created = note_service.create_note(db_session, owner_id, NoteCreate(title="Retry"))
    change = db_session.scalar(select(NoteChange).where(NoteChange.note_id == created.id))
    assert change.sequence == 1


@pytest.mark.parametrize("operation", ["update", "delete"])
def test_failed_change_append_rolls_back_existing_note_mutation(
    db_session,
    monkeypatch,
    operation: str,
) -> None:
    user = User(
        email=f"atomic-{operation}@example.com",
        password_hash=hash_password("a secure password"),
    )
    db_session.add(user)
    db_session.commit()
    note = note_service.create_note(
        db_session,
        user.id,
        NoteCreate(title="Original", content="Original body"),
    )
    note_id = note.id
    real_append = note_service.append_note_change

    def append_then_fail(*args, **kwargs):
        real_append(*args, **kwargs)
        raise RuntimeError("injected change-log failure")

    monkeypatch.setattr(note_service, "append_note_change", append_then_fail)
    with pytest.raises(RuntimeError, match="injected change-log failure"):
        if operation == "update":
            note_service.update_note(
                db_session,
                user.id,
                note_id,
                NoteUpdate(version=1, content="Must roll back"),
            )
        else:
            note_service.delete_note(db_session, user.id, note_id)

    db_session.expire_all()
    stored_note = db_session.get(Note, note_id)
    stored_user = db_session.get(User, user.id)
    changes = list(
        db_session.scalars(
            select(NoteChange).where(NoteChange.owner_id == user.id).order_by(NoteChange.sequence)
        )
    )

    assert stored_user.sync_sequence == 1
    assert stored_note.version == 1
    assert stored_note.deleted_at is None
    assert stored_note.title == "Original"
    assert stored_note.content == "Original body"
    assert [(change.sequence, change.change_type) for change in changes] == [(1, "created")]


def test_repeated_delete_does_not_add_another_change(client, db_session) -> None:
    headers = create_user_headers(client)
    note = create_note(client, headers)
    note_url = f"/api/v1/notes/{note['id']}"

    assert client.delete(note_url, headers=headers).status_code == 204
    assert client.delete(note_url, headers=headers).status_code == 404

    owner = db_session.scalar(select(User).where(User.email == "reader@example.com"))
    changes = list(
        db_session.scalars(
            select(NoteChange).where(NoteChange.owner_id == owner.id).order_by(NoteChange.sequence)
        )
    )
    assert owner.sync_sequence == 2
    assert [change.change_type for change in changes] == ["created", "deleted"]
