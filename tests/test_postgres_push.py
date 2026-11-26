from threading import Barrier, Thread
from uuid import uuid4

import pytest
from sqlalchemy import func, select

from app.core.security import hash_password
from app.models.note import Note
from app.models.note_change import NoteChange
from app.models.sync_operation import SyncOperation
from app.models.user import User
from app.schemas.note import NoteCreate
from app.schemas.sync import PushCreateOperation, PushRequest, PushUpdateOperation
from app.services import notes as note_service
from app.services import push as push_service
from tests.conftest import TestingSessionLocal, test_engine


def _run_concurrently(callables):
    barrier = Barrier(len(callables) + 1)
    results = []
    errors = []

    def run(callable_):
        session = TestingSessionLocal()
        try:
            barrier.wait(timeout=5)
            results.append(callable_(session))
        except Exception as exc:  # pragma: no cover - diagnostic capture for thread failures
            errors.append(exc)
        finally:
            session.close()

    threads = [Thread(target=run, args=(callable_,), daemon=True) for callable_ in callables]
    for thread in threads:
        thread.start()
    barrier.wait(timeout=5)
    for thread in threads:
        thread.join(timeout=10)

    assert all(not thread.is_alive() for thread in threads)
    assert errors == []
    return results


@pytest.mark.postgresql
def test_concurrent_push_updates_allow_one_version_winner(db_session) -> None:
    if test_engine.dialect.name != "postgresql":
        pytest.skip("PostgreSQL push locking requires TEST_DATABASE_URL")

    user = User(
        email="concurrent-update@example.com",
        password_hash=hash_password("a secure password"),
    )
    db_session.add(user)
    db_session.commit()
    note = note_service.create_note(
        db_session,
        user.id,
        NoteCreate(title="Shared", content="Initial"),
    )
    owner_id = user.id
    note_id = note.id
    first = PushUpdateOperation(
        operation_id=uuid4(),
        type="update",
        note_id=note_id,
        base_version=1,
        content="First client",
    )
    second = PushUpdateOperation(
        operation_id=uuid4(),
        type="update",
        note_id=note_id,
        base_version=1,
        content="Second client",
    )

    results = _run_concurrently(
        [
            lambda session: (
                "First client",
                push_service.process_operation(session, owner_id, first),
            ),
            lambda session: (
                "Second client",
                push_service.process_operation(session, owner_id, second),
            ),
        ]
    )

    assert {result.outcome for _, result in results} == {"applied", "conflict"}
    applied_content, applied = next(item for item in results if item[1].outcome == "applied")
    conflict = next(result for _, result in results if result.outcome == "conflict")
    assert (applied.note_version, applied.sync_sequence, applied.replayed) == (2, 2, False)
    assert (conflict.note_version, conflict.sync_sequence, conflict.replayed) == (2, None, False)

    observer = TestingSessionLocal()
    try:
        stored_note = observer.get(Note, note_id)
        stored_user = observer.get(User, owner_id)
        changes = list(
            observer.scalars(
                select(NoteChange)
                .where(NoteChange.owner_id == owner_id)
                .order_by(NoteChange.sequence)
            )
        )
        operations = list(
            observer.scalars(select(SyncOperation).where(SyncOperation.owner_id == owner_id))
        )
    finally:
        observer.close()

    assert stored_note.version == 2
    assert stored_note.content == applied_content
    assert stored_user.sync_sequence == 2
    assert [change.sequence for change in changes] == [1, 2]
    assert len(operations) == 2


@pytest.mark.postgresql
def test_concurrent_identical_operation_is_applied_once_and_replayed_once(db_session) -> None:
    if test_engine.dialect.name != "postgresql":
        pytest.skip("PostgreSQL push locking requires TEST_DATABASE_URL")

    user = User(
        email="concurrent-replay@example.com",
        password_hash=hash_password("a secure password"),
    )
    db_session.add(user)
    db_session.commit()
    owner_id = user.id
    operation = PushCreateOperation(
        operation_id=uuid4(),
        type="create",
        note_id=uuid4(),
        title="Created once",
        content="One body",
    )

    results = _run_concurrently(
        [
            lambda session: push_service.process_operation(session, owner_id, operation),
            lambda session: push_service.process_operation(session, owner_id, operation),
        ]
    )

    assert {result.outcome for result in results} == {"applied"}
    assert sorted(result.replayed for result in results) == [False, True]
    assert {(result.note_version, result.sync_sequence) for result in results} == {(1, 1)}

    observer = TestingSessionLocal()
    try:
        assert observer.scalar(select(func.count()).select_from(Note)) == 1
        assert observer.scalar(select(func.count()).select_from(NoteChange)) == 1
        assert observer.scalar(select(func.count()).select_from(SyncOperation)) == 1
        assert observer.get(User, owner_id).sync_sequence == 1
    finally:
        observer.close()


