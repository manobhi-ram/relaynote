from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

import pytest
from alembic.config import Config
from sqlalchemy import MetaData, Table, create_engine, func, inspect, select
from sqlalchemy.engine import make_url
from sqlalchemy.schema import CreateSchema, DropSchema

from alembic import command
from tests.conftest import test_database_url, test_engine


def test_alembic_upgrade_and_downgrade(tmp_path: Path) -> None:
    database_path = tmp_path / "migration-test.db"
    database_url = f"sqlite+pysqlite:///{database_path}"
    config = Config("alembic.ini")
    config.set_main_option("sqlalchemy.url", database_url)

    command.upgrade(config, "head")
    inspector = inspect(create_engine(database_url))
    assert {"alembic_version", "note_changes", "notes", "sync_operations", "users"}.issubset(
        inspector.get_table_names()
    )
    note_columns = {column["name"] for column in inspector.get_columns("notes")}
    assert {"owner_id", "version", "created_at", "updated_at", "deleted_at"}.issubset(note_columns)
    user_columns = {column["name"] for column in inspector.get_columns("users")}
    assert {"minimum_valid_cursor", "sync_sequence"}.issubset(user_columns)
    assert inspector.get_pk_constraint("sync_operations")["constrained_columns"] == [
        "owner_id",
        "operation_id",
    ]

    command.downgrade(config, "base")
    inspector = inspect(create_engine(database_url))
    assert "notes" not in inspector.get_table_names()
    assert "users" not in inspector.get_table_names()


def test_phase_two_migration_preserves_phase_one_data(tmp_path: Path) -> None:
    database_path = tmp_path / "upgrade-from-phase-one.db"
    database_url = f"sqlite+pysqlite:///{database_path}"
    config = Config("alembic.ini")
    config.set_main_option("sqlalchemy.url", database_url)
    engine = create_engine(database_url)

    command.upgrade(config, "20261120_0001")
    phase_one_metadata = MetaData()
    users = Table("users", phase_one_metadata, autoload_with=engine)
    notes = Table("notes", phase_one_metadata, autoload_with=engine)
    # Reflected SQLite UUID columns are CHAR(32), so bind their stored representation directly.
    user_id = uuid4().hex
    note_id = uuid4().hex
    with engine.begin() as connection:
        connection.execute(
            users.insert().values(
                id=user_id,
                email="existing@example.com",
                password_hash="existing-password-hash",
            )
        )
        connection.execute(
            notes.insert().values(
                id=note_id,
                owner_id=user_id,
                title="Existing note",
                content="Existing content",
                version=4,
            )
        )

    command.upgrade(config, "head")
    phase_two_metadata = MetaData()
    upgraded_users = Table("users", phase_two_metadata, autoload_with=engine)
    upgraded_notes = Table("notes", phase_two_metadata, autoload_with=engine)
    note_changes = Table("note_changes", phase_two_metadata, autoload_with=engine)
    with engine.connect() as connection:
        upgraded_user = connection.execute(
            select(upgraded_users).where(upgraded_users.c.id == user_id)
        ).one()
        upgraded_note = connection.execute(
            select(upgraded_notes).where(upgraded_notes.c.id == note_id)
        ).one()
        change_count = connection.scalar(select(func.count()).select_from(note_changes))

    assert upgraded_user.sync_sequence == 0
    assert upgraded_user.minimum_valid_cursor == 0
    assert upgraded_note.title == "Existing note"
    assert upgraded_note.content == "Existing content"
    assert upgraded_note.version == 4
    assert upgraded_note.deleted_at is None
    assert change_count == 0

    inspector = inspect(engine)
    note_index_names = {index["name"] for index in inspector.get_indexes("notes")}
    assert "ix_notes_owner_active_updated" in note_index_names
    note_unique_constraints = {
        constraint["name"] for constraint in inspector.get_unique_constraints("notes")
    }
    assert "uq_notes_id_owner_id" in note_unique_constraints
    assert inspector.get_pk_constraint("note_changes")["constrained_columns"] == [
        "owner_id",
        "sequence",
    ]

    command.downgrade(config, "20261120_0001")
    inspector = inspect(engine)
    assert "note_changes" not in inspector.get_table_names()
    assert "deleted_at" not in {column["name"] for column in inspector.get_columns("notes")}
    assert "sync_sequence" not in {column["name"] for column in inspector.get_columns("users")}
    legacy_metadata = MetaData()
    legacy_notes = Table("notes", legacy_metadata, autoload_with=engine)
    with engine.connect() as connection:
        assert (
            connection.scalar(select(legacy_notes.c.title).where(legacy_notes.c.id == note_id))
            == "Existing note"
        )


