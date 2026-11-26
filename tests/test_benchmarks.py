import json
from pathlib import Path

import httpx
import pytest

from benchmarks.budgets import evaluate_budgets, load_budgets
from benchmarks.cli import _configuration, _parser
from benchmarks.client import ApiClient, BenchmarkError, RequestRecorder
from benchmarks.data import DeterministicData
from benchmarks.database import BenchmarkDatabase
from benchmarks.models import Distribution, ScenarioResult, percentile
from benchmarks.report import render_markdown


def scenario_result(name: str = "example") -> ScenarioResult:
    return ScenarioResult(
        name=name,
        category="test",
        parameters={},
        setup_ms=1.0,
        latency_ms=Distribution.from_samples([10.0, 20.0, 30.0]),
        measured_seconds=1.0,
        http_requests=3,
        response_bytes=300,
        operations=6,
        requests_per_second=3.0,
        operations_per_second=6.0,
        database={"statement_calls": 9},
        correctness={"invariant": True},
    )


def test_percentile_uses_linear_interpolation() -> None:
    samples = [1.0, 2.0, 3.0, 4.0]

    assert percentile(samples, 0.0) == 1.0
    assert percentile(samples, 0.5) == 2.5
    assert percentile(samples, 0.95) == pytest.approx(3.85)
    assert percentile(samples, 1.0) == 4.0


def test_percentile_rejects_invalid_inputs() -> None:
    with pytest.raises(ValueError, match="at least one"):
        percentile([], 0.5)
    with pytest.raises(ValueError, match="between zero and one"):
        percentile([1.0], 1.1)


def test_distribution_marks_low_sample_p99_as_descriptive() -> None:
    smoke = Distribution.from_samples([1.0, 2.0, 3.0])
    extended = Distribution.from_samples([float(index) for index in range(100)])

    assert smoke.p99_reliable is False
    assert extended.p99_reliable is True
    assert smoke.count == 3
    assert smoke.mean == 2.0


def test_benchmark_database_requires_an_explicit_isolated_target() -> None:
    with pytest.raises(BenchmarkError, match="require PostgreSQL"):
        BenchmarkDatabase("sqlite:///benchmark.db", allow_reset="benchmark.db")

    with pytest.raises(BenchmarkError, match="must end in '_benchmark'"):
        BenchmarkDatabase(
            "postgresql+psycopg://user:password@localhost/relaynote_test",
            allow_reset="relaynote_test",
        )

    with pytest.raises(BenchmarkError, match="must exactly match"):
        BenchmarkDatabase(
            "postgresql+psycopg://user:password@localhost/relaynote_benchmark",
            allow_reset="some_other_benchmark",
        )


def test_request_recorder_redacts_note_ids_and_computes_deltas() -> None:
    recorder = RequestRecorder()
    before = recorder.snapshot()
    note_id = "01234567-89ab-4def-8123-456789abcdef"
    note_response = httpx.Response(
        200,
        content=b'{"content":"not retained by the recorder"}',
        request=httpx.Request(
            "GET",
            f"http://relaynote.test/api/v1/notes/{note_id}",
        ),
    )
    recorder.record("GET", note_response)
    recorder.record(
        "POST",
        httpx.Response(
            409,
            content=b"conflict",
            request=httpx.Request("POST", "http://relaynote.test/api/v1/sync/push"),
        ),
    )

    delta = recorder.snapshot().difference(before)

    assert delta.requests == 2
    assert delta.response_bytes == len(note_response.content) + len(b"conflict")
    assert delta.statuses == {"200": 1, "409": 1}
    assert delta.paths == {
        "GET /api/v1/notes/{note_id}": 1,
        "POST /api/v1/sync/push": 1,
    }
    assert note_id not in repr(delta)
    assert "not retained" not in repr(delta)


def test_safe_endpoint_omits_credentials_and_paths() -> None:
    endpoint = ApiClient.safe_endpoint(
        "http://benchmark-user:benchmark-password@benchmark-api:8000/private?token=secret"
    )

    assert endpoint == "http://benchmark-api:8000"


def test_cli_configuration_is_bounded_and_selectable() -> None:
    args = _parser().parse_args(
        [
            "run",
            "--mode",
            "smoke",
            "--workload",
            "pull",
            "--workload",
            "push",
            "--samples",
            "4",
            "--warmups",
            "0",
            "--pull-sizes",
            "1,100",
            "--push-sizes",
            "1,50",
        ]
    )

    config = _configuration(args)

    assert config.workloads == ("pull", "push")
    assert config.samples == 4
    assert config.warmups == 0
    assert config.pull_sizes == (1, 100)
    assert config.push_sizes == (1, 50)


def test_cli_configuration_rejects_duplicate_workloads() -> None:
    args = _parser().parse_args(["run", "--workload", "pull", "--workload", "pull"])

    with pytest.raises(BenchmarkError, match="must not contain duplicates"):
        _configuration(args)


def test_seeded_workload_data_is_reproducible_and_varied() -> None:
    first = DeterministicData(42)
    second = DeterministicData(42)

    first_operations = first.create_operations(
        3,
        title_prefix="Deterministic",
        content_size=96,
    )
    second_operations = second.create_operations(
        3,
        title_prefix="Deterministic",
        content_size=96,
    )

    assert first_operations == second_operations
    assert len({operation["note_id"] for operation in first_operations}) == 3
    assert len({operation["operation_id"] for operation in first_operations}) == 3
    assert len({operation["content"] for operation in first_operations}) == 3


def test_budget_evaluation_is_opt_in_and_directional(tmp_path: Path) -> None:
    budget_path = tmp_path / "budgets.json"
    budget_path.write_text(
        json.dumps(
            {
                "example": {
                    "p95_ms_max": 20.0,
                    "operations_per_second_min": 10.0,
                }
            }
        ),
        encoding="utf-8",
    )

    budgets = load_budgets(budget_path)
    violations = evaluate_budgets([scenario_result()], budgets)

    assert {violation["metric"] for violation in violations} == {
        "p95_ms_max",
        "operations_per_second_min",
    }


def test_budget_rejects_unknown_metrics(tmp_path: Path) -> None:
    budget_path = tmp_path / "budgets.json"
    budget_path.write_text(
        json.dumps({"example": {"unqualified_magic_threshold": 1}}),
        encoding="utf-8",
    )

    with pytest.raises(ValueError, match="unsupported budget"):
        load_budgets(budget_path)


def test_markdown_report_includes_reproducibility_and_p99_caveat() -> None:
    result = scenario_result()
    payload = {
        "run": {
            "mode": "smoke",
            "seed": 7,
            "warmups": 1,
            "samples": 3,
            "started_at_utc": "2026-11-22T00:00:00+00:00",
        },
        "environment": {
            "database": {"schema_revision": "head"},
            "runtime": {},
        },
        "scenarios": [result.to_dict()],
        "summary": {
            "status": "passed",
            "runtime_seconds": 1.0,
            "findings": [],
        },
        "reproduction_commands": ["./scripts/run-benchmarks smoke"],
    }

    markdown = render_markdown(payload)

    assert "29.800*" in markdown
    assert "All scenario correctness assertions passed" in markdown
    assert "./scripts/run-benchmarks smoke" in markdown
