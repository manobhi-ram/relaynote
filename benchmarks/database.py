from dataclasses import dataclass
from typing import Any, Dict, Iterable, Optional

import psycopg
from psycopg.rows import dict_row
from sqlalchemy.engine import make_url

from benchmarks.client import BenchmarkError


@dataclass(frozen=True)
class DatabaseIdentity:
    host: str
    port: int
    database: str


class BenchmarkDatabase:
    def __init__(self, database_url: str, *, allow_reset: str) -> None:
        parsed = make_url(database_url)
        if parsed.get_backend_name() != "postgresql":
            raise BenchmarkError("benchmarks require PostgreSQL")
        if not parsed.database or not parsed.database.endswith("_benchmark"):
            raise BenchmarkError("benchmark database name must end in '_benchmark'")
        if allow_reset != parsed.database:
            raise BenchmarkError(
                "BENCHMARK_ALLOW_RESET must exactly match the benchmark database name"
            )

        self.identity = DatabaseIdentity(
            host=parsed.host or "localhost",
            port=parsed.port or 5432,
            database=parsed.database,
        )
        psycopg_url = parsed.set(drivername="postgresql").render_as_string(hide_password=False)
        self._connection = psycopg.connect(psycopg_url, row_factory=dict_row, autocommit=True)

    def close(self) -> None:
        self._connection.close()

    def __enter__(self) -> "BenchmarkDatabase":
        return self

    def __exit__(self, exc_type: Any, exc: Any, traceback: Any) -> None:
        del exc_type, exc, traceback
        self.close()

    def prepare_observability(self) -> None:
        with self._connection.cursor() as cursor:
            cursor.execute("CREATE EXTENSION IF NOT EXISTS pg_stat_statements")

    def reset_statement_stats(self) -> None:
        with self._connection.cursor() as cursor:
            cursor.execute("SELECT pg_stat_statements_reset()")

    @staticmethod
    def _statement_category(query: str) -> Optional[str]:
        normalized = " ".join(query.lower().split())
        if "pg_stat_statements" in normalized:
            return None
        if "from users" in normalized and "for update" in normalized:
            return "user_write_lock"
        if "from users" in normalized and "for share" in normalized:
            return "user_read_lock"
        if "from notes" in normalized and "for update" in normalized:
            return "note_write_lock"
        return "other"

    def statement_stats(self) -> Dict[str, Any]:
        query = """
            SELECT query, calls, total_exec_time
            FROM pg_stat_statements
            WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
        """
        categories: Dict[str, Dict[str, float]] = {}
        with self._connection.cursor() as cursor:
            cursor.execute(query)
            rows = cursor.fetchall()

        for row in rows:
            category = self._statement_category(row["query"])
            if category is None:
                continue
            current = categories.setdefault(category, {"calls": 0.0, "total_exec_ms": 0.0})
            current["calls"] += float(row["calls"])
            current["total_exec_ms"] += float(row["total_exec_time"])

        statement_calls = int(sum(value["calls"] for value in categories.values()))
        total_exec_ms = sum(value["total_exec_ms"] for value in categories.values())
        normalized_categories: Dict[str, Dict[str, float]] = {}
        for name, value in categories.items():
            calls = int(value["calls"])
            normalized_categories[name] = {
                "calls": calls,
                "total_exec_ms": round(value["total_exec_ms"], 6),
                "mean_exec_ms": round(value["total_exec_ms"] / calls, 6) if calls else 0.0,
            }
        return {
            "statement_calls": statement_calls,
            "total_exec_ms": round(total_exec_ms, 6),
            "categories": normalized_categories,
            "source": "pg_stat_statements",
        }

    def cleanup_benchmark_users(self, email_prefix: str = "relaynote-benchmark-") -> int:
        with self._connection.cursor() as cursor:
            cursor.execute(
                "DELETE FROM users WHERE email LIKE %s",
                (f"{email_prefix}%",),
            )
            return cursor.rowcount

    def user_state(self, user_id: str) -> Dict[str, int]:
        query = """
            SELECT
                users.sync_sequence,
                users.minimum_valid_cursor,
                (SELECT count(*) FROM note_changes WHERE owner_id = users.id) AS changes,
                (SELECT count(DISTINCT sequence)
                   FROM note_changes WHERE owner_id = users.id) AS distinct_sequences,
                COALESCE((SELECT min(sequence)
                            FROM note_changes WHERE owner_id = users.id), 0) AS min_sequence,
                COALESCE((SELECT max(sequence)
                            FROM note_changes WHERE owner_id = users.id), 0) AS max_sequence,
                (SELECT count(*) FROM sync_operations
                  WHERE owner_id = users.id) AS operations,
                (SELECT count(DISTINCT operation_id) FROM sync_operations
                  WHERE owner_id = users.id) AS distinct_operations,
                (SELECT count(*) FROM notes
                  WHERE owner_id = users.id AND deleted_at IS NULL) AS active_notes,
                (SELECT count(*) FROM notes
                  WHERE owner_id = users.id AND deleted_at IS NOT NULL) AS tombstones
            FROM users
            WHERE users.id = %s
        """
        with self._connection.cursor() as cursor:
            cursor.execute(query, (user_id,))
            row = cursor.fetchone()
        if row is None:
            raise BenchmarkError("benchmark user disappeared during verification")
        return {key: int(value) for key, value in row.items()}

    def acknowledged_sequences_exist(self, user_id: str, sequences: Iterable[int]) -> bool:
        expected = set(sequences)
        if not expected:
            return True
        with self._connection.cursor() as cursor:
            cursor.execute(
                "SELECT sequence FROM note_changes WHERE owner_id = %s AND sequence = ANY(%s)",
                (user_id, list(expected)),
            )
            observed = {int(row["sequence"]) for row in cursor.fetchall()}
        return observed == expected

    def environment(self) -> Dict[str, Any]:
        settings = (
            "server_version",
            "max_connections",
            "shared_buffers",
            "effective_cache_size",
            "synchronous_commit",
            "fsync",
            "full_page_writes",
        )
        values: Dict[str, str] = {}
        with self._connection.cursor() as cursor:
            for setting in settings:
                cursor.execute(f"SHOW {setting}")
                row = cursor.fetchone()
                values[setting] = str(next(iter(row.values())))
            cursor.execute("SELECT version() AS version")
            version = cursor.fetchone()["version"]
            cursor.execute("SELECT version_num FROM alembic_version")
            schema_revision = cursor.fetchone()["version_num"]
        return {
            "identity": {
                "host": self.identity.host,
                "port": self.identity.port,
                "database": self.identity.database,
            },
            "version": version,
            "schema_revision": schema_revision,
            "settings": values,
        }
