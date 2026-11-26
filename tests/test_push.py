from uuid import UUID, uuid4

from sqlalchemy import func, select

from app.models.note import Note
from app.models.note_change import NoteChange
from app.models.sync_operation import SyncOperation
from app.models.user import User
from tests.helpers import create_note, create_user_headers


def push(client, headers, operations):
    return client.post(
        "/api/v1/sync/push",
        headers=headers,
        json={"operations": operations},
    )


def create_operation(
    *,
    operation_id=None,
    note_id=None,
    title="Offline note",
    content="Offline body",
):
    return {
        "operation_id": str(operation_id or uuid4()),
        "type": "create",
        "note_id": str(note_id or uuid4()),
        "title": title,
        "content": content,
    }


def test_push_requires_authentication(client) -> None:
    response = client.post(
        "/api/v1/sync/push",
        json={"operations": [create_operation()]},
    )
    assert response.status_code == 401


def test_offline_create_uses_client_uuid_and_identical_retry_replays(
    client,
    db_session,
) -> None:
    headers = create_user_headers(client)
    operation = create_operation(title="Created offline", content="Private draft")

    first = push(client, headers, [operation])
    replay = push(client, headers, [operation])

    assert first.status_code == 200
    assert replay.status_code == 200
    expected = {
        "operation_id": operation["operation_id"],
        "outcome": "applied",
        "note_version": 1,
        "sync_sequence": 1,
        "replayed": False,
    }
    assert first.json()["results"] == [expected]
    assert replay.json()["results"] == [{**expected, "replayed": True}]

    note_response = client.get(f"/api/v1/notes/{operation['note_id']}", headers=headers)
    assert note_response.status_code == 200
    assert note_response.json()["id"] == operation["note_id"]
    assert note_response.json()["title"] == "Created offline"

    owner = db_session.scalar(select(User).where(User.email == "reader@example.com"))
    db_session.expire_all()
    assert db_session.get(User, owner.id).sync_sequence == 1
    assert db_session.scalar(select(func.count()).select_from(Note)) == 1
    assert db_session.scalar(select(func.count()).select_from(NoteChange)) == 1
    assert db_session.scalar(select(func.count()).select_from(SyncOperation)) == 1


def test_fingerprint_normalizes_defaults_and_never_stores_note_plaintext(
    client,
    db_session,
) -> None:
    headers = create_user_headers(client)
    operation = create_operation(title="Fingerprint private title", content="")
    without_default = {key: value for key, value in operation.items() if key != "content"}
    reordered_with_default = {
        "content": "",
        "title": operation["title"],
        "note_id": operation["note_id"],
        "type": operation["type"],
        "operation_id": operation["operation_id"],
    }

    first = push(client, headers, [without_default])
    replay = push(client, headers, [reordered_with_default])

    assert first.status_code == 200
    assert replay.status_code == 200
    assert first.json()["results"][0]["replayed"] is False
    assert replay.json()["results"][0] == {
        **first.json()["results"][0],
        "replayed": True,
    }
    record = db_session.scalar(select(SyncOperation))
    assert len(record.request_fingerprint) == 64
    assert "Fingerprint private title" not in record.request_fingerprint
    assert record.request_fingerprint != operation["title"]


def test_same_note_create_update_delete_batch_runs_in_submitted_order(client, db_session) -> None:
    headers = create_user_headers(client)
    note_id = uuid4()
    operations = [
        create_operation(note_id=note_id, title="Version one"),
        {
            "operation_id": str(uuid4()),
            "type": "update",
            "note_id": str(note_id),
            "base_version": 1,
            "title": "Version two",
        },
        {
            "operation_id": str(uuid4()),
            "type": "delete",
            "note_id": str(note_id),
            "base_version": 2,
        },
    ]

    response = push(client, headers, operations)

    assert response.status_code == 200
    assert [result["operation_id"] for result in response.json()["results"]] == [
        operation["operation_id"] for operation in operations
    ]
    assert [result["outcome"] for result in response.json()["results"]] == [
        "applied",
        "applied",
        "applied",
    ]
    assert [result["note_version"] for result in response.json()["results"]] == [1, 2, 3]
    assert [result["sync_sequence"] for result in response.json()["results"]] == [1, 2, 3]
    assert client.get(f"/api/v1/notes/{note_id}", headers=headers).status_code == 404

    stored_note = db_session.get(Note, note_id)
    changes = list(db_session.scalars(select(NoteChange).order_by(NoteChange.sequence)))
    assert stored_note.version == 3
    assert stored_note.deleted_at is not None
    assert stored_note.title == ""
    assert stored_note.content == ""
    assert [change.change_type for change in changes] == ["created", "updated", "deleted"]


