import secrets
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple
from uuid import UUID

from benchmarks.client import (
    ApiClient,
    AuthenticatedUser,
    BenchmarkCorrectnessError,
    BenchmarkError,
    TimedResponse,
)
from benchmarks.data import DeterministicData
from benchmarks.database import BenchmarkDatabase
from benchmarks.models import BenchmarkConfig, Distribution, ScenarioResult


@dataclass(frozen=True)
class SampleObservation:
    latency_ms: float
    json_decode_ms: Optional[float]
    operations: int
    outcomes: Dict[str, int]


@dataclass(frozen=True)
class ConcurrentObservation:
    wall_ms: float
    request_ms: List[float]
    bodies: List[Dict[str, Any]]
    operations: int
    outcomes: Dict[str, int]


class BenchmarkTimeout(BenchmarkError):
    pass


class WorkloadRunner:
    def __init__(
        self,
        *,
        client: ApiClient,
        database: BenchmarkDatabase,
        config: BenchmarkConfig,
    ) -> None:
        self.client = client
        self.database = database
        self.config = config
        self.data = DeterministicData(config.seed)
        self.password = secrets.token_urlsafe(32)
        self.deadline = time.perf_counter() + config.max_runtime_seconds
        self._user_index = 0

    def _check_deadline(self) -> None:
        if time.perf_counter() >= self.deadline:
            raise BenchmarkTimeout(f"benchmark exceeded {self.config.max_runtime_seconds} seconds")

    def _new_user(self, label: str) -> AuthenticatedUser:
        self._check_deadline()
        self._user_index += 1
        safe_label = "".join(character if character.isalnum() else "-" for character in label)
        email = (
            f"relaynote-benchmark-{self.config.seed}-{self._user_index}-"
            f"{safe_label[:40]}@example.com"
        )
        return self.client.create_user(email, self.password)

    def _push(
        self,
        user: AuthenticatedUser,
        operations: Sequence[Dict[str, Any]],
        *,
        client: Optional[ApiClient] = None,
    ) -> Tuple[TimedResponse, Dict[str, Any], float]:
        active_client = client or self.client
        timed = active_client.request(
            "POST",
            "/api/v1/sync/push",
            headers=user.headers,
            json={"operations": list(operations)},
        )
        if timed.response.status_code != 200:
            raise BenchmarkCorrectnessError(f"push failed with HTTP {timed.response.status_code}")
        body, decode_ms = timed.json()
        results = body.get("results")
        if not isinstance(results, list) or len(results) != len(operations):
            raise BenchmarkCorrectnessError("push result count did not match the batch")
        expected_ids = [operation["operation_id"] for operation in operations]
        if [result["operation_id"] for result in results] != expected_ids:
            raise BenchmarkCorrectnessError("push results were not in submission order")
        return timed, body, decode_ms

    def _push_setup_operations(
        self,
        user: AuthenticatedUser,
        operations: Sequence[Dict[str, Any]],
        *,
        expected_outcome: str = "applied",
    ) -> List[Dict[str, Any]]:
        results: List[Dict[str, Any]] = []
        for offset in range(0, len(operations), 50):
            self._check_deadline()
            _, body, _ = self._push(user, operations[offset : offset + 50])
            page = body["results"]
            if any(result["outcome"] != expected_outcome for result in page):
                raise BenchmarkCorrectnessError(
                    f"setup operation did not produce {expected_outcome}"
                )
            results.extend(page)
        return results

    def _seed_notes(
        self,
        user: AuthenticatedUser,
        count: int,
        *,
        label: str,
        content_size: int,
        alternating_content_size: Optional[int] = None,
    ) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
        operations = []
        for index in range(count):
            size = content_size
            if alternating_content_size is not None and index % 2:
                size = alternating_content_size
            operations.append(
                self.data.create_operation(
                    title=f"{label} {index}",
                    content=self.data.content(size),
                )
            )
        return operations, self._push_setup_operations(user, operations)

    @staticmethod
    def _outcomes(results: Sequence[Dict[str, Any]]) -> Dict[str, int]:
        counts = Counter(result["outcome"] for result in results)
        counts["replayed"] = sum(bool(result["replayed"]) for result in results)
        return dict(counts)

    @staticmethod
    def _outcome_rates(outcomes: Counter[str], operations: int) -> Dict[str, float]:
        if not operations:
            return {}
        return {
            name: round(outcomes.get(name, 0) * 100 / operations, 6)
            for name in ("applied", "conflict", "not_found", "replayed")
        }

    def _stream_correctness(
        self,
        user: AuthenticatedUser,
        acknowledged_sequences: Sequence[int],
    ) -> Dict[str, bool]:
        state = self.database.user_state(user.user_id)
        empty_or_starts_at_one = state["changes"] == 0 or state["min_sequence"] == 1
        return {
            "sequence_matches_change_count": state["sync_sequence"] == state["changes"],
            "sequences_are_unique": state["changes"] == state["distinct_sequences"],
            "sequence_range_is_gapless": empty_or_starts_at_one
            and state["max_sequence"] == state["sync_sequence"],
            "operation_ids_are_unique": state["operations"] == state["distinct_operations"],
            "acknowledged_changes_exist": self.database.acknowledged_sequences_exist(
                user.user_id,
                acknowledged_sequences,
            ),
        }

    def _measure_serial(
        self,
        *,
        name: str,
        category: str,
        parameters: Dict[str, Any],
        setup_ms: float,
        sample: Callable[[int, bool], SampleObservation],
        correctness: Optional[Dict[str, bool]] = None,
        notes: Optional[List[str]] = None,
    ) -> ScenarioResult:
        for index in range(self.config.warmups):
            self._check_deadline()
            sample(index, True)

        self.database.reset_statement_stats()
        recorder_before = self.client.recorder.snapshot()
        observations: List[SampleObservation] = []
        measured_started = time.perf_counter()
        for index in range(self.config.samples):
            self._check_deadline()
            observations.append(sample(index, False))
        measured_seconds = time.perf_counter() - measured_started
        database_stats = self.database.statement_stats()
        recorder_delta = self.client.recorder.snapshot().difference(recorder_before)

        latencies = [observation.latency_ms for observation in observations]
        decode_samples = [
            observation.json_decode_ms
            for observation in observations
            if observation.json_decode_ms is not None
        ]
        operations = sum(observation.operations for observation in observations)
        outcome_counts: Counter[str] = Counter()
        for observation in observations:
            outcome_counts.update(observation.outcomes)
        newly_applied = max(
            outcome_counts.get("applied", 0) - outcome_counts.get("replayed", 0),
            0,
        )

        database_stats["statement_calls_per_http_request"] = (
            round(
                database_stats["statement_calls"] / recorder_delta.requests,
                6,
            )
            if recorder_delta.requests
            else 0.0
        )
        result = ScenarioResult(
            name=name,
            category=category,
            parameters=parameters,
            setup_ms=round(setup_ms, 6),
            latency_ms=Distribution.from_samples(latencies),
            measured_seconds=round(measured_seconds, 6),
            http_requests=recorder_delta.requests,
            response_bytes=recorder_delta.response_bytes,
            operations=operations,
            requests_per_second=round(
                recorder_delta.requests / measured_seconds,
                6,
            ),
            operations_per_second=round(
                operations / measured_seconds,
                6,
            )
            if operations
            else 0.0,
            newly_applied_operations_per_second=round(
                newly_applied / measured_seconds,
                6,
            ),
            json_decode_ms=(Distribution.from_samples(decode_samples) if decode_samples else None),
            database=database_stats,
            outcomes=dict(outcome_counts),
            correctness=correctness or {"sample_validation": True},
            notes=notes or [],
        )
        result.measurements["http_statuses"] = recorder_delta.statuses
        result.measurements["http_paths"] = recorder_delta.paths
        result.measurements["response_bytes_per_sample"] = round(
            recorder_delta.response_bytes / self.config.samples,
            3,
        )
        if any(name in outcome_counts for name in ("applied", "conflict", "not_found")):
            result.measurements["outcome_rates_percent"] = self._outcome_rates(
                outcome_counts,
                operations,
            )
            result.measurements["infrastructure_failure_rate_percent"] = 0.0
        return result

    def run(self) -> List[ScenarioResult]:
        results: List[ScenarioResult] = []
        selected = set(self.config.workloads)
        if "bootstrap" in selected:
            results.extend(self.bootstrap_workloads())
        if "pull" in selected:
            results.extend(self.pull_workloads())
        if "push" in selected:
            results.extend(self.push_workloads())
        if "concurrency" in selected:
            results.extend(self.concurrency_workloads())
        if "failure" in selected:
            results.extend(self.failure_workloads())
        return results

    def bootstrap_workloads(self) -> List[ScenarioResult]:
        results: List[ScenarioResult] = []
        for note_count in self.config.bootstrap_counts:
            setup_started = time.perf_counter()
            user = self._new_user(f"bootstrap-{note_count}")
            operations, _ = self._seed_notes(
                user,
                note_count,
                label="Bootstrap note",
                content_size=256,
                alternating_content_size=4096,
            )
            expected_ids = {operation["note_id"] for operation in operations}
            setup_ms = (time.perf_counter() - setup_started) * 1000

            def sample(
                index: int,
                warmup: bool,
                user: AuthenticatedUser = user,
                note_count: int = note_count,
                expected_ids: set = expected_ids,
            ) -> SampleObservation:
                del index, warmup
                timed = self.client.request(
                    "GET",
                    "/api/v1/sync/bootstrap",
                    headers=user.headers,
                )
                if timed.response.status_code != 200:
                    raise BenchmarkCorrectnessError(
                        f"bootstrap failed with HTTP {timed.response.status_code}"
                    )
                body, decode_ms = timed.json()
                notes = body["notes"]
                if len(notes) != note_count:
                    raise BenchmarkCorrectnessError("bootstrap returned the wrong note count")
                if {note["id"] for note in notes} != expected_ids:
                    raise BenchmarkCorrectnessError("bootstrap returned the wrong note IDs")
                if any(note["version"] != 1 for note in notes):
                    raise BenchmarkCorrectnessError("bootstrap returned an unexpected version")
                if body["snapshot_sequence"] != note_count:
                    raise BenchmarkCorrectnessError("bootstrap snapshot sequence was incorrect")
                return SampleObservation(timed.request_ms, decode_ms, note_count, {})

            result = self._measure_serial(
                name=f"bootstrap_{note_count}",
                category="bootstrap",
                parameters={
                    "note_count": note_count,
                    "content_bytes": "alternating 256/4096",
                },
                setup_ms=setup_ms,
                sample=sample,
            )
            result.correctness.update(self._stream_correctness(user, []))
            results.append(result)

        results.extend(self._bootstrap_limit_workloads())
        return results

    def _bootstrap_limit_workloads(self) -> List[ScenarioResult]:
        specifications = (
            (
                "bootstrap_near_byte_limit",
                50,
                100_000,
                "near_serialized_byte_limit",
                200,
            ),
            ("bootstrap_note_limit_501", 501, 32, "note_count_limit", 413),
            ("bootstrap_byte_limit", 53, 100_000, "serialized_byte_limit", 413),
        )
        results = []
        for name, note_count, content_size, limit_name, expected_status in specifications:
            setup_started = time.perf_counter()
            user = self._new_user(name)
            self._seed_notes(
                user,
                note_count,
                label="Limit note",
                content_size=content_size,
            )
            setup_ms = (time.perf_counter() - setup_started) * 1000

            def sample(
                index: int,
                warmup: bool,
                user: AuthenticatedUser = user,
                note_count: int = note_count,
                expected_status: int = expected_status,
            ) -> SampleObservation:
                del index, warmup
                timed = self.client.request(
                    "GET",
                    "/api/v1/sync/bootstrap",
                    headers=user.headers,
                )
                if timed.response.status_code != expected_status:
                    raise BenchmarkCorrectnessError(
                        f"bootstrap boundary returned HTTP {timed.response.status_code}; "
                        f"expected {expected_status}"
                    )
                body, decode_ms = timed.json()
                if expected_status == 200:
                    if len(body.get("notes", [])) != note_count:
                        raise BenchmarkCorrectnessError(
                            "near-limit bootstrap returned the wrong note count"
                        )
                    if body.get("snapshot_sequence") != note_count:
                        raise BenchmarkCorrectnessError(
                            "near-limit bootstrap returned the wrong sequence"
                        )
                    return SampleObservation(
                        timed.request_ms,
                        decode_ms,
                        note_count,
                        {"accepted": 1},
                    )
                if body.get("detail", {}).get("code") != "bootstrap_too_large":
                    raise BenchmarkCorrectnessError("bootstrap limit error code was unstable")
                return SampleObservation(timed.request_ms, decode_ms, 0, {"rejected": 1})

            result = self._measure_serial(
                name=name,
                category="bootstrap",
                parameters={
                    "note_count": note_count,
                    "content_bytes_per_note": content_size,
                    "limit": limit_name,
                    "expected_status": expected_status,
                },
                setup_ms=setup_ms,
                sample=sample,
            )
            result.correctness["documented_boundary_status"] = True
            results.append(result)
        return results

    def pull_workloads(self) -> List[ScenarioResult]:
        results: List[ScenarioResult] = []
        for change_count in self.config.pull_sizes:
            setup_started = time.perf_counter()
            user = self._new_user(f"pull-{change_count}")
            operations, _ = self._seed_notes(
                user,
                change_count,
                label="Pull note",
                content_size=512,
            )
            expected_ids = {operation["note_id"] for operation in operations}
            setup_ms = (time.perf_counter() - setup_started) * 1000

            def metadata_sample(
                index: int,
                warmup: bool,
                user: AuthenticatedUser = user,
                change_count: int = change_count,
            ) -> SampleObservation:
                del index, warmup
                timed = self.client.request(
                    "GET",
                    "/api/v1/sync/changes",
                    headers=user.headers,
                    params={"after_sequence": 0, "limit": change_count},
                )
                if timed.response.status_code != 200:
                    raise BenchmarkCorrectnessError("metadata pull failed")
                body, decode_ms = timed.json()
                sequences = [change["sequence"] for change in body["changes"]]
                if sequences != list(range(1, change_count + 1)):
                    raise BenchmarkCorrectnessError("pull sequence window was incomplete")
                if body["snapshot_sequence"] != change_count or body["has_more"]:
                    raise BenchmarkCorrectnessError("pull snapshot contract was incorrect")
                return SampleObservation(timed.request_ms, decode_ms, change_count, {})

            metadata = self._measure_serial(
                name=f"pull_metadata_{change_count}",
                category="pull",
                parameters={"changes": change_count, "limit": change_count},
                setup_ms=setup_ms,
                sample=metadata_sample,
            )
            metadata.correctness.update(self._stream_correctness(user, []))
            results.append(metadata)

            def reconciliation_sample(
                index: int,
                warmup: bool,
                user: AuthenticatedUser = user,
                change_count: int = change_count,
                expected_ids: set = expected_ids,
            ) -> SampleObservation:
                del index, warmup
                started = time.perf_counter()
                metadata_response = self.client.request(
                    "GET",
                    "/api/v1/sync/changes",
                    headers=user.headers,
                    params={"after_sequence": 0, "limit": change_count},
                )
                if metadata_response.response.status_code != 200:
                    raise BenchmarkCorrectnessError("reconciliation metadata pull failed")
                body, decode_ms = metadata_response.json()
                hydrated_ids = set()
                for change in body["changes"]:
                    hydration = self.client.request(
                        "GET",
                        f"/api/v1/notes/{change['note_id']}",
                        headers=user.headers,
                    )
                    if hydration.response.status_code != 200:
                        raise BenchmarkCorrectnessError("note hydration failed")
                    note, note_decode_ms = hydration.json()
                    decode_ms += note_decode_ms
                    if note["version"] < change["note_version"]:
                        raise BenchmarkCorrectnessError("hydration moved a version backwards")
                    hydrated_ids.add(note["id"])
                if hydrated_ids != expected_ids:
                    raise BenchmarkCorrectnessError("reconciliation hydrated the wrong notes")
                latency_ms = (time.perf_counter() - started) * 1000
                return SampleObservation(latency_ms, decode_ms, change_count, {})

            reconciliation = self._measure_serial(
                name=f"pull_reconciliation_{change_count}",
                category="pull",
                parameters={
                    "changes": change_count,
                    "limit": change_count,
                    "hydration": "current-state GET per metadata event",
                },
                setup_ms=0.0,
                sample=reconciliation_sample,
                notes=["Hydrated bodies are current note state, not historical event payloads."],
            )
            reconciliation.measurements["http_requests_per_sample"] = round(
                reconciliation.http_requests / self.config.samples,
                3,
            )
            reconciliation.measurements["n_plus_one_requests_per_sample"] = change_count + 1
            reconciliation.measurements["latency_ratio_to_metadata_p50"] = (
                round(
                    reconciliation.latency_ms.p50 / metadata.latency_ms.p50,
                    6,
                )
                if metadata.latency_ms.p50
                else 0.0
            )
            reconciliation.correctness.update(self._stream_correctness(user, []))
            results.append(reconciliation)

        results.append(self._paginated_pull_workload())
        return results

    def _paginated_pull_workload(self) -> ScenarioResult:
        change_count = 100
        page_limit = 10
        setup_started = time.perf_counter()
        user = self._new_user("pull-pagination")
        self._seed_notes(
            user,
            change_count,
            label="Paginated note",
            content_size=128,
        )
        setup_ms = (time.perf_counter() - setup_started) * 1000

        def sample(index: int, warmup: bool) -> SampleObservation:
            del index, warmup
            cursor = 0
            snapshot: Optional[int] = None
            observed: List[int] = []
            decode_ms = 0.0
            started = time.perf_counter()
            while True:
                params: Dict[str, Any] = {
                    "after_sequence": cursor,
                    "limit": page_limit,
                }
                if snapshot is not None:
                    params["snapshot_sequence"] = snapshot
                timed = self.client.request(
                    "GET",
                    "/api/v1/sync/changes",
                    headers=user.headers,
                    params=params,
                )
                if timed.response.status_code != 200:
                    raise BenchmarkCorrectnessError("paginated pull failed")
                body, page_decode_ms = timed.json()
                decode_ms += page_decode_ms
                if snapshot is None:
                    snapshot = body["snapshot_sequence"]
                elif body["snapshot_sequence"] != snapshot:
                    raise BenchmarkCorrectnessError("pull upper bound changed between pages")
                observed.extend(change["sequence"] for change in body["changes"])
                cursor = body["next_sequence"]
                if not body["has_more"]:
                    break
            if observed != list(range(1, change_count + 1)):
                raise BenchmarkCorrectnessError("pagination missed or duplicated a sequence")
            latency_ms = (time.perf_counter() - started) * 1000
            return SampleObservation(latency_ms, decode_ms, change_count, {})

        result = self._measure_serial(
            name="pull_paginated_100_by_10",
            category="pull",
            parameters={"changes": change_count, "page_limit": page_limit, "pages": 10},
            setup_ms=setup_ms,
            sample=sample,
        )
        result.measurements["http_requests_per_sample"] = round(
            result.http_requests / self.config.samples,
            3,
        )
        result.correctness.update(self._stream_correctness(user, []))
        return result

    def push_workloads(self) -> List[ScenarioResult]:
        results: List[ScenarioResult] = []
        for batch_size in self.config.push_sizes:
            results.append(self._push_create_workload(batch_size))
            results.append(self._push_update_workload(batch_size))
            results.append(self._push_replay_workload(batch_size))
            results.append(self._push_conflict_workload(batch_size))
            results.append(self._push_mixed_workload(batch_size))
        return results

    def _push_create_workload(self, batch_size: int) -> ScenarioResult:
        setup_started = time.perf_counter()
        user = self._new_user(f"push-create-{batch_size}")
        setup_ms = (time.perf_counter() - setup_started) * 1000
        acknowledged: List[int] = []

        def sample(index: int, warmup: bool) -> SampleObservation:
            phase = "warmup" if warmup else "sample"
            operations = self.data.create_operations(
                batch_size,
                title_prefix=f"Create {phase} {index}",
                content_size=256,
            )
            timed, body, decode_ms = self._push(user, operations)
            results = body["results"]
            if any(result["outcome"] != "applied" for result in results):
                raise BenchmarkCorrectnessError("create batch was not fully applied")
            acknowledged.extend(result["sync_sequence"] for result in results)
            return SampleObservation(
                timed.request_ms,
                decode_ms,
                batch_size,
                self._outcomes(results),
            )

        result = self._measure_serial(
            name=f"push_create_{batch_size}",
            category="push",
            parameters={"batch_size": batch_size, "workload": "create"},
            setup_ms=setup_ms,
            sample=sample,
        )
        result.correctness.update(self._stream_correctness(user, acknowledged))
        result.correctness["all_measured_operations_applied"] = (
            result.outcomes.get("applied", 0) == batch_size * self.config.samples
        )
        return result

    def _push_update_workload(self, batch_size: int) -> ScenarioResult:
        setup_started = time.perf_counter()
        user = self._new_user(f"push-update-{batch_size}")
        seeded, _ = self._seed_notes(
            user,
            batch_size,
            label="Update target",
            content_size=128,
        )
        versions = {operation["note_id"]: 1 for operation in seeded}
        setup_ms = (time.perf_counter() - setup_started) * 1000
        acknowledged: List[int] = []

        def sample(index: int, warmup: bool) -> SampleObservation:
            phase = "warmup" if warmup else "sample"
            operations = [
                {
                    "operation_id": str(self.data.uuid()),
                    "type": "update",
                    "note_id": note_id,
                    "base_version": version,
                    "content": f"{phase}-{index}-{note_id}",
                }
                for note_id, version in versions.items()
            ]
            timed, body, decode_ms = self._push(user, operations)
            results = body["results"]
            if any(result["outcome"] != "applied" for result in results):
                raise BenchmarkCorrectnessError("valid update batch was not fully applied")
            for operation, operation_result in zip(operations, results):
                expected_version = operation["base_version"] + 1
                if operation_result["note_version"] != expected_version:
                    raise BenchmarkCorrectnessError("update version did not increment once")
                versions[operation["note_id"]] = expected_version
                acknowledged.append(operation_result["sync_sequence"])
            return SampleObservation(
                timed.request_ms,
                decode_ms,
                batch_size,
                self._outcomes(results),
            )

        result = self._measure_serial(
            name=f"push_update_{batch_size}",
            category="push",
            parameters={"batch_size": batch_size, "workload": "valid_update"},
            setup_ms=setup_ms,
            sample=sample,
        )
        result.correctness.update(self._stream_correctness(user, acknowledged))
        result.correctness["all_measured_operations_applied"] = (
            result.outcomes.get("applied", 0) == batch_size * self.config.samples
        )
        return result

    def _push_replay_workload(self, batch_size: int) -> ScenarioResult:
        setup_started = time.perf_counter()
        user = self._new_user(f"push-replay-{batch_size}")
        operations = self.data.create_operations(
            batch_size,
            title_prefix="Replay target",
            content_size=256,
        )
        original_results = self._push_setup_operations(user, operations)
        original_sequences = [result["sync_sequence"] for result in original_results]
        setup_ms = (time.perf_counter() - setup_started) * 1000

        def sample(index: int, warmup: bool) -> SampleObservation:
            del index, warmup
            timed, body, decode_ms = self._push(user, operations)
            results = body["results"]
            if any(result["outcome"] != "applied" or not result["replayed"] for result in results):
                raise BenchmarkCorrectnessError("identical push was not a durable replay")
            if [result["sync_sequence"] for result in results] != original_sequences:
                raise BenchmarkCorrectnessError("replay changed the original sequence")
            return SampleObservation(
                timed.request_ms,
                decode_ms,
                batch_size,
                self._outcomes(results),
            )

        result = self._measure_serial(
            name=f"push_replay_{batch_size}",
            category="push",
            parameters={"batch_size": batch_size, "workload": "idempotent_replay"},
            setup_ms=setup_ms,
            sample=sample,
        )
        state = self.database.user_state(user.user_id)
        result.correctness.update(self._stream_correctness(user, original_sequences))
        result.correctness["replays_created_no_changes"] = state["changes"] == batch_size
        result.correctness["all_measured_results_replayed"] = (
            result.outcomes.get("replayed", 0) == batch_size * self.config.samples
        )
        return result

    def _push_conflict_workload(self, batch_size: int) -> ScenarioResult:
        setup_started = time.perf_counter()
        user = self._new_user(f"push-conflict-{batch_size}")
        seeded, _ = self._seed_notes(
            user,
            batch_size,
            label="Conflict target",
            content_size=128,
        )
        winning_updates = [
            {
                "operation_id": str(self.data.uuid()),
                "type": "update",
                "note_id": operation["note_id"],
                "base_version": 1,
                "content": "Winning version two",
            }
            for operation in seeded
        ]
        self._push_setup_operations(user, winning_updates)
        setup_ms = (time.perf_counter() - setup_started) * 1000

        def sample(index: int, warmup: bool) -> SampleObservation:
            del warmup
            operations = [
                {
                    "operation_id": str(self.data.uuid()),
                    "type": "update",
                    "note_id": operation["note_id"],
                    "base_version": 1,
                    "content": f"Stale attempt {index}",
                }
                for operation in seeded
            ]
            timed, body, decode_ms = self._push(user, operations)
            results = body["results"]
            if any(
                result["outcome"] != "conflict"
                or result["note_version"] != 2
                or result["sync_sequence"] is not None
                for result in results
            ):
                raise BenchmarkCorrectnessError("stale updates did not remain conflicts")
            return SampleObservation(
                timed.request_ms,
                decode_ms,
                batch_size,
                self._outcomes(results),
            )

        result = self._measure_serial(
            name=f"push_conflict_{batch_size}",
            category="push",
            parameters={"batch_size": batch_size, "workload": "stale_update"},
            setup_ms=setup_ms,
            sample=sample,
        )
        state = self.database.user_state(user.user_id)
        result.correctness.update(self._stream_correctness(user, []))
        result.correctness["conflicts_created_no_changes"] = state["changes"] == batch_size * 2
        result.correctness["all_measured_operations_conflicted"] = (
            result.outcomes.get("conflict", 0) == batch_size * self.config.samples
        )
        return result

    def _push_mixed_workload(self, batch_size: int) -> ScenarioResult:
        setup_started = time.perf_counter()
        user = self._new_user(f"push-mixed-{batch_size}")
        total_calls = self.config.warmups + self.config.samples
        update_positions = [index for index in range(batch_size) if index % 4 == 1]
        conflict_positions = [index for index in range(batch_size) if index % 4 == 2]
        delete_positions = [index for index in range(batch_size) if index % 4 == 3]
        seeded_per_call = len(update_positions) + len(conflict_positions) + len(delete_positions)
        seeded, _ = self._seed_notes(
            user,
            seeded_per_call * total_calls,
            label="Mixed target",
            content_size=128,
        )
        plans: List[Dict[int, Dict[str, Any]]] = []
        cursor = 0
        conflict_targets: List[Dict[str, Any]] = []
        for _ in range(total_calls):
            plan: Dict[int, Dict[str, Any]] = {}
            for position in update_positions + conflict_positions + delete_positions:
                plan[position] = seeded[cursor]
                cursor += 1
                if position in conflict_positions:
                    conflict_targets.append(plan[position])
            plans.append(plan)
        if conflict_targets:
            conflict_winners = [
                {
                    "operation_id": str(self.data.uuid()),
                    "type": "update",
                    "note_id": target["note_id"],
                    "base_version": 1,
                    "content": "Conflict winner",
                }
                for target in conflict_targets
            ]
            self._push_setup_operations(user, conflict_winners)
        setup_ms = (time.perf_counter() - setup_started) * 1000
        call_index = 0
        acknowledged: List[int] = []

        def sample(index: int, warmup: bool) -> SampleObservation:
            nonlocal call_index
            del index, warmup
            plan = plans[call_index]
            call_index += 1
            operations: List[Dict[str, Any]] = []
            expected: List[str] = []
            for position in range(batch_size):
                operation_type = position % 4
                if operation_type == 0:
                    operations.append(
                        self.data.create_operation(
                            title="Mixed create",
                            content=self.data.content(128),
                        )
                    )
                    expected.append("applied")
                elif operation_type == 1:
                    operations.append(
                        {
                            "operation_id": str(self.data.uuid()),
                            "type": "update",
                            "note_id": plan[position]["note_id"],
                            "base_version": 1,
                            "content": "Mixed update",
                        }
                    )
                    expected.append("applied")
                elif operation_type == 2:
                    operations.append(
                        {
                            "operation_id": str(self.data.uuid()),
                            "type": "update",
                            "note_id": plan[position]["note_id"],
                            "base_version": 1,
                            "content": "Mixed stale update",
                        }
                    )
                    expected.append("conflict")
                else:
                    operations.append(
                        {
                            "operation_id": str(self.data.uuid()),
                            "type": "delete",
                            "note_id": plan[position]["note_id"],
                            "base_version": 1,
                        }
                    )
                    expected.append("applied")
            timed, body, decode_ms = self._push(user, operations)
            operation_results = body["results"]
            if [result["outcome"] for result in operation_results] != expected:
                raise BenchmarkCorrectnessError("mixed outcomes did not match the workload")
            acknowledged.extend(
                result["sync_sequence"]
                for result in operation_results
                if result["sync_sequence"] is not None
            )
            return SampleObservation(
                timed.request_ms,
                decode_ms,
                batch_size,
                self._outcomes(operation_results),
            )

        result = self._measure_serial(
            name=f"push_mixed_{batch_size}",
            category="push",
            parameters={
                "batch_size": batch_size,
                "workload": "create/update/conflict/delete",
            },
            setup_ms=setup_ms,
            sample=sample,
        )
        result.correctness.update(self._stream_correctness(user, acknowledged))
        expected_conflicts = len(conflict_positions) * self.config.samples
        result.correctness["expected_conflict_count"] = (
            result.outcomes.get("conflict", 0) == expected_conflicts
        )
        result.correctness["no_infrastructure_failures"] = result.measurements["http_statuses"] == {
            "200": self.config.samples
        }
        return result

    def _execute_concurrent_pushes(
        self,
        requests: Sequence[Tuple[AuthenticatedUser, Sequence[Dict[str, Any]]]],
    ) -> ConcurrentObservation:
        ready = threading.Barrier(len(requests) + 1)
        start_event = threading.Event()

        def worker(
            user: AuthenticatedUser,
            operations: Sequence[Dict[str, Any]],
        ) -> Tuple[float, Dict[str, Any]]:
            worker_client = self.client.fork()
            try:
                ready.wait(timeout=self.config.request_timeout_seconds)
                if not start_event.wait(timeout=self.config.request_timeout_seconds):
                    raise BenchmarkTimeout("concurrent cohort did not start")
                timed, body, _ = self._push(user, operations, client=worker_client)
                return timed.request_ms, body
            finally:
                worker_client.close()

        with ThreadPoolExecutor(max_workers=len(requests)) as executor:
            futures = [executor.submit(worker, user, operations) for user, operations in requests]
            ready.wait(timeout=self.config.request_timeout_seconds)
            started = time.perf_counter()
            start_event.set()
            completed = [future.result() for future in futures]
            wall_ms = (time.perf_counter() - started) * 1000

        bodies = [body for _, body in completed]
        request_ms = [latency for latency, _ in completed]
        all_results = [result for body in bodies for result in body["results"]]
        return ConcurrentObservation(
            wall_ms=wall_ms,
            request_ms=request_ms,
            bodies=bodies,
            operations=len(all_results),
            outcomes=self._outcomes(all_results),
        )

    def _measure_concurrent(
        self,
        *,
        name: str,
        parameters: Dict[str, Any],
        setup_ms: float,
        cohort: Callable[[int], Sequence[Tuple[AuthenticatedUser, Sequence[Dict[str, Any]]]]],
        validate: Callable[[ConcurrentObservation], None],
    ) -> ScenarioResult:
        call_index = 0
        for _ in range(self.config.warmups):
            self._check_deadline()
            observation = self._execute_concurrent_pushes(cohort(call_index))
            validate(observation)
            call_index += 1

        self.database.reset_statement_stats()
        recorder_before = self.client.recorder.snapshot()
        observations: List[ConcurrentObservation] = []
        measured_started = time.perf_counter()
        for _ in range(self.config.samples):
            self._check_deadline()
            observation = self._execute_concurrent_pushes(cohort(call_index))
            validate(observation)
            observations.append(observation)
            call_index += 1
        measured_seconds = time.perf_counter() - measured_started
        database_stats = self.database.statement_stats()
        recorder_delta = self.client.recorder.snapshot().difference(recorder_before)

        operations = sum(observation.operations for observation in observations)
        outcomes: Counter[str] = Counter()
        for observation in observations:
            outcomes.update(observation.outcomes)
        newly_applied = max(
            outcomes.get("applied", 0) - outcomes.get("replayed", 0),
            0,
        )
        database_stats["statement_calls_per_http_request"] = (
            round(
                database_stats["statement_calls"] / recorder_delta.requests,
                6,
            )
            if recorder_delta.requests
            else 0.0
        )
        result = ScenarioResult(
            name=name,
            category="concurrency",
            parameters=parameters,
            setup_ms=round(setup_ms, 6),
            latency_ms=Distribution.from_samples(
                [observation.wall_ms for observation in observations]
            ),
            measured_seconds=round(measured_seconds, 6),
            http_requests=recorder_delta.requests,
            response_bytes=recorder_delta.response_bytes,
            operations=operations,
            requests_per_second=round(recorder_delta.requests / measured_seconds, 6),
            operations_per_second=round(operations / measured_seconds, 6),
            newly_applied_operations_per_second=round(
                newly_applied / measured_seconds,
                6,
            ),
            database=database_stats,
            outcomes=dict(outcomes),
            correctness={"cohort_validation": True},
        )
        individual_samples = [
            latency for observation in observations for latency in observation.request_ms
        ]
        result.measurements.update(
            {
                "individual_request_latency_ms": vars(
                    Distribution.from_samples(individual_samples)
                ),
                "http_statuses": recorder_delta.statuses,
                "http_paths": recorder_delta.paths,
                "outcome_rates_percent": self._outcome_rates(outcomes, operations),
                "infrastructure_failure_rate_percent": 0.0,
            }
        )
        return result

    def concurrency_workloads(self) -> List[ScenarioResult]:
        results: List[ScenarioResult] = []
        for devices in self.config.device_counts:
            results.append(self._concurrent_same_user_valid(devices))
            results.append(self._concurrent_independent_users(devices))
            results.append(self._concurrent_same_note_conflict(devices))
            results.append(self._concurrent_same_operation_retry(devices))
        self._add_contention_comparisons(results)
        return results

    def _concurrent_same_user_valid(self, devices: int) -> ScenarioResult:
        setup_started = time.perf_counter()
        user = self._new_user(f"same-user-valid-{devices}")
        calls = self.config.warmups + self.config.samples
        note_count = devices * self.config.operations_per_device * calls
        seeded, _ = self._seed_notes(
            user,
            note_count,
            label="Same user target",
            content_size=64,
        )
        setup_ms = (time.perf_counter() - setup_started) * 1000
        acknowledged: List[int] = []

        def cohort(call_index: int):
            cohort_size = devices * self.config.operations_per_device
            start = call_index * cohort_size
            selected = seeded[start : start + cohort_size]
            requests = []
            for device in range(devices):
                device_notes = selected[
                    device * self.config.operations_per_device : (device + 1)
                    * self.config.operations_per_device
                ]
                operations = [
                    {
                        "operation_id": str(self.data.uuid()),
                        "type": "update",
                        "note_id": note["note_id"],
                        "base_version": 1,
                        "content": f"same-user-device-{device}",
                    }
                    for note in device_notes
                ]
                requests.append((user, operations))
            return requests

        def validate(observation: ConcurrentObservation) -> None:
            operation_results = [
                result for body in observation.bodies for result in body["results"]
            ]
            if any(result["outcome"] != "applied" for result in operation_results):
                raise BenchmarkCorrectnessError("same-user distinct updates did not all apply")
            acknowledged.extend(result["sync_sequence"] for result in operation_results)

        result = self._measure_concurrent(
            name=f"concurrency_same_user_valid_{devices}",
            parameters={
                "devices": devices,
                "account_layout": "shared_user_distinct_notes",
                "operations_per_device": self.config.operations_per_device,
            },
            setup_ms=setup_ms,
            cohort=cohort,
            validate=validate,
        )
        result.correctness.update(self._stream_correctness(user, acknowledged))
        result.correctness["all_updates_applied"] = result.outcomes.get("applied", 0) == (
            devices * self.config.operations_per_device * self.config.samples
        )
        return result

    def _concurrent_independent_users(self, devices: int) -> ScenarioResult:
        setup_started = time.perf_counter()
        users = [self._new_user(f"independent-{devices}-{index}") for index in range(devices)]
        calls = self.config.warmups + self.config.samples
        seeded_by_user: Dict[str, List[Dict[str, Any]]] = {}
        owned_ids: Dict[str, set] = {}
        for user in users:
            seeded, _ = self._seed_notes(
                user,
                self.config.operations_per_device * calls,
                label="Independent target",
                content_size=64,
            )
            seeded_by_user[user.user_id] = seeded
            owned_ids[user.user_id] = {note["note_id"] for note in seeded}
        setup_ms = (time.perf_counter() - setup_started) * 1000
        acknowledged: Dict[str, List[int]] = {user.user_id: [] for user in users}

        def cohort(call_index: int):
            requests = []
            start = call_index * self.config.operations_per_device
            for device, user in enumerate(users):
                selected = seeded_by_user[user.user_id][
                    start : start + self.config.operations_per_device
                ]
                operations = [
                    {
                        "operation_id": str(self.data.uuid()),
                        "type": "update",
                        "note_id": note["note_id"],
                        "base_version": 1,
                        "content": f"independent-device-{device}",
                    }
                    for note in selected
                ]
                requests.append((user, operations))
            return requests

        def validate(observation: ConcurrentObservation) -> None:
            if len(observation.bodies) != devices:
                raise BenchmarkCorrectnessError("independent cohort response count changed")
            for user, body in zip(users, observation.bodies):
                if any(result["outcome"] != "applied" for result in body["results"]):
                    raise BenchmarkCorrectnessError("independent update did not apply")
                acknowledged[user.user_id].extend(
                    result["sync_sequence"] for result in body["results"]
                )

        result = self._measure_concurrent(
            name=f"concurrency_independent_users_{devices}",
            parameters={
                "devices": devices,
                "account_layout": "one_user_per_device",
                "operations_per_device": self.config.operations_per_device,
            },
            setup_ms=setup_ms,
            cohort=cohort,
            validate=validate,
        )
        for index, user in enumerate(users):
            user_checks = self._stream_correctness(user, acknowledged[user.user_id])
            result.correctness.update(
                {f"user_{index}_{name}": passed for name, passed in user_checks.items()}
            )
        result.correctness["all_updates_applied"] = result.outcomes.get("applied", 0) == (
            devices * self.config.operations_per_device * self.config.samples
        )
        result.correctness["no_cross_user_note_ids"] = self._verify_user_event_isolation(
            users,
            owned_ids,
        )
        return result

    def _verify_user_event_isolation(
        self,
        users: Sequence[AuthenticatedUser],
        owned_ids: Dict[str, set],
    ) -> bool:
        for user in users:
            cursor = 0
            snapshot: Optional[int] = None
            observed_ids = set()
            while True:
                params: Dict[str, Any] = {"after_sequence": cursor, "limit": 100}
                if snapshot is not None:
                    params["snapshot_sequence"] = snapshot
                timed = self.client.request(
                    "GET",
                    "/api/v1/sync/changes",
                    headers=user.headers,
                    params=params,
                )
                if timed.response.status_code != 200:
                    return False
                body, _ = timed.json()
                snapshot = body["snapshot_sequence"]
                observed_ids.update(change["note_id"] for change in body["changes"])
                cursor = body["next_sequence"]
                if not body["has_more"]:
                    break
            if not observed_ids.issubset(owned_ids[user.user_id]):
                return False
        return True

    def _concurrent_same_note_conflict(self, devices: int) -> ScenarioResult:
        setup_started = time.perf_counter()
        user = self._new_user(f"same-note-conflict-{devices}")
        calls = self.config.warmups + self.config.samples
        seeded, _ = self._seed_notes(
            user,
            calls,
            label="Contended note",
            content_size=64,
        )
        setup_ms = (time.perf_counter() - setup_started) * 1000
        acknowledged: List[int] = []

        def cohort(call_index: int):
            note_id = seeded[call_index]["note_id"]
            return [
                (
                    user,
                    [
                        {
                            "operation_id": str(self.data.uuid()),
                            "type": "update",
                            "note_id": note_id,
                            "base_version": 1,
                            "content": f"candidate-{device}",
                        }
                    ],
                )
                for device in range(devices)
            ]

        def validate(observation: ConcurrentObservation) -> None:
            operation_results = [body["results"][0] for body in observation.bodies]
            outcomes = Counter(result["outcome"] for result in operation_results)
            if outcomes["applied"] != 1 or outcomes["conflict"] != devices - 1:
                raise BenchmarkCorrectnessError("same-base race did not have exactly one winner")
            winner = next(result for result in operation_results if result["outcome"] == "applied")
            acknowledged.append(winner["sync_sequence"])

        result = self._measure_concurrent(
            name=f"concurrency_same_note_conflict_{devices}",
            parameters={
                "devices": devices,
                "account_layout": "shared_user_shared_note",
                "operations_per_device": 1,
            },
            setup_ms=setup_ms,
            cohort=cohort,
            validate=validate,
        )
        result.correctness.update(self._stream_correctness(user, acknowledged))
        result.correctness["one_winner_per_sample"] = result.outcomes.get("applied", 0) == (
            self.config.samples
        )
        result.correctness["remaining_results_conflict"] = (
            result.outcomes.get("conflict", 0) == (devices - 1) * self.config.samples
        )
        return result

    def _concurrent_same_operation_retry(self, devices: int) -> ScenarioResult:
        setup_started = time.perf_counter()
        user = self._new_user(f"same-operation-{devices}")
        calls = self.config.warmups + self.config.samples
        seeded, _ = self._seed_notes(
            user,
            calls,
            label="Retry target",
            content_size=64,
        )
        setup_ms = (time.perf_counter() - setup_started) * 1000
        acknowledged: List[int] = []
        operations = [
            {
                "operation_id": str(self.data.uuid()),
                "type": "update",
                "note_id": seeded[index]["note_id"],
                "base_version": 1,
                "content": "Identical concurrent retry",
            }
            for index in range(calls)
        ]

        def cohort(call_index: int):
            operation = operations[call_index]
            return [(user, [operation]) for _ in range(devices)]

        def validate(observation: ConcurrentObservation) -> None:
            operation_results = [body["results"][0] for body in observation.bodies]
            if any(result["outcome"] != "applied" for result in operation_results):
                raise BenchmarkCorrectnessError("identical concurrent retry changed outcome")
            replay_count = sum(bool(result["replayed"]) for result in operation_results)
            if replay_count != devices - 1:
                raise BenchmarkCorrectnessError("concurrent retry did not deduplicate exactly once")
            sequences = {result["sync_sequence"] for result in operation_results}
            if len(sequences) != 1:
                raise BenchmarkCorrectnessError("concurrent retry allocated duplicate sequences")
            acknowledged.extend(sequences)

        result = self._measure_concurrent(
            name=f"concurrency_same_operation_retry_{devices}",
            parameters={
                "devices": devices,
                "account_layout": "shared_user_identical_operation_id",
                "operations_per_device": 1,
            },
            setup_ms=setup_ms,
            cohort=cohort,
            validate=validate,
        )
        result.correctness.update(self._stream_correctness(user, acknowledged))
        result.correctness["one_sequence_per_sample"] = len(set(acknowledged)) == (
            self.config.warmups + self.config.samples
        )
        result.correctness["measured_replay_count"] = result.outcomes.get("replayed", 0) == (
            (devices - 1) * self.config.samples
        )
        return result

    @staticmethod
    def _add_contention_comparisons(results: Sequence[ScenarioResult]) -> None:
        by_name = {result.name: result for result in results}
        for result in results:
            if not result.name.startswith("concurrency_same_user_valid_"):
                continue
            devices = result.parameters["devices"]
            independent = by_name.get(f"concurrency_independent_users_{devices}")
            if independent is None or not independent.operations_per_second:
                continue
            result.measurements["throughput_vs_independent_ratio"] = round(
                result.operations_per_second / independent.operations_per_second,
                6,
            )
            result.measurements["throughput_degradation_percent"] = round(
                (1 - result.operations_per_second / independent.operations_per_second) * 100,
                3,
            )

    def failure_workloads(self) -> List[ScenarioResult]:
        return [
            self._latency_injection_workload(),
            self._lost_push_response_workload(),
            self._local_pull_commit_failure_workload(),
        ]

    def _latency_injection_workload(self) -> ScenarioResult:
        setup_started = time.perf_counter()
        user = self._new_user("latency-injection")
        setup_ms = (time.perf_counter() - setup_started) * 1000
        delay_ms = 25.0 if self.config.mode == "smoke" else 100.0
        server_samples: List[float] = []

        def sample(index: int, warmup: bool) -> SampleObservation:
            del index
            timed = self.client.request(
                "GET",
                "/api/v1/sync/bootstrap",
                headers=user.headers,
                artificial_delay_ms=delay_ms,
            )
            if timed.response.status_code != 200:
                raise BenchmarkCorrectnessError("latency-injected request failed")
            body, decode_ms = timed.json()
            if body["snapshot_sequence"] != 0 or body["notes"]:
                raise BenchmarkCorrectnessError("latency injection changed the response")
            if not warmup:
                server_samples.append(timed.request_ms)
            return SampleObservation(timed.end_to_end_ms, decode_ms, 0, {})

        result = self._measure_serial(
            name="failure_request_latency_injection",
            category="failure",
            parameters={
                "artificial_client_delay_ms": delay_ms,
                "delay_location": "before HTTP request",
            },
            setup_ms=setup_ms,
            sample=sample,
            notes=[
                "Artificial delay is reported separately and is not database or server latency."
            ],
        )
        result.measurements["server_request_latency_ms"] = vars(
            Distribution.from_samples(server_samples)
        )
        result.correctness["delay_did_not_change_state"] = (
            self.database.user_state(user.user_id)["sync_sequence"] == 0
        )
        return result

    def _lost_push_response_workload(self) -> ScenarioResult:
        setup_started = time.perf_counter()
        user = self._new_user("lost-push-response")
        setup_ms = (time.perf_counter() - setup_started) * 1000
        acknowledged: List[int] = []

        def sample(index: int, warmup: bool) -> SampleObservation:
            del warmup
            operation = self.data.create_operation(
                title=f"Lost response {index}",
                content=self.data.content(128),
            )
            started = time.perf_counter()
            first = self.client.request(
                "POST",
                "/api/v1/sync/push",
                headers=user.headers,
                json={"operations": [operation]},
            )
            if first.response.status_code != 200:
                raise BenchmarkCorrectnessError("the deliberately discarded push failed")
            retry, body, decode_ms = self._push(user, [operation])
            result = body["results"][0]
            if result["outcome"] != "applied" or not result["replayed"]:
                raise BenchmarkCorrectnessError("lost-response retry was not replayed")
            acknowledged.append(result["sync_sequence"])
            recovery_ms = (time.perf_counter() - started) * 1000
            return SampleObservation(
                recovery_ms,
                decode_ms,
                1,
                self._outcomes([result]),
            )

        result = self._measure_serial(
            name="failure_lost_push_response",
            category="failure",
            parameters={"failure": "discard first successful push response"},
            setup_ms=setup_ms,
            sample=sample,
        )
        result.correctness.update(self._stream_correctness(user, acknowledged))
        result.correctness["every_retry_replayed"] = result.outcomes.get("replayed", 0) == (
            self.config.samples
        )
        result.measurements["http_requests_per_sample"] = round(
            result.http_requests / self.config.samples,
            3,
        )
        return result

    def _local_pull_commit_failure_workload(self) -> ScenarioResult:
        from tests.support.sync_device import LocalCommitError, SimulatedDevice

        class SimulatorTransport:
            def __init__(self, api_client: ApiClient) -> None:
                self.api_client = api_client

            def get(self, path: str, **kwargs: Any):
                return self.api_client.request("GET", path, **kwargs).response

            def post(self, path: str, **kwargs: Any):
                return self.api_client.request("POST", path, **kwargs).response

        setup_started = time.perf_counter()
        fixtures = []
        calls = self.config.warmups + self.config.samples
        transport = SimulatorTransport(self.client)
        for index in range(calls):
            user = self._new_user(f"local-commit-{index}")
            device = SimulatedDevice(
                transport,
                user.headers,
                name=f"benchmark-device-{index}",
            )
            device.bootstrap()
            operations, _ = self._seed_notes(
                user,
                1,
                label="Local commit target",
                content_size=64,
            )
            fixtures.append((user, device, UUID(operations[0]["note_id"])))
        setup_ms = (time.perf_counter() - setup_started) * 1000
        fixture_index = 0

        def sample(index: int, warmup: bool) -> SampleObservation:
            nonlocal fixture_index
            del index, warmup
            user, device, note_id = fixtures[fixture_index]
            fixture_index += 1
            cursor_before = device.state.cursor
            device.storage.fail_next_commit = True
            started = time.perf_counter()
            try:
                device.pull_changes()
            except LocalCommitError:
                pass
            else:
                raise BenchmarkCorrectnessError("local commit failure was not injected")
            if device.state.cursor != cursor_before or note_id in device.state.notes:
                raise BenchmarkCorrectnessError("failed local commit advanced device state")
            device.pull_changes()
            recovery_ms = (time.perf_counter() - started) * 1000
            if device.state.cursor != 1 or note_id not in device.state.notes:
                raise BenchmarkCorrectnessError("device did not recover the pulled note")
            return SampleObservation(recovery_ms, None, 1, {"recovered": 1})

        result = self._measure_serial(
            name="failure_local_pull_commit",
            category="failure",
            parameters={"failure": "atomic local commit rejected before cursor advance"},
            setup_ms=setup_ms,
            sample=sample,
        )
        result.correctness["all_devices_recovered"] = (
            result.outcomes.get("recovered", 0) == self.config.samples
        )
        result.correctness["server_state_unchanged_by_local_failures"] = all(
            self.database.user_state(user.user_id)["sync_sequence"] == 1
            and self.database.user_state(user.user_id)["changes"] == 1
            for user, _, _ in fixtures
        )
        result.measurements["http_requests_per_sample"] = round(
            result.http_requests / self.config.samples,
            3,
        )
        return result
