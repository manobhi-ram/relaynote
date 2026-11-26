from copy import deepcopy
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Literal, Optional
from uuid import UUID, uuid4

from fastapi.testclient import TestClient


class DeviceError(RuntimeError):
    pass


class DeviceProtocolError(DeviceError):
    pass


class LocalCommitError(DeviceError):
    pass


class LostPushResponse(DeviceError):
    pass


class RebootstrapRequired(DeviceError):
    pass


class BootstrapUnavailable(DeviceError):
    pass


@dataclass(frozen=True)
class LocalNote:
    id: UUID
    title: str
    content: str
    version: int
    created_at: Optional[str]
    updated_at: Optional[str]

    @classmethod
    def from_api(cls, payload: Dict[str, Any]) -> "LocalNote":
        return cls(
            id=UUID(payload["id"]),
            title=payload["title"],
            content=payload["content"],
            version=payload["version"],
            created_at=payload.get("created_at"),
            updated_at=payload.get("updated_at"),
        )


@dataclass(frozen=True)
class PendingOperation:
    operation_id: UUID
    type: Literal["create", "update", "delete"]
    note_id: UUID
    base_version: Optional[int] = None
    title: Optional[str] = None
    content: Optional[str] = None

    def as_payload(self) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "operation_id": str(self.operation_id),
            "type": self.type,
            "note_id": str(self.note_id),
        }
        if self.base_version is not None:
            payload["base_version"] = self.base_version
        if self.title is not None:
            payload["title"] = self.title
        if self.content is not None:
            payload["content"] = self.content
        return payload


@dataclass(frozen=True)
class ConflictRecord:
    operation: PendingOperation
    outcome: Literal["conflict", "not_found"]
    server_version: Optional[int]
    current_note: Optional[LocalNote]


@dataclass
class DeviceState:
    notes: Dict[UUID, LocalNote] = field(default_factory=dict)
    server_notes: Dict[UUID, LocalNote] = field(default_factory=dict)
    cursor: int = 0
    active_snapshot_sequence: Optional[int] = None
    pending: List[PendingOperation] = field(default_factory=list)
    conflicts: Dict[UUID, ConflictRecord] = field(default_factory=dict)
    used_operation_ids: set[UUID] = field(default_factory=set)
    bootstrapped: bool = False
    requires_rebootstrap: bool = False


class MemoryDeviceStorage:
    """Models one atomic local database commit for simulator durability tests."""

    def __init__(self, state: Optional[DeviceState] = None) -> None:
        self._state = deepcopy(state) if state is not None else DeviceState()
        self.fail_next_commit = False

    @property
    def state(self) -> DeviceState:
        return self._state

    def snapshot(self) -> DeviceState:
        return deepcopy(self._state)

    def commit(self, state: DeviceState) -> None:
        if self.fail_next_commit:
            self.fail_next_commit = False
            raise LocalCommitError("simulated local transaction failure")
        self._state = deepcopy(state)


BeforeHydrateHook = Callable[["SimulatedDevice", Dict[str, Any]], None]
BeforeCommitHook = Callable[["SimulatedDevice", DeviceState, Dict[str, Any]], None]
AfterPageHook = Callable[["SimulatedDevice", int, Dict[str, Any]], None]


