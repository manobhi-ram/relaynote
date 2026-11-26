import json
from pathlib import Path
from typing import Any, Dict, List, Sequence

from benchmarks.models import ScenarioResult

SUPPORTED_BUDGETS = {
    "p95_ms_max": lambda result: result.latency_ms.p95,
    "p99_ms_max": lambda result: result.latency_ms.p99,
    "requests_per_second_min": lambda result: result.requests_per_second,
    "operations_per_second_min": lambda result: result.operations_per_second,
}


def load_budgets(path: Path) -> Dict[str, Dict[str, float]]:
    payload = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(payload, dict):
        raise ValueError("budget file must contain a JSON object")
    budgets: Dict[str, Dict[str, float]] = {}
    for scenario, thresholds in payload.items():
        if not isinstance(thresholds, dict):
            raise ValueError(f"budget for {scenario} must be an object")
        unknown = set(thresholds) - set(SUPPORTED_BUDGETS)
        if unknown:
            raise ValueError(f"unsupported budget keys for {scenario}: {sorted(unknown)}")
        budgets[scenario] = {key: float(value) for key, value in thresholds.items()}
    return budgets


def evaluate_budgets(
    results: Sequence[ScenarioResult],
    budgets: Dict[str, Dict[str, float]],
) -> List[Dict[str, Any]]:
    by_name = {result.name: result for result in results}
    violations: List[Dict[str, Any]] = []
    for scenario, thresholds in budgets.items():
        result = by_name.get(scenario)
        if result is None:
            violations.append(
                {
                    "scenario": scenario,
                    "metric": "scenario_present",
                    "expected": True,
                    "observed": False,
                }
            )
            continue
        for metric, threshold in thresholds.items():
            observed = float(SUPPORTED_BUDGETS[metric](result))
            passed = observed <= threshold if metric.endswith("_max") else observed >= threshold
            if not passed:
                violations.append(
                    {
                        "scenario": scenario,
                        "metric": metric,
                        "expected": threshold,
                        "observed": observed,
                    }
                )
    return violations