def test_stale_updates_and_deletes_are_durable_conflicts_without_sequences(
    client,
    db_session,
) -> None:
    headers = create_user_headers(client)
    note = create_note(client, headers, title="Current")
    operations = [
        {
            "operation_id": str(uuid4()),
            "type": "update",
            "note_id": note["id"],
            "base_version": 9,
            "title": "Stale update",
        },
        {
            "operation_id": str(uuid4()),
            "type": "delete",
            "note_id": note["id"],
            "base_version": 9,
        },
    ]

    response = push(client, headers, operations)

    assert response.status_code == 200
    assert [result["outcome"] for result in response.json()["results"]] == [
        "conflict",
        "conflict",
    ]
    assert [result["note_version"] for result in response.json()["results"]] == [1, 1]
    assert [result["sync_sequence"] for result in response.json()["results"]] == [None, None]
    assert all(result["replayed"] is False for result in response.json()["results"])

    owner = db_session.scalar(select(User).where(User.email == "reader@example.com"))
    db_session.expire_all()
    assert db_session.get(User, owner.id).sync_sequence == 1
    assert db_session.scalar(select(func.count()).select_from(NoteChange)) == 1
    assert db_session.scalar(select(func.count()).select_from(SyncOperation)) == 2


def test_deleted_note_operations_are_not_found_and_cannot_resurrect(client, db_session) -> None:
    headers = create_user_headers(client)
    note = create_note(client, headers)
    assert client.delete(f"/api/v1/notes/{note['id']}", headers=headers).status_code == 204
    operations = [
        {
            "operation_id": str(uuid4()),
            "type": "update",
            "note_id": note["id"],
            "base_version": 2,
            "title": "Resurrected",
        },
        {
            "operation_id": str(uuid4()),
            "type": "delete",
            "note_id": note["id"],
            "base_version": 2,
        },
    ]

    response = push(client, headers, operations)

    assert response.status_code == 200
    assert [result["outcome"] for result in response.json()["results"]] == [
        "not_found",
        "not_found",
    ]
    assert all(result["note_version"] is None for result in response.json()["results"])
    assert all(result["sync_sequence"] is None for result in response.json()["results"])
    owner = db_session.scalar(select(User).where(User.email == "reader@example.com"))
    db_session.expire_all()
    assert db_session.get(User, owner.id).sync_sequence == 2
    assert db_session.get(Note, UUID(note["id"])).deleted_at is not None


def test_reusing_operation_id_with_changed_payload_returns_explicit_error(
    client,
    db_session,
) -> None:
    headers = create_user_headers(client)
    operation = create_operation(title="Original")
    assert push(client, headers, [operation]).status_code == 200
    changed = {**operation, "title": "Different payload"}

    response = push(client, headers, [changed])

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "operation_id_reused"
    assert response.json()["detail"]["operation_id"] == operation["operation_id"]
    assert "Different payload" not in response.text
    assert db_session.scalar(select(func.count()).select_from(SyncOperation)) == 1
    assert db_session.scalar(select(func.count()).select_from(NoteChange)) == 1


