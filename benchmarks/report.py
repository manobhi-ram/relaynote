import json
from typing import Any, Dict, List, Sequence

from benchmarks.models import ScenarioResult


def derive_findings(results: Sequence[ScenarioResult]) -> List[str]:
    findings: List[str] = []
    by_name = {result.name: result for result in results}

    reconciliation = [
        result for result in results if result.name.startswith("pull_reconciliation_")
    ]
    if reconciliation:
        largest = max(reconciliation, key=lambda result: result.parameters["changes"])
        changes = largest.parameters["changes"]
        ratio = largest.measurements.get("latency_ratio_to_metadata_p50", 0)
        requests = largest.measurements.get("http_requests_per_sample", 0)
        findings.append(
            f"N+1 hydration: {changes} metadata events required {requests:g} HTTP requests "
            f"per reconciliation sample and had a {ratio:.2f}x p50 latency ratio versus "
            "metadata-only pull."
        )

    same_user = [
        result for result in results if result.name.startswith("concurrency_same_user_valid_")
    ]
    if same_user:
        largest = max(same_user, key=lambda result: result.parameters["devices"])
        devices = largest.parameters["devices"]
        independent = by_name.get(f"concurrency_independent_users_{devices}")
        if independent is not None:
            shared_lock_ms = (
                largest.database.get("categories", {})
                .get("user_write_lock", {})
                .get("total_exec_ms", 0.0)
            )
            independent_lock_ms = (
                independent.database.get("categories", {})
                .get("user_write_lock", {})
                .get("total_exec_ms", 0.0)
            )
            lock_ratio = shared_lock_ms / independent_lock_ms if independent_lock_ms else 0.0
            findings.append(
                f"Per-user lock serialization: at {devices} devices, shared-user write-lock "
                f"statements accumulated {shared_lock_ms:.2f} ms versus "
                f"{independent_lock_ms:.2f} ms for independent users ({lock_ratio:.1f}x); "
                f"observed throughput was {largest.operations_per_second:.2f} versus "
                f"{independent.operations_per_second:.2f} work items/s."
            )

    push_sizes = [result for result in results if result.name.startswith("push_create_")]
    if push_sizes:
        largest = max(push_sizes, key=lambda result: result.parameters["batch_size"])
        smallest = by_name.get("push_create_1")
        if smallest is not None:
            latency_ratio = largest.latency_ms.p50 / smallest.latency_ms.p50
            lock_calls = (
                largest.database.get("categories", {}).get("user_write_lock", {}).get("calls", 0)
            )
            findings.append(
                f"Sequential push transactions: batch {largest.parameters['batch_size']} had "
                f"{latency_ratio:.2f}x the p50 request latency of batch 1 and issued "
                f"{lock_calls} measured user write-lock statements across its samples."
            )
    return findings


def render_markdown(report: Dict[str, Any]) -> str:
    run = report["run"]
    environment = report["environment"]
    lines = [
        "# RelayNote synchronization benchmark report",
        "",
        f"- Status: **{report['summary']['status']}**",
        f"- Mode: `{run['mode']}`",
        f"- Seed: `{run['seed']}`",
        f"- Warmups: `{run['warmups']}`",
        f"- Measured samples per serial scenario: `{run['samples']}`",
        f"- Started: `{run['started_at_utc']}`",
        f"- Runtime: `{report['summary']['runtime_seconds']:.3f}s`",
        f"- PostgreSQL schema: `{environment['database']['schema_revision']}`",
        "",
        "Smoke-mode p99 values are descriptive only. A p99 is marked reliable only when it has "
        "at least 100 samples.",
        "",
        "## Scenario comparison",
        "",
        "| Scenario | Samples | p50 ms | p95 ms | p99 ms | bytes/sample | req/s | work/s | "
        "new apply/s | conflict % | replay % | HTTP | DB calls | Correct |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | "
        "---: | ---: | :---: |",
    ]
    for scenario in report["scenarios"]:
        latency = scenario["latency_ms"]
        outcome_rates = scenario.get("measurements", {}).get("outcome_rates_percent", {})
        response_bytes_per_sample = scenario.get("measurements", {}).get(
            "response_bytes_per_sample",
            scenario["response_bytes"] / latency["count"],
        )
        p99 = f"{latency['p99']:.3f}"
        if not latency["p99_reliable"]:
            p99 += "*"
        lines.append(
            f"| `{scenario['name']}` | {latency['count']} | {latency['p50']:.3f} | "
            f"{latency['p95']:.3f} | {p99} | {response_bytes_per_sample:.0f} | "
            f"{scenario['requests_per_second']:.2f} | "
            f"{scenario['operations_per_second']:.2f} | "
            f"{scenario['newly_applied_operations_per_second']:.2f} | "
            f"{outcome_rates.get('conflict', 0.0):.1f} | "
            f"{outcome_rates.get('replayed', 0.0):.1f} | {scenario['http_requests']} | "
            f"{scenario['database'].get('statement_calls', 0)} | "
            f"{'yes' if scenario['passed'] else 'NO'} |"
        )

    lines.extend(["", "## Measured bottleneck indicators", ""])
    findings = report["summary"].get("findings", [])
    if findings:
        lines.extend(f"- {finding}" for finding in findings)
    else:
        lines.append("- The selected workload did not include enough paired scenarios.")

    lines.extend(["", "## Correctness", ""])
    failed = [scenario for scenario in report["scenarios"] if not scenario["passed"]]
    if not failed:
        lines.append("All scenario correctness assertions passed.")
    else:
        for scenario in failed:
            failed_checks = [name for name, passed in scenario["correctness"].items() if not passed]
            lines.append(f"- `{scenario['name']}` failed: {', '.join(failed_checks)}")

    lines.extend(
        [
            "",
            "## Environment",
            "",
            "```json",
            json.dumps(environment, indent=2, sort_keys=True),
            "```",
            "",
            "## Reproduction",
            "",
        ]
    )
    for command in report["reproduction_commands"]:
        lines.extend(["```bash", command, "```", ""])

    lines.extend(
        [
            "## Measurement limitations",
            "",
            "- Results describe this local container environment, not production capacity.",
            "- HTTP uses an internal Docker network without TLS, a reverse proxy, or internet "
            "latency.",
            "- `pg_stat_statements` instrumentation adds small overhead and reports aggregate SQL "
            "time.",
            "- PostgreSQL statement execution time can include lock waiting, but does not isolate "
            "every "
            "source of queueing such as SQLAlchemy pool acquisition.",
            "- Server serialization is included in HTTP latency; client JSON decoding is reported "
            "separately where measured.",
            "- Performance budgets are opt-in because shared runners have unstable latency.",
            "",
        ]
    )
    return "\n".join(lines)
