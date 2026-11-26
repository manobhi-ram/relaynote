from datetime import datetime
from typing import Optional
from uuid import UUID

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Integer,
    String,
    Uuid,
    func,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base, utc_now

OPERATION_CREATE = "create"
OPERATION_UPDATE = "update"
OPERATION_DELETE = "delete"

OUTCOME_APPLIED = "applied"
OUTCOME_CONFLICT = "conflict"
OUTCOME_NOT_FOUND = "not_found"


class SyncOperation(Base):
    """Durable terminal result for one client-generated push operation."""

    __tablename__ = "sync_operations"
    __table_args__ = (
        CheckConstraint(
            "operation_type IN ('create', 'update', 'delete')",
            name="operation_type_valid",
        ),
        CheckConstraint(
            "outcome IN ('applied', 'conflict', 'not_found')",
            name="outcome_valid",
        ),
        CheckConstraint(
            "note_version IS NULL OR note_version >= 1",
            name="note_version_positive",
        ),
        CheckConstraint(
            "sync_sequence IS NULL OR sync_sequence >= 1",
            name="sync_sequence_positive",
        ),
        CheckConstraint(
            "(outcome = 'applied' AND note_version IS NOT NULL AND sync_sequence IS NOT NULL) OR "
            "(outcome = 'conflict' AND note_version IS NOT NULL AND sync_sequence IS NULL) OR "
            "(outcome = 'not_found' AND note_version IS NULL AND sync_sequence IS NULL)",
            name="outcome_fields_valid",
        ),
    )

    owner_id: Mapped[UUID] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("users.id", ondelete="CASCADE"),
        primary_key=True,
    )
    operation_id: Mapped[UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True)
    request_fingerprint: Mapped[str] = mapped_column(String(64), nullable=False)
    operation_type: Mapped[str] = mapped_column(String(16), nullable=False)
    note_id: Mapped[UUID] = mapped_column(Uuid(as_uuid=True), nullable=False)
    outcome: Mapped[str] = mapped_column(String(16), nullable=False)
    note_version: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    sync_sequence: Mapped[Optional[int]] = mapped_column(BigInteger, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=utc_now,
        server_default=func.now(),
        nullable=False,
    )