def test_structurally_invalid_batches_are_rejected_before_processing(client, db_session) -> None:
    headers = create_user_headers(client)
    valid = create_operation(title="Must not be processed")
    invalid_batches = [
        {"operations": []},
        {"operations": [create_operation() for _ in range(51)]},
        {
            "operations": [
                valid,
                {
                    "operation_id": str(uuid4()),
                    "type": "update",
                    "note_id": str(uuid4()),
                    "title": "Missing base version",
                },
            ]
        },
        {"operations": [{**create_operation(), "base_version": 1}]},
        {
            "operations": [
                {
                    "operation_id": str(uuid4()),
                    "type": "update",
                    "note_id": str(uuid4()),
                    "base_version": 1,
                }
            ]
        },
        {
            "operations": [
                {
                    "operation_id": str(uuid4()),
                    "type": "delete",
                    "note_id": str(uuid4()),
                    "base_version": 1,
                    "content": "forbidden",
                }
            ]
        },
    ]

    for batch in invalid_batches:
        response = client.post("/api/v1/sync/push", headers=headers, json=batch)
        assert response.status_code == 422, response.text

    assert db_session.scalar(select(func.count()).select_from(Note)) == 0
    assert db_session.scalar(select(func.count()).select_from(NoteChange)) == 0
    assert db_session.scalar(select(func.count()).select_from(SyncOperation)) == 0


def test_duplicate_operation_ids_inside_batch_reject_the_entire_batch(client, db_session) -> None:
    headers = create_user_headers(client)
    repeated_id = uuid4()
    operations = [
        create_operation(operation_id=repeated_id, title="First"),
        create_operation(operation_id=repeated_id, title="Second"),
    ]

    response = push(client, headers, operations)

    assert response.status_code == 422
    assert db_session.scalar(select(func.count()).select_from(Note)) == 0
    assert db_session.scalar(select(func.count()).select_from(SyncOperation)) == 0


def test_partial_success_preserves_order_and_only_applied_operations_consume_sequences(
    client,
    db_session,
) -> None:
    headers = create_user_headers(client)
    first_note_id = uuid4()
    second_note_id = uuid4()
    operations = [
        {
            "operation_id": str(uuid4()),
            "type": "update",
            "note_id": str(uuid4()),
            "base_version": 1,
            "title": "Missing",
        },
        create_operation(note_id=first_note_id, title="First applied"),
        {
            "operation_id": str(uuid4()),
            "type": "update",
            "note_id": str(first_note_id),
            "base_version": 9,
            "title": "Stale",
        },
        create_operation(note_id=second_note_id, title="Second applied"),
    ]

    response = push(client, headers, operations)

    assert response.status_code == 200
    results = response.json()["results"]
    assert [result["operation_id"] for result in results] == [
        operation["operation_id"] for operation in operations
    ]
    assert [result["outcome"] for result in results] == [
        "not_found",
        "applied",
        "conflict",
        "applied",
    ]
    assert [result["sync_sequence"] for result in results] == [None, 1, None, 2]
    owner = db_session.scalar(select(User).where(User.email == "reader@example.com"))
    db_session.expire_all()
    assert db_session.get(User, owner.id).sync_sequence == 2
    assert db_session.scalar(select(func.count()).select_from(NoteChange)) == 2
    assert db_session.scalar(select(func.count()).select_from(SyncOperation)) == 4


def test_conflict_retry_remains_stable_after_note_changes(client, db_session) -> None:
    headers = create_user_headers(client)
    create = create_operation()
    assert push(client, headers, [create]).status_code == 200
    conflict = {
        "operation_id": str(uuid4()),
        "type": "update",
        "note_id": create["note_id"],
        "base_version": 9,
        "title": "Stale",
    }
    first_conflict = push(client, headers, [conflict]).json()["results"][0]
    valid_update = {
        "operation_id": str(uuid4()),
        "type": "update",
        "note_id": create["note_id"],
        "base_version": 1,
        "title": "Version two",
    }
    assert push(client, headers, [valid_update]).json()["results"][0]["outcome"] == "applied"

    replay = push(client, headers, [conflict]).json()["results"][0]

    assert first_conflict == {
        "operation_id": conflict["operation_id"],
        "outcome": "conflict",
        "note_version": 1,
        "sync_sequence": None,
        "replayed": False,
    }
    assert replay == {**first_conflict, "replayed": True}
    owner = db_session.scalar(select(User).where(User.email == "reader@example.com"))
    db_session.expire_all()
    assert db_session.get(User, owner.id).sync_sequence == 2


