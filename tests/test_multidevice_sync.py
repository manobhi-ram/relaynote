from copy import deepcopy
from uuid import uuid4

import pytest
from sqlalchemy import select

from app.models.user import User
from app.services import sync as sync_service
from tests.conftest import test_engine
from tests.helpers import create_user_headers, login_user
from tests.support.sync_device import (
    BootstrapUnavailable,
    DeviceError,
    LocalCommitError,
    LostPushResponse,
    SimulatedDevice,
)

pytestmark = pytest.mark.postgresql


@pytest.fixture(autouse=True)
def require_postgresql() -> None:
    if test_engine.dialect.name != "postgresql":
        pytest.skip("multi-device synchronization requires TEST_DATABASE_URL")


def same_user_devices(client, email: str):
    first_headers = create_user_headers(client, email)
    second_headers = {"Authorization": f"Bearer {login_user(client, email)}"}
    return (
        SimulatedDevice(client, first_headers, name=f"{email}-a"),
        SimulatedDevice(client, second_headers, name=f"{email}-b"),
    )


def seed_synced_note(device_a, device_b, *, title: str = "Shared", content: str = "Version one"):
    device_a.bootstrap()
    device_b.bootstrap()
    operation = device_a.queue_create(title, content)
    device_a.push_pending()
    device_b.pull_changes()
    return operation.note_id


def test_a_device_a_create_reaches_device_b(client) -> None:
    device_a, device_b = same_user_devices(client, "scenario-a@example.com")
    device_a.bootstrap()
    device_b.bootstrap()
    operation = device_a.queue_create("Created by A", "Shared body")

    device_a.push_pending()
    changes = device_b.pull_changes()

    assert [change["change_type"] for change in changes] == ["created"]
    assert device_b.state.notes[operation.note_id].title == "Created by A"
    assert device_b.state.notes[operation.note_id].content == "Shared body"
    assert device_b.state.notes[operation.note_id].version == 1
    assert device_b.state.cursor == 1


def test_b_device_a_update_reaches_device_b(client) -> None:
    device_a, device_b = same_user_devices(client, "scenario-b@example.com")
    note_id = seed_synced_note(device_a, device_b)
    device_a.queue_update(note_id, content="Version two")

    device_a.push_pending()
    device_b.pull_changes()

    assert device_b.state.notes[note_id].content == "Version two"
    assert device_b.state.notes[note_id].version == 2
    assert device_b.state.cursor == 2


def test_c_device_a_delete_removes_device_b_note(client) -> None:
    device_a, device_b = same_user_devices(client, "scenario-c@example.com")
    note_id = seed_synced_note(device_a, device_b)
    device_a.queue_delete(note_id)

    device_a.push_pending()
    device_b.pull_changes()

    assert note_id not in device_b.state.notes
    assert note_id not in device_b.state.server_notes
    assert device_b.state.cursor == 2


def test_d_two_edits_from_one_base_leave_loser_as_explicit_conflict(client) -> None:
    device_a, device_b = same_user_devices(client, "scenario-d@example.com")
    note_id = seed_synced_note(device_a, device_b)
    device_a.queue_update(note_id, content="A wins")
    losing_operation = device_b.queue_update(note_id, content="B remains recoverable")

    winner = device_a.push_pending()
    loser = device_b.push_pending()

    assert winner[0]["outcome"] == "applied"
    assert loser[0]["outcome"] == "conflict"
    assert loser[0]["note_version"] == 2
    conflict = device_b.state.conflicts[losing_operation.operation_id]
    assert conflict.operation == losing_operation
    assert conflict.operation.content == "B remains recoverable"
    assert conflict.current_note is not None
    assert conflict.current_note.content == "A wins"
    assert device_b.state.notes[note_id].content == "B remains recoverable"


def test_e_offline_create_keeps_stable_client_identifiers_on_reconnect(client) -> None:
    device, _ = same_user_devices(client, "scenario-e@example.com")
    device.bootstrap()
    note_id = uuid4()
    operation_id = uuid4()
    operation = device.queue_create(
        "Offline draft",
        "Written without a connection",
        note_id=note_id,
        operation_id=operation_id,
    )

    result = device.push_pending()

    assert operation.note_id == note_id
    assert operation.operation_id == operation_id
    assert result[0]["operation_id"] == str(operation_id)
    assert result[0]["outcome"] == "applied"
    assert device.state.notes[note_id].version == 1
    assert device.state.pending == []