def test_push_migration_preserves_phase_two_data(tmp_path: Path) -> None:
    database_path = tmp_path / "upgrade-from-phase-two.db"
    database_url = f"sqlite+pysqlite:///{database_path}"
    config = Config("alembic.ini")
    config.set_main_option("sqlalchemy.url", database_url)
    engine = create_engine(database_url)

    command.upgrade(config, "20261120_0002")
    phase_two_metadata = MetaData()
    users = Table("users", phase_two_metadata, autoload_with=engine)
    notes = Table("notes", phase_two_metadata, autoload_with=engine)
    note_changes = Table("note_changes", phase_two_metadata, autoload_with=engine)
    user_id = uuid4().hex
    note_id = uuid4().hex
    deleted_at = datetime.now(timezone.utc)
    with engine.begin() as connection:
        connection.execute(
            users.insert().values(
                id=user_id,
                email="phase-two@example.com",
                password_hash="existing-password-hash",
                sync_sequence=1,
            )
        )
        connection.execute(
            notes.insert().values(
                id=note_id,
                owner_id=user_id,
                title="",
                content="",
                version=8,
                deleted_at=deleted_at,
                updated_at=deleted_at,
            )
        )
        connection.execute(
            note_changes.insert().values(
                owner_id=user_id,
                sequence=1,
                note_id=note_id,
                note_version=8,
                change_type="deleted",
                changed_at=deleted_at,
            )
        )

    command.upgrade(config, "head")
    upgraded_metadata = MetaData()
    upgraded_users = Table("users", upgraded_metadata, autoload_with=engine)
    upgraded_notes = Table("notes", upgraded_metadata, autoload_with=engine)
    upgraded_changes = Table("note_changes", upgraded_metadata, autoload_with=engine)
    sync_operations = Table("sync_operations", upgraded_metadata, autoload_with=engine)
    with engine.connect() as connection:
        upgraded_user = connection.execute(
            select(upgraded_users).where(upgraded_users.c.id == user_id)
        ).one()
        upgraded_note = connection.execute(
            select(upgraded_notes).where(upgraded_notes.c.id == note_id)
        ).one()
        upgraded_change = connection.execute(select(upgraded_changes)).one()
        operation_count = connection.scalar(select(func.count()).select_from(sync_operations))

    assert upgraded_user.sync_sequence == 1
    assert upgraded_user.minimum_valid_cursor == 0
    assert upgraded_note.version == 8
    assert upgraded_note.deleted_at is not None
    assert upgraded_change.sequence == 1
    assert upgraded_change.change_type == "deleted"
    assert operation_count == 0

    command.downgrade(config, "20261120_0002")
    inspector = inspect(engine)
    assert "sync_operations" not in inspector.get_table_names()
    assert "minimum_valid_cursor" not in {
        column["name"] for column in inspector.get_columns("users")
    }
    preserved_metadata = MetaData()
    preserved_notes = Table("notes", preserved_metadata, autoload_with=engine)
    preserved_changes = Table("note_changes", preserved_metadata, autoload_with=engine)
    with engine.connect() as connection:
        assert (
            connection.scalar(
                select(preserved_notes.c.version).where(preserved_notes.c.id == note_id)
            )
            == 8
        )
        assert connection.scalar(select(func.count()).select_from(preserved_changes)) == 1


