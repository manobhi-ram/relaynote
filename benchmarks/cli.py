import argparse
import json
import os
import sys
import time
from dataclasses import asdict, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Optional, Sequence, Tuple

from benchmarks.budgets import evaluate_budgets, load_budgets
from benchmarks.client import ApiClient, BenchmarkError, RequestRecorder
from benchmarks.database import BenchmarkDatabase
from benchmarks.metadata import runtime_metadata
from benchmarks.models import BenchmarkConfig
from benchmarks.report import derive_findings, render_markdown
from benchmarks.workloads import WorkloadRunner

WORKLOADS = ("bootstrap", "pull", "push", "concurrency", "failure")


def _integer_tuple(value: str, *, minimum: int, maximum: int) -> Tuple[int, ...]:
    try:
        values = tuple(int(item.strip()) for item in value.split(",") if item.strip())
    except ValueError as exc:
        raise argparse.ArgumentTypeError("values must be comma-separated integers") from exc
    if not values:
        raise argparse.ArgumentTypeError("at least one value is required")
    if len(values) != len(set(values)):
        raise argparse.ArgumentTypeError("values must not contain duplicates")
    if any(item < minimum or item > maximum for item in values):
        raise argparse.ArgumentTypeError(f"values must be between {minimum} and {maximum}")
    return values


def _positive_int(value: str) -> int:
    parsed = int(value)
    if parsed < 1:
        raise argparse.ArgumentTypeError("value must be positive")
    return parsed


def _nonnegative_int(value: str) -> int:
    parsed = int(value)
    if parsed < 0:
        raise argparse.ArgumentTypeError("value must be nonnegative")
    return parsed


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="relaynote-benchmark",
        description="Reproducible RelayNote synchronization benchmarks",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)
    run = subparsers.add_parser("run", help="execute benchmark workloads")
    run.add_argument(
        "--mode",
        choices=("smoke", "extended"),
        default=os.getenv("BENCHMARK_MODE", "smoke"),
    )
    run.add_argument("--seed", type=int)
    run.add_argument("--warmups", type=_nonnegative_int)
    run.add_argument("--samples", type=_positive_int)
    run.add_argument("--max-runtime-seconds", type=_positive_int)
    run.add_argument("--request-timeout-seconds", type=float)
    run.add_argument(
        "--workload",
        action="append",
        choices=("all",) + WORKLOADS,
        help="repeat to select workloads; defaults to all",
    )
    run.add_argument("--bootstrap-counts")
    run.add_argument("--pull-sizes")
    run.add_argument("--push-sizes")
    run.add_argument("--device-counts")
    run.add_argument("--operations-per-device", type=_positive_int)
    run.add_argument("--base-url", default=os.getenv("BENCHMARK_BASE_URL"))
    run.add_argument("--database-url", default=os.getenv("BENCHMARK_DATABASE_URL"))
    run.add_argument("--allow-reset", default=os.getenv("BENCHMARK_ALLOW_RESET"))
    run.add_argument(
        "--output-dir",
        type=Path,
        default=Path(os.getenv("BENCHMARK_OUTPUT_DIR", "benchmark-results")),
    )
    run.add_argument("--output-json", type=Path)
    run.add_argument("--output-markdown", type=Path)
    run.add_argument("--budget-file", type=Path)
    return parser


def _configuration(args: argparse.Namespace) -> BenchmarkConfig:
    config = BenchmarkConfig.defaults(args.mode)
    selected = tuple(args.workload or ("all",))
    workloads = WORKLOADS if "all" in selected else tuple(selected)
    if len(workloads) != len(set(workloads)):
        raise BenchmarkError("workload selections must not contain duplicates")

    updates: Dict[str, Any] = {"workloads": workloads}
    for name in (
        "seed",
        "warmups",
        "samples",
        "max_runtime_seconds",
        "request_timeout_seconds",
        "operations_per_device",
    ):
        value = getattr(args, name)
        if value is not None:
            updates[name] = value
    if args.bootstrap_counts:
        updates["bootstrap_counts"] = _integer_tuple(
            args.bootstrap_counts,
            minimum=1,
            maximum=500,
        )
    if args.pull_sizes:
        updates["pull_sizes"] = _integer_tuple(
            args.pull_sizes,
            minimum=1,
            maximum=100,
        )
    if args.push_sizes:
        updates["push_sizes"] = _integer_tuple(
            args.push_sizes,
            minimum=1,
            maximum=50,
        )
    if args.device_counts:
        updates["device_counts"] = _integer_tuple(
            args.device_counts,
            minimum=1,
            maximum=32,
        )
    config = replace(config, **updates)
    if config.samples > 1000:
        raise BenchmarkError("samples must not exceed 1000")
    if config.warmups > 100:
        raise BenchmarkError("warmups must not exceed 100")
    if not 10 <= config.max_runtime_seconds <= 7200:
        raise BenchmarkError("max runtime must be between 10 and 7200 seconds")
    if not 1 <= config.request_timeout_seconds <= 300:
        raise BenchmarkError("request timeout must be between 1 and 300 seconds")
    if not 1 <= config.operations_per_device <= 50:
        raise BenchmarkError("operations per device must be between 1 and 50")
    return config