def test_f_lost_push_response_retries_the_same_operation_without_duplication(client) -> None:
    device, observer = same_user_devices(client, "scenario-f@example.com")
    device.bootstrap()
    observer.bootstrap()
    operation = device.queue_create("Created despite lost response")

    with pytest.raises(LostPushResponse):
        device.push_pending(lose_response=True)

    assert device.state.pending == [operation]
    result = device.push_pending()
    observer.pull_changes()

    assert result[0]["outcome"] == "applied"
    assert result[0]["replayed"] is True
    assert result[0]["sync_sequence"] == 1
    assert observer.state.cursor == 1
    assert list(observer.state.notes) == [operation.note_id]


def test_push_result_commit_failure_replays_without_duplicate_mutation(client) -> None:
    device, observer = same_user_devices(client, "push-commit-failure@example.com")
    device.bootstrap()
    observer.bootstrap()
    operation = device.queue_create("Server acknowledged before local failure")
    device.storage.fail_next_commit = True

    with pytest.raises(LocalCommitError):
        device.push_pending()

    assert device.state.pending == [operation]
    assert device.state.notes[operation.note_id].version == 0

    replay = device.push_pending()
    changes = observer.pull_changes()

    assert replay[0]["replayed"] is True
    assert replay[0]["sync_sequence"] == 1
    assert [change["sequence"] for change in changes] == [1]
    assert observer.state.notes[operation.note_id].version == 1


def test_g_crash_before_local_pull_commit_does_not_advance_cursor(client) -> None:
    writer, recovering_device = same_user_devices(client, "scenario-g@example.com")
    writer.bootstrap()
    recovering_device.bootstrap()
    operation = writer.queue_create("Survives client crash")
    writer.push_pending()
    durable_before_pull = deepcopy(recovering_device.state)
    recovering_device.storage.fail_next_commit = True

    with pytest.raises(LocalCommitError):
        recovering_device.pull_changes()

    assert recovering_device.state == durable_before_pull
    restarted_device = SimulatedDevice(
        client,
        recovering_device.headers,
        name="scenario-g-restarted",
        storage=recovering_device.storage,
    )
    restarted_device.pull_changes()
    assert restarted_device.state.cursor == 1
    assert restarted_device.state.notes[operation.note_id].title == "Survives client crash"


def test_h_pinned_pagination_defers_concurrent_write_to_next_round(client) -> None:
    writer, reader = same_user_devices(client, "scenario-h@example.com")
    writer.bootstrap()
    reader.bootstrap()
    initial_ids = [writer.queue_create(f"Initial {index}").note_id for index in range(3)]
    writer.push_pending()
    concurrent_note_id = None

    def write_after_first_page(device, page_number, body):
        nonlocal concurrent_note_id
        del device, body
        if page_number == 1:
            concurrent_note_id = writer.queue_create("Committed during pagination").note_id
            writer.push_pending()

    first_round = reader.pull_changes(limit=1, after_page_commit=write_after_first_page)

    assert [change["sequence"] for change in first_round] == [1, 2, 3]
    assert reader.state.cursor == 3
    assert set(reader.state.notes) == set(initial_ids)
    assert concurrent_note_id not in reader.state.notes

    next_round = reader.pull_changes(limit=1)
    assert [change["sequence"] for change in next_round] == [4]
    assert reader.state.cursor == 4
    assert reader.state.notes[concurrent_note_id].title == "Committed during pagination"


