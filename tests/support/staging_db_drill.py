"""Synthetic API assertions for scripts/check-staging-db's isolated restore drill."""

import argparse
import os
from uuid import NAMESPACE_URL, uuid5

from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from app.core.sync_history import GENERATION_HEADER, HistoryUnavailable
from app.db.session import engine
from app.main import app

EMAIL = "restore-drill@example.com"
API = "/api/v1"


def synthetic_id(name: str) -> str:
    return str(uuid5(NAMESPACE_URL, f"relaynote-staging-db-drill/{name}"))


NOTE = synthetic_id("common-note")
LOST_NOTE = synthetic_id("acknowledged-after-backup")
ALTERNATE_NOTE = synthetic_id("alternate-note")


def authenticate(client: TestClient, *, register: bool = False) -> None:
    password = os.environ["LAB_ACCOUNT_PASSWORD"]
    if register:
        created = client.post(f"{API}/auth/register", json={"email": EMAIL, "password": password})
        assert created.status_code == 201
    response = client.post(f"{API}/auth/login", data={"username": EMAIL, "password": password})
    assert response.status_code == 200
    client.headers["Authorization"] = "Bearer " + response.json()["access_token"]
    snapshot = client.get(f"{API}/sync/bootstrap")
    assert snapshot.status_code == 200
    client.headers[GENERATION_HEADER] = snapshot.json()["generation"]


def push(
    client: TestClient,
    operation: str,
    kind: str,
    note: str,
    expected_sequence: int,
    *,
    version: int = 1,
    replayed: bool = False,
    **fields: object,
) -> None:
    operation_id = synthetic_id(operation)
    response = client.post(
        f"{API}/sync/push",
        json={
            "operations": [{"operation_id": operation_id, "type": kind, "note_id": note, **fields}]
        },
    )
    assert response.status_code == 200
    result = response.json()["results"]
    assert len(result) == 1
    assert result[0]["operation_id"] == operation_id
    assert result[0]["outcome"] == "applied"
    assert result[0]["note_version"] == version
    assert result[0]["sync_sequence"] == expected_sequence
    assert result[0]["replayed"] is replayed


def assert_runtime_denials() -> None:
    with engine.connect() as connection:
        role = connection.execute(
            text(
                "SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication, "
                "rolbypassrls, pg_has_role(current_user, 'relaynote_migration', 'MEMBER') "
                "FROM pg_roles WHERE rolname = current_user"
            )
        ).one()
        assert tuple(role) == ("relaynote_runtime", False, False, False, False, False, False)
    commands = (
        "CREATE TABLE public.unauthorized (id integer)",
        "CREATE TEMP TABLE unauthorized (id integer)",
        "CREATE SCHEMA unauthorized",
        "CREATE ROLE unauthorized",
        "ALTER TABLE public.notes ADD COLUMN unauthorized integer",
        "TRUNCATE public.notes",
        "DELETE FROM public.notes WHERE false",
        "UPDATE public.users SET minimum_valid_cursor = 0 WHERE false",
        "UPDATE public.sync_operations SET outcome = 'applied' WHERE false",
        "SELECT version_num FROM public.alembic_version",
        "SET ROLE relaynote_migration",
        "UPDATE public.sync_generation SET generation = generation",
    )
    for statement in commands:
        try:
            with engine.begin() as connection:
                connection.execute(text(statement))
                raise AssertionError(f"runtime unexpectedly permitted: {statement}")
        except DBAPIError as error:
            assert error.orig.sqlstate == "42501", f"unexpected SQLSTATE for {statement}"
    print(f"Runtime role attributes verified, {len(commands)} privileged statements denied.")


def assert_note(client: TestClient, note: str, title: str, version: int) -> None:
    response = client.get(f"{API}/notes/{note}")
    assert response.status_code == 200
    assert response.json()["version"] == version
    assert response.json()["title"] == title


def before_backup(client: TestClient) -> None:
    assert_runtime_denials()
    authenticate(client, register=True)
    assert client.get("/ready").status_code == 200
    push(client, "initial-create", "create", NOTE, 1, title="Before backup")
    assert_note(client, NOTE, "Before backup", 1)
    response = client.get(f"{API}/sync/bootstrap")
    assert response.status_code == 200
    assert response.json()["snapshot_sequence"] == 1
    assert [note["id"] for note in response.json()["notes"]] == [NOTE]
    print("Runtime API login, push, note hydration and bootstrap succeeded at cursor 1.")


def after_backup(client: TestClient) -> None:
    authenticate(client)
    push(
        client, "original-update", "update", NOTE, 2, version=2, base_version=1, title="Original v2"
    )
    push(client, "original-create", "create", LOST_NOTE, 3, title="Original acknowledged note")
    changes = client.get(f"{API}/sync/changes", params={"after_sequence": 1})
    assert changes.status_code == 200
    assert changes.json()["next_sequence"] == 3
    assert [event["sequence"] for event in changes.json()["changes"]] == [2, 3]
    assert_note(client, NOTE, "Original v2", 2)
    assert_note(client, LOST_NOTE, "Original acknowledged note", 1)
    print("The live timeline acknowledged two post-backup writes and client cursor 3.")


