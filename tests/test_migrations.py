from pathlib import Path

from alembic.config import Config
from sqlalchemy import create_engine, inspect

from alembic import command


def test_alembic_upgrade_and_downgrade(tmp_path: Path) -> None:
    database_path = tmp_path / "migration-test.db"
    database_url = f"sqlite+pysqlite:///{database_path}"
    config = Config("alembic.ini")
    config.set_main_option("sqlalchemy.url", database_url)

    command.upgrade(config, "head")
    inspector = inspect(create_engine(database_url))
    assert {"alembic_version", "notes", "users"}.issubset(inspector.get_table_names())
    note_columns = {column["name"] for column in inspector.get_columns("notes")}
    assert {"owner_id", "version", "created_at", "updated_at"}.issubset(note_columns)

    command.downgrade(config, "base")
    inspector = inspect(create_engine(database_url))
    assert "notes" not in inspector.get_table_names()
    assert "users" not in inspector.get_table_names()