def test_restart_after_second_page_failure_resumes_pinned_snapshot(client) -> None:
    writer, reader = same_user_devices(client, "page-recovery@example.com")
    writer.bootstrap()
    reader.bootstrap()
    initial_ids = [writer.queue_create(f"Initial {index}").note_id for index in range(3)]
    writer.push_pending()
    commit_attempts = 0
    concurrent_note_id = None

    def fail_second_page(device, staged, body):
        nonlocal commit_attempts
        del staged, body
        commit_attempts += 1
        if commit_attempts == 2:
            device.storage.fail_next_commit = True

    def write_after_first_page(device, page_number, body):
        nonlocal concurrent_note_id
        del device, body
        if page_number == 1:
            concurrent_note_id = writer.queue_create("Above pinned snapshot").note_id
            writer.push_pending()

    with pytest.raises(LocalCommitError):
        reader.pull_changes(
            limit=1,
            before_local_commit=fail_second_page,
            after_page_commit=write_after_first_page,
        )

    assert reader.state.cursor == 1
    assert reader.state.active_snapshot_sequence == 3
    restarted = SimulatedDevice(
        client,
        reader.headers,
        name="page-recovery-restarted",
        storage=reader.storage,
    )

    resumed = restarted.pull_changes(limit=1)

    assert [change["sequence"] for change in resumed] == [2, 3]
    assert restarted.state.cursor == 3
    assert restarted.state.active_snapshot_sequence is None
    assert set(restarted.state.notes) == set(initial_ids)
    assert concurrent_note_id not in restarted.state.notes

    later = restarted.pull_changes(limit=1)
    assert [change["sequence"] for change in later] == [4]
    assert concurrent_note_id in restarted.state.notes


def test_i_multiple_updates_and_delete_before_pull_end_as_tombstone(client) -> None:
    writer, reader = same_user_devices(client, "scenario-i@example.com")
    writer.bootstrap()
    reader.bootstrap()
    create = writer.queue_create("Version one", "One")
    writer.push_pending()
    writer.queue_update(create.note_id, content="Two")
    writer.push_pending()
    writer.queue_update(create.note_id, content="Three")
    writer.push_pending()
    writer.queue_delete(create.note_id)
    writer.push_pending()

    changes = reader.pull_changes(limit=2)

    assert [change["sequence"] for change in changes] == [1, 2, 3, 4]
    assert [change["change_type"] for change in changes] == [
        "created",
        "updated",
        "updated",
        "deleted",
    ]
    assert create.note_id not in reader.state.notes
    assert reader.state.cursor == 4


def test_j_expired_cursor_reconciles_with_full_bootstrap(client, db_session) -> None:
    writer, stale_device = same_user_devices(client, "scenario-j@example.com")
    writer.bootstrap()
    stale_device.bootstrap()
    note_ids = [writer.queue_create(f"Retained {index}").note_id for index in range(2)]
    writer.push_pending()
    owner = db_session.scalar(select(User).where(User.email == "scenario-j@example.com"))
    owner.minimum_valid_cursor = 1
    db_session.commit()

    stale_device.reconcile(pull_limit=1)

    assert stale_device.state.cursor == 2
    assert stale_device.state.bootstrapped is True
    assert stale_device.state.requires_rebootstrap is False
    assert set(stale_device.state.notes) == set(note_ids)


def test_k_pending_edit_survives_remote_pull_and_push_conflict(client) -> None:
    device_a, device_b = same_user_devices(client, "scenario-k@example.com")
    note_id = seed_synced_note(device_a, device_b)
    pending = device_b.queue_update(note_id, content="B offline edit")
    device_a.queue_update(note_id, content="A remote edit")
    device_a.push_pending()

    device_b.pull_changes()

    assert device_b.state.pending == [pending]
    assert device_b.state.notes[note_id].content == "B offline edit"
    assert device_b.state.server_notes[note_id].content == "A remote edit"
    result = device_b.push_pending()
    conflict = device_b.state.conflicts[pending.operation_id]
    assert result[0]["outcome"] == "conflict"
    assert conflict.operation.content == "B offline edit"
    assert conflict.current_note is not None
    assert conflict.current_note.content == "A remote edit"
    assert device_b.state.notes[note_id].content == "B offline edit"


def test_l_independent_users_never_exchange_notes_or_events(client) -> None:
    alice_headers = create_user_headers(client, "scenario-l-alice@example.com")
    bob_headers = create_user_headers(client, "scenario-l-bob@example.com")
    alice = SimulatedDevice(client, alice_headers, name="alice-device")
    bob = SimulatedDevice(client, bob_headers, name="bob-device")
    alice.bootstrap()
    bob.bootstrap()
    alice_note = alice.queue_create("Alice private", "Never for Bob")
    bob_note = bob.queue_create("Bob private", "Never for Alice")
    alice.push_pending()
    bob.push_pending()

    alice_changes = alice.pull_changes()
    bob_changes = bob.pull_changes()

    assert [change["note_id"] for change in alice_changes] == [str(alice_note.note_id)]
    assert [change["note_id"] for change in bob_changes] == [str(bob_note.note_id)]
    assert alice_note.note_id in alice.state.notes
    assert bob_note.note_id not in alice.state.notes
    assert bob_note.note_id in bob.state.notes
    assert alice_note.note_id not in bob.state.notes
    assert alice.state.cursor == 1
    assert bob.state.cursor == 1