@pytest.mark.postgresql
def test_concurrent_cross_user_create_collision_uses_savepoint_without_sequence_gap(
    db_session,
) -> None:
    if test_engine.dialect.name != "postgresql":
        pytest.skip("PostgreSQL create collision handling requires TEST_DATABASE_URL")

    alice = User(
        email="collision-alice@example.com",
        password_hash=hash_password("a secure password"),
    )
    bob = User(
        email="collision-bob@example.com",
        password_hash=hash_password("a secure password"),
    )
    db_session.add_all([alice, bob])
    db_session.commit()
    note_id = uuid4()
    alice_operation = PushCreateOperation(
        operation_id=uuid4(),
        type="create",
        note_id=note_id,
        title="Alice candidate",
    )
    bob_operation = PushCreateOperation(
        operation_id=uuid4(),
        type="create",
        note_id=note_id,
        title="Bob candidate",
    )

    results = _run_concurrently(
        [
            lambda session: (
                alice.id,
                push_service.process_operation(session, alice.id, alice_operation),
            ),
            lambda session: (
                bob.id,
                push_service.process_operation(session, bob.id, bob_operation),
            ),
        ]
    )

    assert {result.outcome for _, result in results} == {"applied", "not_found"}
    winner_id, winner = next(item for item in results if item[1].outcome == "applied")
    loser_id, loser = next(item for item in results if item[1].outcome == "not_found")
    assert (winner.note_version, winner.sync_sequence, winner.replayed) == (1, 1, False)
    assert (loser.note_version, loser.sync_sequence, loser.replayed) == (None, None, False)

    observer = TestingSessionLocal()
    try:
        assert observer.get(Note, note_id).owner_id == winner_id
        assert observer.get(User, winner_id).sync_sequence == 1
        assert observer.get(User, loser_id).sync_sequence == 0
        assert observer.scalar(select(func.count()).select_from(NoteChange)) == 1
        operations = list(observer.scalars(select(SyncOperation)))
    finally:
        observer.close()

    assert len(operations) == 2
    assert {operation.outcome for operation in operations} == {"applied", "not_found"}


@pytest.mark.postgresql
def test_push_failure_rolls_back_mutation_change_sequence_and_result(
    db_session,
    monkeypatch,
) -> None:
    if test_engine.dialect.name != "postgresql":
        pytest.skip("PostgreSQL push transactions require TEST_DATABASE_URL")

    user = User(
        email="push-rollback@example.com",
        password_hash=hash_password("a secure password"),
    )
    db_session.add(user)
    db_session.commit()
    owner_id = user.id
    note_id = uuid4()
    operation = PushCreateOperation(
        operation_id=uuid4(),
        type="create",
        note_id=note_id,
        title="Must roll back",
    )
    real_append = push_service.append_note_change

    def append_then_fail(*args, **kwargs):
        real_append(*args, **kwargs)
        raise RuntimeError("injected push change-log failure")

    with monkeypatch.context() as patch:
        patch.setattr(push_service, "append_note_change", append_then_fail)
        with pytest.raises(RuntimeError, match="injected push change-log failure"):
            push_service.process_operation(db_session, owner_id, operation)

    db_session.expire_all()
    assert db_session.get(User, owner_id).sync_sequence == 0
    assert db_session.get(Note, note_id) is None
    assert db_session.scalar(select(func.count()).select_from(NoteChange)) == 0
    assert db_session.scalar(select(func.count()).select_from(SyncOperation)) == 0

    applied = push_service.process_operation(db_session, owner_id, operation)
    assert (applied.outcome, applied.note_version, applied.sync_sequence, applied.replayed) == (
        "applied",
        1,
        1,
        False,
    )


@pytest.mark.postgresql
def test_infrastructure_failure_stops_batch_but_keeps_prior_operation_atomic(
    db_session,
    monkeypatch,
) -> None:
    if test_engine.dialect.name != "postgresql":
        pytest.skip("PostgreSQL push transactions require TEST_DATABASE_URL")

    user = User(
        email="partial-infrastructure@example.com",
        password_hash=hash_password("a secure password"),
    )
    db_session.add(user)
    db_session.commit()
    owner_id = user.id
    note_ids = [uuid4(), uuid4(), uuid4()]
    operations = [
        PushCreateOperation(
            operation_id=uuid4(),
            type="create",
            note_id=note_id,
            title=f"Note {index}",
        )
        for index, note_id in enumerate(note_ids)
    ]
    payload = PushRequest(operations=operations)
    real_append = push_service.append_note_change

    def fail_second_operation(*args, **kwargs):
        change = real_append(*args, **kwargs)
        if kwargs["note_id"] == note_ids[1]:
            raise RuntimeError("injected second-operation failure")
        return change

    with monkeypatch.context() as patch:
        patch.setattr(push_service, "append_note_change", fail_second_operation)
        with pytest.raises(RuntimeError, match="injected second-operation failure"):
            push_service.push_batch(db_session, owner_id, payload)

    db_session.expire_all()
    assert db_session.get(User, owner_id).sync_sequence == 1
    assert db_session.get(Note, note_ids[0]) is not None
    assert db_session.get(Note, note_ids[1]) is None
    assert db_session.get(Note, note_ids[2]) is None
    assert db_session.scalar(select(func.count()).select_from(NoteChange)) == 1
    assert db_session.scalar(select(func.count()).select_from(SyncOperation)) == 1

    retry = push_service.push_batch(db_session, owner_id, payload)
    assert [result.replayed for result in retry.results] == [True, False, False]
    assert [result.sync_sequence for result in retry.results] == [1, 2, 3]
