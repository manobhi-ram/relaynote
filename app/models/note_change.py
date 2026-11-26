from datetime import datetime
from uuid import UUID

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    String,
    Uuid,
    func,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base, utc_now

CHANGE_CREATED = "created"
CHANGE_UPDATED = "updated"
CHANGE_DELETED = "deleted"


class NoteChange(Base):
    __tablename__ = "note_changes"
    __table_args__ = (
        CheckConstraint("sequence >= 1", name="sequence_positive"),
        CheckConstraint("note_version >= 1", name="note_version_positive"),
        CheckConstraint(
            "change_type IN ('created', 'updated', 'deleted')",
            name="change_type_valid",
        ),
        ForeignKeyConstraint(
            ["note_id", "owner_id"],
            ["notes.id", "notes.owner_id"],
            ondelete="CASCADE",
        ),
        Index("ix_note_changes_owner_note", "owner_id", "note_id"),
    )

    owner_id: Mapped[UUID] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey("users.id", ondelete="CASCADE"),
        primary_key=True,
    )
    sequence: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    note_id: Mapped[UUID] = mapped_column(Uuid(as_uuid=True), nullable=False)
    note_version: Mapped[int] = mapped_column(Integer, nullable=False)
    change_type: Mapped[str] = mapped_column(String(16), nullable=False)
    changed_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        default=utc_now,
        server_default=func.now(),
        nullable=False,
    )