def test_hydration_can_return_newer_current_state_without_historical_claim(client) -> None:
    writer, reader = same_user_devices(client, "hydration-newer@example.com")
    writer.bootstrap()
    reader.bootstrap()
    create = writer.queue_create("Initial", "Version one")
    writer.push_pending()
    updated = False

    def update_before_hydration(device, change):
        nonlocal updated
        del device, change
        if not updated:
            updated = True
            writer.queue_update(create.note_id, content="Version two")
            writer.push_pending()

    first_round = reader.pull_changes(before_hydrate=update_before_hydration)

    assert [change["sequence"] for change in first_round] == [1]
    assert reader.state.cursor == 1
    assert reader.state.notes[create.note_id].version == 2
    assert reader.state.notes[create.note_id].content == "Version two"
    second_round = reader.pull_changes()
    assert [change["sequence"] for change in second_round] == [2]
    assert reader.state.cursor == 2


def test_hydration_404_after_metadata_applies_current_deletion_safely(client) -> None:
    writer, reader = same_user_devices(client, "hydration-deleted@example.com")
    writer.bootstrap()
    reader.bootstrap()
    create = writer.queue_create("Transient", "Soon deleted")
    writer.push_pending()
    deleted = False

    def delete_before_hydration(device, change):
        nonlocal deleted
        del device, change
        if not deleted:
            deleted = True
            writer.queue_delete(create.note_id)
            writer.push_pending()

    first_round = reader.pull_changes(before_hydrate=delete_before_hydration)

    assert [change["sequence"] for change in first_round] == [1]
    assert reader.state.cursor == 1
    assert create.note_id not in reader.state.notes
    second_round = reader.pull_changes()
    assert [change["sequence"] for change in second_round] == [2]
    assert reader.state.cursor == 2
    assert create.note_id not in reader.state.notes


def test_expired_cursor_then_oversized_bootstrap_preserves_pending_local_state(
    client,
    db_session,
    monkeypatch,
) -> None:
    writer, stale_device = same_user_devices(client, "bootstrap-unavailable@example.com")
    note_id = seed_synced_note(writer, stale_device)
    pending = stale_device.queue_update(note_id, content="Must remain local")
    writer.queue_update(note_id, content="Remote version two")
    writer.push_pending()
    owner = db_session.scalar(select(User).where(User.email == "bootstrap-unavailable@example.com"))
    owner.minimum_valid_cursor = 2
    db_session.commit()
    cursor_before = stale_device.state.cursor
    note_before = stale_device.state.notes[note_id]
    monkeypatch.setattr(sync_service, "BOOTSTRAP_MAX_NOTES", 0)

    with pytest.raises(BootstrapUnavailable):
        stale_device.reconcile()

    assert stale_device.state.cursor == cursor_before
    assert stale_device.state.notes[note_id] == note_before
    assert stale_device.state.notes[note_id].content == "Must remain local"
    assert stale_device.state.pending == [pending]
    assert stale_device.state.requires_rebootstrap is True


def test_reconcile_drains_more_than_one_push_batch(client) -> None:
    device, observer = same_user_devices(client, "large-queue@example.com")
    device.bootstrap()
    observer.bootstrap()
    note_ids = {device.queue_create(f"Offline note {index}").note_id for index in range(51)}

    device.reconcile()
    changes = observer.pull_changes()

    assert device.state.pending == []
    assert len(changes) == 51
    assert [change["sequence"] for change in changes] == list(range(1, 52))
    assert set(observer.state.notes) == note_ids


def test_device_rejects_local_operation_id_reuse(client) -> None:
    device, _ = same_user_devices(client, "local-operation-id@example.com")
    device.bootstrap()
    operation_id = uuid4()
    first = device.queue_create("First", operation_id=operation_id)

    with pytest.raises(DeviceError, match="operation ID has already been used"):
        device.queue_create("Second", operation_id=operation_id)

    assert device.state.pending == [first]