def test_not_found_retry_remains_stable_after_note_is_created(client, db_session) -> None:
    headers = create_user_headers(client)
    note_id = uuid4()
    missing = {
        "operation_id": str(uuid4()),
        "type": "update",
        "note_id": str(note_id),
        "base_version": 1,
        "title": "Missing",
    }
    first_missing = push(client, headers, [missing]).json()["results"][0]
    create = create_operation(note_id=note_id, title="Created later")
    assert push(client, headers, [create]).json()["results"][0]["outcome"] == "applied"

    replay = push(client, headers, [missing]).json()["results"][0]

    assert first_missing["outcome"] == "not_found"
    assert first_missing["note_version"] is None
    assert first_missing["sync_sequence"] is None
    assert first_missing["replayed"] is False
    assert replay == {**first_missing, "replayed": True}
    owner = db_session.scalar(select(User).where(User.email == "reader@example.com"))
    db_session.expire_all()
    assert db_session.get(User, owner.id).sync_sequence == 1


def test_create_collisions_do_not_overwrite_or_resurrect_notes(client, db_session) -> None:
    alice_headers = create_user_headers(client, "alice@example.com")
    bob_headers = create_user_headers(client, "bob@example.com")
    active = create_note(client, alice_headers, title="Alice private", content="Secret")
    active_collision = create_operation(note_id=UUID(active["id"]), title="Overwrite")

    active_response = push(client, alice_headers, [active_collision]).json()["results"][0]
    assert active_response["outcome"] == "conflict"
    assert active_response["note_version"] == 1
    assert active_response["sync_sequence"] is None

    assert client.delete(f"/api/v1/notes/{active['id']}", headers=alice_headers).status_code == 204
    tombstone_collision = create_operation(note_id=UUID(active["id"]), title="Resurrect")
    tombstone_response = push(client, alice_headers, [tombstone_collision]).json()["results"][0]
    assert tombstone_response["outcome"] == "conflict"
    assert tombstone_response["note_version"] == 2
    assert tombstone_response["sync_sequence"] is None

    hidden_collision = create_operation(note_id=UUID(active["id"]), title="Bob collision")
    hidden_response = push(client, bob_headers, [hidden_collision]).json()["results"][0]
    assert hidden_response["outcome"] == "not_found"
    assert hidden_response["note_version"] is None
    assert hidden_response["sync_sequence"] is None
    assert "Alice private" not in str(hidden_response)
    assert "Secret" not in str(hidden_response)

    users = {
        user.email: user
        for user in db_session.scalars(
            select(User).where(User.email.in_(["alice@example.com", "bob@example.com"]))
        )
    }
    db_session.expire_all()
    assert db_session.get(User, users["alice@example.com"].id).sync_sequence == 2
    assert db_session.get(User, users["bob@example.com"].id).sync_sequence == 0
    assert db_session.get(Note, UUID(active["id"])).deleted_at is not None


def test_operation_ids_are_owner_scoped_and_cross_user_mutations_are_not_found(
    client,
    db_session,
) -> None:
    alice_headers = create_user_headers(client, "alice@example.com")
    bob_headers = create_user_headers(client, "bob@example.com")
    shared_operation_id = uuid4()
    alice_create = create_operation(operation_id=shared_operation_id, title="Alice")
    bob_create = create_operation(operation_id=shared_operation_id, title="Bob")
    assert push(client, alice_headers, [alice_create]).json()["results"][0]["outcome"] == "applied"
    assert push(client, bob_headers, [bob_create]).json()["results"][0]["outcome"] == "applied"

    intrusion = {
        "operation_id": str(uuid4()),
        "type": "update",
        "note_id": alice_create["note_id"],
        "base_version": 1,
        "title": "Intrusion",
    }
    hidden = push(client, bob_headers, [intrusion]).json()["results"][0]

    assert hidden["outcome"] == "not_found"
    assert hidden["note_version"] is None
    assert hidden["sync_sequence"] is None
    alice_note = client.get(
        f"/api/v1/notes/{alice_create['note_id']}", headers=alice_headers
    ).json()
    assert alice_note["title"] == "Alice"

    users = {
        user.email: user
        for user in db_session.scalars(
            select(User).where(User.email.in_(["alice@example.com", "bob@example.com"]))
        )
    }
    db_session.expire_all()
    assert db_session.get(User, users["alice@example.com"].id).sync_sequence == 1
    assert db_session.get(User, users["bob@example.com"].id).sync_sequence == 1
    assert db_session.scalar(select(func.count()).select_from(SyncOperation)) == 3
