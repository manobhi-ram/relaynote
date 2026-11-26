import os
import platform
import sys
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path
from typing import Any, Dict, Optional


def _read_text(path: str) -> Optional[str]:
    try:
        return Path(path).read_text(encoding="utf-8").strip()
    except (FileNotFoundError, PermissionError, OSError):
        return None


def _container_memory_limit() -> Optional[str]:
    value = _read_text("/sys/fs/cgroup/memory.max")
    if value is not None:
        return value
    return _read_text("/sys/fs/cgroup/memory/memory.limit_in_bytes")


def _container_cpu_limit() -> Optional[str]:
    value = _read_text("/sys/fs/cgroup/cpu.max")
    if value is not None:
        return value
    quota = _read_text("/sys/fs/cgroup/cpu/cpu.cfs_quota_us")
    period = _read_text("/sys/fs/cgroup/cpu/cpu.cfs_period_us")
    if quota is None or period is None:
        return None
    return f"quota={quota}, period={period}"


def _package_versions() -> Dict[str, str]:
    packages = (
        "relaynote",
        "fastapi",
        "uvicorn",
        "sqlalchemy",
        "psycopg",
        "pydantic",
        "httpx",
        "alembic",
    )
    versions = {}
    for package in packages:
        try:
            versions[package] = version(package)
        except PackageNotFoundError:
            versions[package] = "not-installed"
    return versions


def runtime_metadata() -> Dict[str, Any]:
    meminfo = _read_text("/proc/meminfo")
    memory_total = None
    if meminfo:
        first_line = meminfo.splitlines()[0]
        memory_total = first_line.split(":", 1)[1].strip() if ":" in first_line else None
    return {
        "python": sys.version,
        "platform": platform.platform(),
        "machine": platform.machine(),
        "processor": platform.processor() or "not-reported",
        "cpu_count": os.cpu_count(),
        "container_memory_limit": _container_memory_limit(),
        "container_cpu_limit": _container_cpu_limit(),
        "container_memory_total": memory_total,
        "packages": _package_versions(),
        "git": {
            "sha": os.getenv("BENCHMARK_GIT_SHA", "not-reported"),
            "dirty": os.getenv("BENCHMARK_GIT_DIRTY", "not-reported"),
        },
        "host": {
            "os": os.getenv("BENCHMARK_HOST_OS", "not-reported"),
            "architecture": os.getenv("BENCHMARK_HOST_ARCH", "not-reported"),
            "cpu": os.getenv("BENCHMARK_HOST_CPU", "not-reported") or "not-reported",
            "memory_bytes": os.getenv("BENCHMARK_HOST_MEMORY_BYTES", "not-reported")
            or "not-reported",
        },
    }
