from dataclasses import asdict, dataclass, field
from math import ceil, floor
from typing import Any, Dict, List, Optional, Tuple


def percentile(samples: List[float], quantile: float) -> float:
    """Return a linearly interpolated Type-7 percentile."""

    if not samples:
        raise ValueError("at least one sample is required")
    if not 0 <= quantile <= 1:
        raise ValueError("quantile must be between zero and one")

    ordered = sorted(samples)
    rank = (len(ordered) - 1) * quantile
    lower = floor(rank)
    upper = ceil(rank)
    if lower == upper:
        return ordered[lower]
    weight = rank - lower
    return ordered[lower] + (ordered[upper] - ordered[lower]) * weight


@dataclass(frozen=True)
class Distribution:
    count: int
    minimum: float
    mean: float
    p50: float
    p95: float
    p99: float
    maximum: float
    p99_reliable: bool
    samples: List[float]

    @classmethod
    def from_samples(cls, samples: List[float]) -> "Distribution":
        if not samples:
            raise ValueError("at least one sample is required")
        rounded = [round(value, 6) for value in samples]
        return cls(
            count=len(samples),
            minimum=round(min(samples), 6),
            mean=round(sum(samples) / len(samples), 6),
            p50=round(percentile(samples, 0.50), 6),
            p95=round(percentile(samples, 0.95), 6),
            p99=round(percentile(samples, 0.99), 6),
            maximum=round(max(samples), 6),
            p99_reliable=len(samples) >= 100,
            samples=rounded,
        )


@dataclass
class ScenarioResult:
    name: str
    category: str
    parameters: Dict[str, Any]
    setup_ms: float
    latency_ms: Distribution
    measured_seconds: float
    http_requests: int
    response_bytes: int
    operations: int = 0
    requests_per_second: float = 0.0
    operations_per_second: float = 0.0
    newly_applied_operations_per_second: float = 0.0
    json_decode_ms: Optional[Distribution] = None
    database: Dict[str, Any] = field(default_factory=dict)
    outcomes: Dict[str, int] = field(default_factory=dict)
    measurements: Dict[str, Any] = field(default_factory=dict)
    correctness: Dict[str, bool] = field(default_factory=dict)
    notes: List[str] = field(default_factory=list)

    @property
    def passed(self) -> bool:
        return bool(self.correctness) and all(self.correctness.values())

    def to_dict(self) -> Dict[str, Any]:
        payload = asdict(self)
        payload["passed"] = self.passed
        return payload


@dataclass(frozen=True)
class BenchmarkConfig:
    mode: str
    seed: int
    warmups: int
    samples: int
    max_runtime_seconds: int
    request_timeout_seconds: float
    bootstrap_counts: Tuple[int, ...]
    pull_sizes: Tuple[int, ...]
    push_sizes: Tuple[int, ...]
    device_counts: Tuple[int, ...]
    operations_per_device: int
    workloads: Tuple[str, ...]

    @classmethod
    def defaults(cls, mode: str) -> "BenchmarkConfig":
        if mode == "smoke":
            return cls(
                mode=mode,
                seed=20261122,
                warmups=1,
                samples=3,
                max_runtime_seconds=600,
                request_timeout_seconds=30.0,
                bootstrap_counts=(10, 100, 400, 500),
                pull_sizes=(1, 10, 50, 100),
                push_sizes=(1, 10, 25, 50),
                device_counts=(1, 2, 4, 8),
                operations_per_device=2,
                workloads=("bootstrap", "pull", "push", "concurrency", "failure"),
            )
        if mode == "extended":
            return cls(
                mode=mode,
                seed=20261122,
                warmups=5,
                samples=100,
                max_runtime_seconds=3600,
                request_timeout_seconds=60.0,
                bootstrap_counts=(10, 100, 400, 500),
                pull_sizes=(1, 10, 50, 100),
                push_sizes=(1, 10, 25, 50),
                device_counts=(1, 2, 4, 8),
                operations_per_device=10,
                workloads=("bootstrap", "pull", "push", "concurrency", "failure"),
            )
        raise ValueError("mode must be smoke or extended")
