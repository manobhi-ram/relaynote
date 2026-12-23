from uuid import UUID

from sqlalchemy import CheckConstraint, Uuid
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class SyncGeneration(Base):
    __tablename__ = "sync_generation"
    __table_args__ = (CheckConstraint("id = 1", name="single_witness"),)

    id: Mapped[int] = mapped_column(primary_key=True, autoincrement=False)
    generation: Mapped[UUID] = mapped_column(Uuid(), nullable=False)
