from tests.helpers import create_note, create_user_headers


def test_note_mutations_require_authentication(client) -> None:
    from uuid import uuid4

    create = client.post("/api/v1/notes", json={"title": "Private", "content": "Note"})
    update = client.patch(
        f"/api/v1/notes/{uuid4()}",
        json={"version": 1, "title": "Changed"},
    )
    delete = client.delete(f"/api/v1/notes/{uuid4()}")

    assert create.status_code == 401
    assert update.status_code == 401
    assert delete.status_code == 401


def test_users_only_list_their_own_notes(client) -> None:
    alice_headers = create_user_headers(client, "alice@example.com")
    bob_headers = create_user_headers(client, "bob@example.com")
    alice_note = create_note(client, alice_headers, title="Alice private note")
    bob_note = create_note(client, bob_headers, title="Bob private note")

    alice_notes = client.get("/api/v1/notes", headers=alice_headers).json()
    bob_notes = client.get("/api/v1/notes", headers=bob_headers).json()

    assert [note["id"] for note in alice_notes] == [alice_note["id"]]
    assert [note["id"] for note in bob_notes] == [bob_note["id"]]


def test_cross_user_read_update_and_delete_are_hidden(client) -> None:
    owner_headers = create_user_headers(client, "owner@example.com")
    attacker_headers = create_user_headers(client, "attacker@example.com")
    note = create_note(client, owner_headers)
    note_url = f"/api/v1/notes/{note['id']}"

    read = client.get(note_url, headers=attacker_headers)
    update = client.patch(
        note_url,
        headers=attacker_headers,
        json={"version": 1, "title": "Taken over"},
    )
    delete = client.delete(note_url, headers=attacker_headers)

    assert read.status_code == 404
    assert update.status_code == 404
    assert delete.status_code == 404

    unchanged = client.get(note_url, headers=owner_headers)
    assert unchanged.status_code == 200
    assert unchanged.json()["title"] == note["title"]
    assert unchanged.json()["version"] == 1