@pytest.mark.postgresql
def test_postgresql_migrations_preserve_existing_data() -> None:
    if test_engine.dialect.name != "postgresql":
        pytest.skip("PostgreSQL migration behavior requires TEST_DATABASE_URL")

    schema_name = f"relaynote_migration_{uuid4().hex}"
    with test_engine.begin() as connection:
        connection.execute(CreateSchema(schema_name))

    migration_url = make_url(test_database_url).update_query_dict(
        {"options": f"-csearch_path={schema_name}"}
    )
    migration_url_string = migration_url.render_as_string(hide_password=False)
    config = Config("alembic.ini")
    config.set_main_option("sqlalchemy.url", migration_url_string.replace("%", "%%"))
    migration_engine = create_engine(migration_url)
    user_id = uuid4()
    note_id = uuid4()

    try:
        command.upgrade(config, "20261120_0001")
        phase_one_metadata = MetaData()
        users = Table("users", phase_one_metadata, autoload_with=migration_engine)
        notes = Table("notes", phase_one_metadata, autoload_with=migration_engine)
        with migration_engine.begin() as connection:
            connection.execute(
                users.insert().values(
                    id=user_id,
                    email="postgres-existing@example.com",
                    password_hash="existing-password-hash",
                )
            )
            connection.execute(
                notes.insert().values(
                    id=note_id,
                    owner_id=user_id,
                    title="PostgreSQL existing note",
                    content="Existing content",
                    version=7,
                )
            )

        command.upgrade(config, "20261120_0002")
        phase_two_metadata = MetaData()
        phase_two_users = Table("users", phase_two_metadata, autoload_with=migration_engine)
        phase_two_notes = Table("notes", phase_two_metadata, autoload_with=migration_engine)
        phase_two_changes = Table(
            "note_changes",
            phase_two_metadata,
            autoload_with=migration_engine,
        )
        deleted_at = datetime.now(timezone.utc)
        with migration_engine.begin() as connection:
            connection.execute(
                phase_two_users.update()
                .where(phase_two_users.c.id == user_id)
                .values(sync_sequence=1)
            )
            connection.execute(
                phase_two_notes.update()
                .where(phase_two_notes.c.id == note_id)
                .values(
                    title="",
                    content="",
                    version=8,
                    updated_at=deleted_at,
                    deleted_at=deleted_at,
                )
            )
            connection.execute(
                phase_two_changes.insert().values(
                    owner_id=user_id,
                    sequence=1,
                    note_id=note_id,
                    note_version=8,
                    change_type="deleted",
                    changed_at=deleted_at,
                )
            )

        command.upgrade(config, "head")
        upgraded_metadata = MetaData()
        upgraded_users = Table("users", upgraded_metadata, autoload_with=migration_engine)
        upgraded_notes = Table("notes", upgraded_metadata, autoload_with=migration_engine)
        note_changes = Table(
            "note_changes",
            upgraded_metadata,
            autoload_with=migration_engine,
        )
        sync_operations = Table(
            "sync_operations",
            upgraded_metadata,
            autoload_with=migration_engine,
        )
        with migration_engine.connect() as connection:
            upgraded_user = connection.execute(
                select(upgraded_users).where(upgraded_users.c.id == user_id)
            ).one()
            upgraded_note = connection.execute(
                select(upgraded_notes).where(upgraded_notes.c.id == note_id)
            ).one()
            upgraded_change = connection.execute(select(note_changes)).one()
            assert connection.scalar(select(func.count()).select_from(sync_operations)) == 0

        assert upgraded_user.sync_sequence == 1
        assert upgraded_user.minimum_valid_cursor == 0
        assert upgraded_note.title == ""
        assert upgraded_note.content == ""
        assert upgraded_note.version == 8
        assert upgraded_note.deleted_at is not None
        assert upgraded_change.sequence == 1
        assert upgraded_change.change_type == "deleted"

        inspector = inspect(migration_engine)
        change_foreign_keys = inspector.get_foreign_keys("note_changes")
        assert any(
            foreign_key["constrained_columns"] == ["note_id", "owner_id"]
            and foreign_key["referred_columns"] == ["id", "owner_id"]
            for foreign_key in change_foreign_keys
        )
        operation_foreign_keys = inspector.get_foreign_keys("sync_operations")
        assert any(
            foreign_key["constrained_columns"] == ["owner_id"]
            and foreign_key["referred_table"] == "users"
            and foreign_key["options"].get("ondelete") == "CASCADE"
            for foreign_key in operation_foreign_keys
        )
        assert inspector.get_pk_constraint("sync_operations")["constrained_columns"] == [
            "owner_id",
            "operation_id",
        ]

        command.downgrade(config, "20261120_0002")
        inspector = inspect(migration_engine)
        assert "sync_operations" not in inspector.get_table_names()
        assert "minimum_valid_cursor" not in {
            column["name"] for column in inspector.get_columns("users")
        }
        preserved_metadata = MetaData()
        preserved_notes = Table("notes", preserved_metadata, autoload_with=migration_engine)
        preserved_changes = Table(
            "note_changes",
            preserved_metadata,
            autoload_with=migration_engine,
        )
        with migration_engine.connect() as connection:
            assert (
                connection.scalar(
                    select(preserved_notes.c.version).where(preserved_notes.c.id == note_id)
                )
                == 8
            )
            assert connection.scalar(select(func.count()).select_from(preserved_changes)) == 1

        command.downgrade(config, "20261120_0001")
        legacy_metadata = MetaData()
        legacy_notes = Table("notes", legacy_metadata, autoload_with=migration_engine)
        with migration_engine.connect() as connection:
            legacy_note = connection.execute(
                select(legacy_notes).where(legacy_notes.c.id == note_id)
            ).one()
        assert legacy_note.title == ""
        assert legacy_note.version == 8
        command.downgrade(config, "base")
    finally:
        migration_engine.dispose()
        with test_engine.begin() as connection:
            connection.execute(DropSchema(schema_name, cascade=True, if_exists=True))
