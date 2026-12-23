"""The external history ledger authorizes one database generation at a time."""

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Tuple
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.models.sync_generation import SyncGeneration

# One transaction-scoped lock shared by API requests and the operator.
HISTORY_LOCK = 4673760243726848
GENERATION_HEADER = "X-RelayNote-Sync-Generation"
MAX_LEDGER_BYTES = 65536


class HistoryUnavailable(RuntimeError):
    """The service cannot prove which history may be served."""


@dataclass(frozen=True)
class HistoryLedger:
    active: bool
    generations: Tuple[UUID, ...]

    @property
    def latest(self) -> UUID:
        return self.generations[-1]


def parse_generation(value: str) -> UUID:
    generation = UUID(value)
    if generation.version != 4 or str(generation) != value:
        raise ValueError("expected a canonical version-4 UUID")
    return generation


def _unique_fields(pairs: List[Tuple[str, object]]) -> Dict[str, object]:
    fields: Dict[str, object] = {}
    for key, value in pairs:
        if key in fields:
            raise ValueError("duplicate history ledger field")
        fields[key] = value
    return fields


def read_ledger(path: Optional[Path]) -> HistoryLedger:
    if path is None:
        raise HistoryUnavailable("SYNC_HISTORY_FILE is required")
    try:
        with path.open("rb") as stream:
            content = stream.read(MAX_LEDGER_BYTES + 1)
        if len(content) > MAX_LEDGER_BYTES:
            raise ValueError("oversized ledger")
        payload = json.loads(content, object_pairs_hook=_unique_fields)
        if (
            not isinstance(payload, dict)
            or payload.keys() != {"active", "generations"}
            or type(payload["active"]) is not bool
            or not isinstance(payload["generations"], list)
        ):
            raise ValueError("invalid history ledger")
        generations = tuple(parse_generation(value) for value in payload["generations"])
        if not generations or len(set(generations)) != len(generations):
            raise ValueError("empty ledger or reused generation")
    except (OSError, ValueError, TypeError, AttributeError, RecursionError) as exc:
        raise HistoryUnavailable("Cannot verify external sync history ledger") from exc
    return HistoryLedger(payload["active"], generations)


def lock_history(db: Session, *, exclusive: bool = False) -> None:
    if db.get_bind().dialect.name == "postgresql":
        function = "pg_advisory_xact_lock" if exclusive else "pg_advisory_xact_lock_shared"
        db.execute(text(f"SELECT {function}(:key)"), {"key": HISTORY_LOCK})


def require_active_history(db: Session, path: Optional[Path]) -> UUID:
    try:
        lock_history(db)
        ledger = read_ledger(path)
        if not ledger.active:
            raise HistoryUnavailable("Synchronization history is sealed")
        witness = db.get(SyncGeneration, 1, populate_existing=True)
    except SQLAlchemyError as exc:
        raise HistoryUnavailable("Cannot verify the PostgreSQL sync generation") from exc
    if witness is None or witness.generation != ledger.latest:
        raise HistoryUnavailable("Database and external sync generations do not agree")
    return ledger.latest
