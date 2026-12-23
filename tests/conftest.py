import os
import secrets
from collections.abc import Generator
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import UUID

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

os.environ["ENVIRONMENT"] = "test"
os.environ["DATABASE_URL"] = "sqlite+pysqlite:///:memory:"
os.environ.setdefault("SECRET_KEY", secrets.token_urlsafe(48))
os.environ["ACCESS_TOKEN_EXPIRE_MINUTES"] = "30"
history_directory = TemporaryDirectory(prefix="relaynote-test-history-")
history_path = Path(history_directory.name) / "history.json"
os.environ["SYNC_HISTORY_FILE"] = str(history_path)
TEST_GENERATION = UUID("31316400-740d-4d32-bfee-9fd68022b9f5")

from app.core.sync_history import GENERATION_HEADER  # noqa: E402
from app.db.base import Base  # noqa: E402
from app.db.session import get_db  # noqa: E402
from app.main import app  # noqa: E402
from app.models import Note, NoteChange, SyncGeneration, User  # noqa: E402, F401

test_database_url = os.getenv("TEST_DATABASE_URL", "sqlite+pysqlite://")
parsed_url = make_url(test_database_url)

if parsed_url.get_backend_name() == "postgresql":
    if not parsed_url.database or not parsed_url.database.endswith("_test"):
        raise RuntimeError("TEST_DATABASE_URL must point to a database whose name ends in '_test'")
    test_engine = create_engine(test_database_url, pool_pre_ping=True)
else:
    test_engine = create_engine(
        "sqlite+pysqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )

    @event.listens_for(test_engine, "connect")
    def enable_sqlite_foreign_keys(dbapi_connection, connection_record) -> None:
        del connection_record
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()


TestingSessionLocal = sessionmaker(
    bind=test_engine,
    autoflush=False,
    expire_on_commit=False,
)


def override_get_db() -> Generator[Session, None, None]:
    db = TestingSessionLocal()
    try:
        yield db
    finally:
        db.close()


app.dependency_overrides[get_db] = override_get_db


@pytest.fixture(autouse=True)
def reset_database() -> Generator[None, None, None]:
    Base.metadata.drop_all(bind=test_engine)
    Base.metadata.create_all(bind=test_engine)
    history_path.write_text(f'{{"active":true,"generations":["{TEST_GENERATION}"]}}')
    with TestingSessionLocal.begin() as session:
        session.add(SyncGeneration(id=1, generation=TEST_GENERATION))
    yield
    Base.metadata.drop_all(bind=test_engine)


@pytest.fixture
def client() -> Generator[TestClient, None, None]:
    with TestClient(app, headers={GENERATION_HEADER: str(TEST_GENERATION)}) as test_client:
        yield test_client


@pytest.fixture
def db_session() -> Generator[Session, None, None]:
    session = TestingSessionLocal()
    try:
        yield session
    finally:
        session.close()