def restored(client: TestClient) -> None:
    authenticate(client)
    previous = os.environ["LAB_OLD_GENERATION"]
    current = client.headers[GENERATION_HEADER]
    assert previous != current
    stale_headers = {GENERATION_HEADER: previous}
    assert_note(client, NOTE, "Before backup", 1)
    assert client.get(f"{API}/notes/{LOST_NOTE}").status_code == 404

    def operation(name: str, kind: str, note: str, **fields: object) -> dict:
        return {"operation_id": synthetic_id(name), "type": kind, "note_id": note, **fields}

    def stale(response) -> None:
        assert response.status_code == 409
        assert response.json()["detail"] == {
            "code": "sync_generation_mismatch",
            "generation": current,
        }

    saved = operation("initial-create", "create", NOTE, title="Before backup")
    lost = operation("original-create", "create", LOST_NOTE, title="Original acknowledged note")
    receipt = client.post(f"{API}/sync/recovery/receipts", json={"operations": [saved, lost]})
    assert receipt.status_code == 200
    assert [record["operation_id"] for record in receipt.json()["receipts"]] == [
        saved["operation_id"]
    ]
    stale(client.get(f"{API}/sync/changes", params={"after_sequence": 3}, headers=stale_headers))
    stale(
        client.get(
            f"{API}/sync/changes",
            params={"after_sequence": 1, "snapshot_sequence": 3},
            headers=stale_headers,
        )
    )
    print("Restore preserved a pre-backup receipt and rejected stale cursors.")

    push(
        client,
        "alternate-update",
        "update",
        NOTE,
        2,
        version=2,
        base_version=1,
        title="Alternate v2",
    )
    push(client, "alternate-create", "create", ALTERNATE_NOTE, 3, title="Alternate note")
    stale(client.get(f"{API}/sync/changes", params={"after_sequence": 3}, headers=stale_headers))
    stale(client.get(f"{API}/notes/{NOTE}", headers=stale_headers))

    # Reconnecting devices have distinct cookies/transport state and the same recovered account.
    with TestClient(
        app, headers={"Authorization": client.headers["Authorization"], **stale_headers}
    ) as old_device:
        for op in (
            lost,
            operation("old-device-update", "update", NOTE, base_version=2, title="Discarded v2"),
            operation("old-device-delete", "delete", NOTE, base_version=2),
            operation("old-device-create", "create", synthetic_id("offline"), title="Offline"),
        ):
            stale(old_device.post(f"{API}/sync/push", json={"operations": [op]}))
        stale(old_device.delete(f"{API}/notes/{NOTE}"))

    assert_note(client, NOTE, "Alternate v2", 2)
    assert client.get(f"{API}/notes/{LOST_NOTE}").status_code == 404
    assert client.get(f"{API}/sync/bootstrap").json()["snapshot_sequence"] == 3
    assert client.post(f"{API}/sync/recovery/receipts", json={"operations": [lost]}).json() == {
        "receipts": []
    }

    del client.headers[GENERATION_HEADER]
    for method, url, body in (
        ("POST", f"{API}/sync/push", {"operations": [lost]}),
        ("POST", f"{API}/notes", {"title": "Legacy note"}),
        ("PATCH", f"{API}/notes/{NOTE}", {"title": "Legacy edit", "base_version": 2}),
        ("DELETE", f"{API}/notes/{NOTE}", None),
    ):
        response = client.request(method, url, json=body)
        assert response.status_code == 428 and response.json()["detail"] == {
            "code": "sync_generation_required"
        }
    client.headers[GENERATION_HEADER] = current
    push(
        client,
        "new-generation-update",
        "update",
        NOTE,
        4,
        version=3,
        base_version=2,
        title="Current generation v3",
    )
    response = client.get(f"{API}/sync/changes", params={"after_sequence": 3})
    assert response.status_code == 200
    assert response.json()["next_sequence"] == 4
    assert [event["sequence"] for event in response.json()["changes"]] == [4]
    assert_note(client, NOTE, "Current generation v3", 3)
    print("Reused sequences and versions fenced. Stale mutations had no effect.")
    print("Legacy writes denied; current-generation synchronization continued at sequence 4.")


def startup_closed() -> None:
    try:
        with TestClient(app):
            raise AssertionError("an unverifiable history allowed startup")
    except HistoryUnavailable:
        print("Unverifiable history blocked startup.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    stages = {"before_backup": before_backup, "after_backup": after_backup, "restored": restored}
    parser.add_argument("stage", choices=[*stages, "startup_closed"])
    args = parser.parse_args()
    expected_database = (
        "relaynote_restore_test" if args.stage == "restored" else "relaynote_staging_test"
    )
    if (
        os.getenv("ENVIRONMENT") != "test"
        or engine.url.get_backend_name() != "postgresql"
        or engine.url.database != expected_database
        or engine.url.username != "relaynote_runtime"
    ):
        parser.error("the drill requires its disposable PostgreSQL database and runtime role")
    if args.stage == "startup_closed":
        startup_closed()
    else:
        with TestClient(app) as client:
            stages[args.stage](client)