def _commands(config: BenchmarkConfig) -> Sequence[str]:
    common = (
        f"--seed {config.seed} --warmups {config.warmups} --samples {config.samples} "
        f"--max-runtime-seconds {config.max_runtime_seconds} "
        f"--request-timeout-seconds {config.request_timeout_seconds:g} "
        f"--bootstrap-counts {','.join(map(str, config.bootstrap_counts))} "
        f"--pull-sizes {','.join(map(str, config.pull_sizes))} "
        f"--push-sizes {','.join(map(str, config.push_sizes))} "
        f"--device-counts {','.join(map(str, config.device_counts))} "
        f"--operations-per-device {config.operations_per_device}"
    )
    selections = " ".join(f"--workload {workload}" for workload in config.workloads)
    commands = [f"./scripts/run-benchmarks {config.mode} {selections} {common}"]
    commands.extend(
        f"./scripts/run-benchmarks {config.mode} --workload {workload} {common}"
        for workload in config.workloads
    )
    return commands


def _output_paths(args: argparse.Namespace, mode: str) -> Tuple[Path, Path]:
    output_json = args.output_json or args.output_dir / f"phase2c2-{mode}.json"
    output_markdown = args.output_markdown or args.output_dir / f"phase2c2-{mode}.md"
    return output_json, output_markdown


def _write_outputs(payload: Dict[str, Any], json_path: Path, markdown_path: Path) -> None:
    json_path.parent.mkdir(parents=True, exist_ok=True)
    markdown_path.parent.mkdir(parents=True, exist_ok=True)
    json_path.write_text(
        json.dumps(payload, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    markdown_path.write_text(render_markdown(payload), encoding="utf-8")


def run(args: argparse.Namespace) -> int:
    config = _configuration(args)
    if not args.base_url:
        raise BenchmarkError("BENCHMARK_BASE_URL or --base-url is required")
    if not args.database_url:
        raise BenchmarkError("BENCHMARK_DATABASE_URL or --database-url is required")
    if not args.allow_reset:
        raise BenchmarkError("BENCHMARK_ALLOW_RESET or --allow-reset is required")

    output_json, output_markdown = _output_paths(args, config.mode)
    started_at = datetime.now(timezone.utc)
    runtime_started = time.perf_counter()
    recorder = RequestRecorder()
    results = []
    environment: Dict[str, Any] = {"runtime": runtime_metadata()}

    with BenchmarkDatabase(args.database_url, allow_reset=args.allow_reset) as database:
        database.prepare_observability()
        database.cleanup_benchmark_users()
        environment["database"] = database.environment()
        environment["http"] = {
            "base_url": ApiClient.safe_endpoint(args.base_url),
            "transport": "HTTP over the internal Docker network",
            "tls": False,
            "uvicorn_workers": 1,
        }
        try:
            with ApiClient(
                args.base_url,
                timeout_seconds=config.request_timeout_seconds,
                recorder=recorder,
            ) as client:
                health = client.request("GET", "/health")
                if health.response.status_code != 200:
                    raise BenchmarkError("benchmark API health check failed")
                runner = WorkloadRunner(client=client, database=database, config=config)
                results = runner.run()
        finally:
            database.cleanup_benchmark_users()

    budgets = load_budgets(args.budget_file) if args.budget_file else {}
    budget_violations = evaluate_budgets(results, budgets)
    all_correct = bool(results) and all(result.passed for result in results)
    status = "passed"
    if not all_correct:
        status = "correctness_failed"
    elif budget_violations:
        status = "budget_failed"
    runtime_seconds = time.perf_counter() - runtime_started
    payload = {
        "schema_version": 1,
        "run": {
            **asdict(config),
            "started_at_utc": started_at.isoformat(),
        },
        "environment": environment,
        "scenarios": [result.to_dict() for result in results],
        "summary": {
            "status": status,
            "all_correct": all_correct,
            "scenario_count": len(results),
            "runtime_seconds": round(runtime_seconds, 6),
            "findings": derive_findings(results),
            "budget_file": str(args.budget_file) if args.budget_file else None,
            "budget_violations": budget_violations,
        },
        "reproduction_commands": list(_commands(config)),
    }
    _write_outputs(payload, output_json, output_markdown)
    print(f"wrote {output_json}")
    print(f"wrote {output_markdown}")
    print(f"status={status} scenarios={len(results)} runtime={runtime_seconds:.3f}s")
    if not all_correct:
        return 1
    if budget_violations:
        return 2
    return 0


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = _parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "run":
            return run(args)
    except (BenchmarkError, ValueError, OSError, json.JSONDecodeError) as exc:
        print(f"benchmark failed: {exc}", file=sys.stderr)
        return 1
    parser.error("unknown command")
    return 2