class SimulatedDevice:
    """Small stateful client that uses only RelayNote's public HTTP API."""

    def __init__(
        self,
        client: TestClient,
        headers: Dict[str, str],
        *,
        name: str,
        storage: Optional[MemoryDeviceStorage] = None,
    ) -> None:
        self.client = client
        self.headers = dict(headers)
        self.name = name
        self.storage = storage or MemoryDeviceStorage()
        self.last_push_results: List[Dict[str, Any]] = []

    @property
    def state(self) -> DeviceState:
        return self.storage.state

    def _protected_note_ids(self, state: DeviceState) -> set:
        pending_ids = {operation.note_id for operation in state.pending}
        conflict_ids = {record.operation.note_id for record in state.conflicts.values()}
        return pending_ids | conflict_ids

    @staticmethod
    def _reserve_operation_id(
        state: DeviceState,
        operation_id: Optional[UUID],
    ) -> UUID:
        resolved = operation_id or uuid4()
        if resolved in state.used_operation_ids:
            raise DeviceError("local operation ID has already been used")
        state.used_operation_ids.add(resolved)
        return resolved

    @staticmethod
    def _validate_pull_page(state: DeviceState, body: Dict[str, Any]) -> None:
        changes = body["changes"]
        next_sequence = body["next_sequence"]
        snapshot_sequence = body["snapshot_sequence"]
        has_more = body["has_more"]

        if snapshot_sequence < state.cursor:
            raise DeviceProtocolError("pull snapshot is behind the durable cursor")
        if (
            state.active_snapshot_sequence is not None
            and snapshot_sequence != state.active_snapshot_sequence
        ):
            raise DeviceProtocolError("server changed the pinned pull upper bound")

        sequences = [change["sequence"] for change in changes]
        expected_sequences = list(range(state.cursor + 1, state.cursor + len(sequences) + 1))
        if sequences != expected_sequences:
            raise DeviceProtocolError("pull sequences are not contiguous and authoritative")
        if sequences and sequences[-1] > snapshot_sequence:
            raise DeviceProtocolError("pull returned a sequence above its snapshot bound")

        expected_next = sequences[-1] if sequences else state.cursor
        if next_sequence != expected_next:
            raise DeviceProtocolError("pull next cursor does not match the applied page")
        if has_more and (not sequences or next_sequence >= snapshot_sequence):
            raise DeviceProtocolError("pull has_more is inconsistent with the returned page")
        if not has_more and next_sequence != snapshot_sequence:
            raise DeviceProtocolError("final pull page does not reach its snapshot bound")

    def _set_remote_note(self, state: DeviceState, note: LocalNote) -> None:
        previous = state.server_notes.get(note.id)
        if previous is not None and previous.version > note.version:
            raise DeviceProtocolError("current note version moved backwards")
        state.server_notes[note.id] = note
        if note.id not in self._protected_note_ids(state):
            state.notes[note.id] = note

    def _set_remote_absent(self, state: DeviceState, note_id: UUID) -> None:
        state.server_notes.pop(note_id, None)
        if note_id not in self._protected_note_ids(state):
            state.notes.pop(note_id, None)

    def _fetch_current_note(
        self,
        note_id: UUID,
        *,
        minimum_version: Optional[int] = None,
    ) -> Optional[LocalNote]:
        response = self.client.get(
            f"/api/v1/notes/{note_id}",
            headers=self.headers,
        )
        if response.status_code == 404:
            return None
        if response.status_code != 200:
            raise DeviceProtocolError(f"note hydration failed with HTTP {response.status_code}")
        note = LocalNote.from_api(response.json())
        if minimum_version is not None and note.version < minimum_version:
            raise DeviceProtocolError("hydrated current note is older than change metadata")
        return note

    def bootstrap(
        self,
        *,
        before_local_commit: Optional[BeforeCommitHook] = None,
    ) -> None:
        response = self.client.get("/api/v1/sync/bootstrap", headers=self.headers)
        if response.status_code == 413:
            raise BootstrapUnavailable("server cannot provide a bounded bootstrap snapshot")
        if response.status_code != 200:
            raise DeviceProtocolError(f"bootstrap failed with HTTP {response.status_code}")

        body = response.json()
        current = self.storage.snapshot()
        staged = deepcopy(current)
        remote_notes = {
            note.id: note for note in (LocalNote.from_api(payload) for payload in body["notes"])
        }
        staged.server_notes = remote_notes
        staged.notes = deepcopy(remote_notes)
        for note_id in self._protected_note_ids(current):
            if note_id in current.notes:
                staged.notes[note_id] = current.notes[note_id]
            else:
                staged.notes.pop(note_id, None)
        staged.cursor = body["snapshot_sequence"]
        staged.active_snapshot_sequence = None
        staged.bootstrapped = True
        staged.requires_rebootstrap = False

        if before_local_commit is not None:
            before_local_commit(self, staged, body)
        self.storage.commit(staged)

    def pull_changes(
        self,
        *,
        limit: int = 100,
        before_hydrate: Optional[BeforeHydrateHook] = None,
        before_local_commit: Optional[BeforeCommitHook] = None,
        after_page_commit: Optional[AfterPageHook] = None,
    ) -> List[Dict[str, Any]]:
        if not self.state.bootstrapped:
            raise DeviceError("initial bootstrap is required before incremental pull")
        processed: List[Dict[str, Any]] = []
        page_number = 0

        while True:
            current = self.storage.snapshot()
            params: Dict[str, Any] = {
                "after_sequence": current.cursor,
                "limit": limit,
            }
            if current.active_snapshot_sequence is not None:
                params["snapshot_sequence"] = current.active_snapshot_sequence

            response = self.client.get(
                "/api/v1/sync/changes",
                headers=self.headers,
                params=params,
            )
            if response.status_code == 410:
                staged = deepcopy(current)
                staged.requires_rebootstrap = True
                self.storage.commit(staged)
                raise RebootstrapRequired("incremental history expired; bootstrap is required")
            if response.status_code != 200:
                raise DeviceProtocolError(f"pull failed with HTTP {response.status_code}")

            body = response.json()
            self._validate_pull_page(current, body)
            changes = body["changes"]

            staged = deepcopy(current)
            latest_by_note: Dict[UUID, Dict[str, Any]] = {}
            for change in changes:
                latest_by_note[UUID(change["note_id"])] = change

            for change in sorted(latest_by_note.values(), key=lambda item: item["sequence"]):
                note_id = UUID(change["note_id"])
                if change["change_type"] == "deleted":
                    self._set_remote_absent(staged, note_id)
                    continue

                if before_hydrate is not None:
                    before_hydrate(self, change)
                current_note = self._fetch_current_note(
                    note_id,
                    minimum_version=change["note_version"],
                )
                if current_note is None:
                    self._set_remote_absent(staged, note_id)
                else:
                    self._set_remote_note(staged, current_note)

            staged.cursor = body["next_sequence"]
            staged.active_snapshot_sequence = (
                body["snapshot_sequence"] if body["has_more"] else None
            )
            staged.requires_rebootstrap = False
            if before_local_commit is not None:
                before_local_commit(self, staged, body)
            self.storage.commit(staged)

            page_number += 1
            processed.extend(changes)
            if after_page_commit is not None:
                after_page_commit(self, page_number, body)
            if not body["has_more"]:
                return processed

    def queue_create(
        self,
        title: str,
        content: str = "",
        *,
        note_id: Optional[UUID] = None,
        operation_id: Optional[UUID] = None,
    ) -> PendingOperation:
        staged = self.storage.snapshot()
        resolved_note_id = note_id or uuid4()
        if resolved_note_id in staged.notes or any(
            operation.note_id == resolved_note_id for operation in staged.pending
        ):
            raise DeviceError("local note ID already exists")
        operation = PendingOperation(
            operation_id=self._reserve_operation_id(staged, operation_id),
            type="create",
            note_id=resolved_note_id,
            title=title,
            content=content,
        )
        staged.pending.append(operation)
        staged.notes[resolved_note_id] = LocalNote(
            id=resolved_note_id,
            title=title,
            content=content,
            version=0,
            created_at=None,
            updated_at=None,
        )
        self.storage.commit(staged)
        return operation

    def queue_update(
        self,
        note_id: UUID,
        *,
        title: Optional[str] = None,
        content: Optional[str] = None,
        operation_id: Optional[UUID] = None,
    ) -> PendingOperation:
        if title is None and content is None:
            raise DeviceError("an update needs a title or content change")
        staged = self.storage.snapshot()
        if any(operation.note_id == note_id for operation in staged.pending):
            raise DeviceError("only one pending operation per note is supported")
        note = staged.notes.get(note_id)
        if note is None or note.version < 1:
            raise DeviceError("cannot update a note without a server version")
        operation = PendingOperation(
            operation_id=self._reserve_operation_id(staged, operation_id),
            type="update",
            note_id=note_id,
            base_version=note.version,
            title=title,
            content=content,
        )
        staged.pending.append(operation)
        staged.notes[note_id] = LocalNote(
            id=note.id,
            title=note.title if title is None else title,
            content=note.content if content is None else content,
            version=note.version,
            created_at=note.created_at,
            updated_at=note.updated_at,
        )
        self.storage.commit(staged)
        return operation

    def queue_delete(
        self,
        note_id: UUID,
        *,
        operation_id: Optional[UUID] = None,
    ) -> PendingOperation:
        staged = self.storage.snapshot()
        if any(operation.note_id == note_id for operation in staged.pending):
            raise DeviceError("only one pending operation per note is supported")
        note = staged.notes.get(note_id)
        if note is None or note.version < 1:
            raise DeviceError("cannot delete a note without a server version")
        operation = PendingOperation(
            operation_id=self._reserve_operation_id(staged, operation_id),
            type="delete",
            note_id=note_id,
            base_version=note.version,
        )
        staged.pending.append(operation)
        staged.notes.pop(note_id, None)
        self.storage.commit(staged)
        return operation

    def push_pending(
        self,
        *,
        lose_response: bool = False,
        before_local_commit: Optional[BeforeCommitHook] = None,
    ) -> List[Dict[str, Any]]:
        current = self.storage.snapshot()
        batch = current.pending[:50]
        if not batch:
            self.last_push_results = []
            return []

        response = self.client.post(
            "/api/v1/sync/push",
            headers=self.headers,
            json={"operations": [operation.as_payload() for operation in batch]},
        )
        if lose_response:
            self.last_push_results = []
            raise LostPushResponse("simulated response loss after the server handled push")
        if response.status_code != 200:
            raise DeviceProtocolError(f"push failed with HTTP {response.status_code}")

        body = response.json()
        results = body["results"]
        expected_ids = [str(operation.operation_id) for operation in batch]
        if [result["operation_id"] for result in results] != expected_ids:
            raise DeviceProtocolError("push results do not match the submitted operation order")

        staged = self.storage.snapshot()
        operation_by_id = {operation.operation_id: operation for operation in batch}
        completed_ids = set(operation_by_id)
        staged.pending = [
            operation for operation in staged.pending if operation.operation_id not in completed_ids
        ]

        for result in results:
            operation = operation_by_id[UUID(result["operation_id"])]
            outcome = result["outcome"]
            if outcome == "applied":
                if operation.type == "delete":
                    self._set_remote_absent(staged, operation.note_id)
                else:
                    current_note = self._fetch_current_note(
                        operation.note_id,
                        minimum_version=result["note_version"],
                    )
                    if current_note is None:
                        self._set_remote_absent(staged, operation.note_id)
                    else:
                        self._set_remote_note(staged, current_note)
                continue
            if outcome not in {"conflict", "not_found"}:
                raise DeviceProtocolError("push returned an unsupported outcome")

            current_note = self._fetch_current_note(
                operation.note_id,
                minimum_version=result["note_version"],
            )
            conflict = ConflictRecord(
                operation=operation,
                outcome=outcome,
                server_version=result["note_version"],
                current_note=current_note,
            )
            staged.conflicts[operation.operation_id] = conflict
            if current_note is None:
                self._set_remote_absent(staged, operation.note_id)
            else:
                self._set_remote_note(staged, current_note)

        if before_local_commit is not None:
            before_local_commit(self, staged, body)
        self.storage.commit(staged)
        self.last_push_results = deepcopy(results)
        return deepcopy(results)

    def reconcile(self, *, pull_limit: int = 100) -> None:
        if not self.state.bootstrapped or self.state.requires_rebootstrap:
            self.bootstrap()
        else:
            try:
                self.pull_changes(limit=pull_limit)
            except RebootstrapRequired:
                self.bootstrap()

        while self.state.pending:
            self.push_pending()

        try:
            self.pull_changes(limit=pull_limit)
        except RebootstrapRequired:
            self.bootstrap()
