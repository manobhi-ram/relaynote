from datetime import datetime, timezone
from typing import Annotated, List, Literal, Optional, Union
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.schemas.note import NoteRead


class BootstrapResponse(BaseModel):
    generation: UUID = Field(description="External synchronization history identifier.")
    snapshot_sequence: int = Field(
        ge=0,
        description="Authoritative sequence for the returned note snapshot.",
    )
    notes: List[NoteRead] = Field(description="All active notes owned by the authenticated user.")


class NoteChangeRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    sequence: int = Field(ge=1, description="Authoritative per-user event order.")
    note_id: UUID
    note_version: int = Field(ge=1, description="Version produced by this mutation.")
    change_type: Literal["created", "updated", "deleted"] = Field(
        description="Metadata-only mutation type; deleted represents a tombstone."
    )
    changed_at: datetime = Field(description="Informational UTC mutation timestamp.")

    @field_validator("changed_at", mode="before")
    @classmethod
    def normalize_timestamp_to_utc(cls, value: datetime) -> datetime:
        if value.tzinfo is None:
            return value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc)


class PullResponse(BaseModel):
    changes: List[NoteChangeRead]
    next_sequence: int = Field(
        ge=0,
        description="Exclusive cursor to use for the next page or pull round.",
    )
    snapshot_sequence: int = Field(
        ge=0,
        description="Inclusive upper bound for this stable pull round.",
    )
    has_more: bool


class PushOperationBase(BaseModel):
    model_config = ConfigDict(extra="forbid")

    operation_id: UUID = Field(description="Client-generated idempotency key for this operation.")
    note_id: UUID = Field(description="Client-generated or existing note identifier.")


class PushCreateOperation(PushOperationBase):
    type: Literal["create"]
    title: str = Field(min_length=1, max_length=200)
    content: str = Field(default="", max_length=100_000)

    @field_validator("title")
    @classmethod
    def strip_and_validate_title(cls, value: str) -> str:
        title = value.strip()
        if not title:
            raise ValueError("title must not be blank")
        return title


class PushUpdateOperation(PushOperationBase):
    type: Literal["update"]
    base_version: int = Field(ge=1)
    title: Optional[str] = Field(default=None, max_length=200)
    content: Optional[str] = Field(default=None, max_length=100_000)

    @field_validator("title")
    @classmethod
    def validate_title(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            raise ValueError("title cannot be null")
        title = value.strip()
        if not title:
            raise ValueError("title must not be blank")
        return title

    @field_validator("content")
    @classmethod
    def validate_content(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            raise ValueError("content cannot be null")
        return value

    @model_validator(mode="after")
    def require_change(self) -> "PushUpdateOperation":
        if self.title is None and self.content is None:
            raise ValueError("at least one of title or content must be supplied")
        return self


class PushDeleteOperation(PushOperationBase):
    type: Literal["delete"]
    base_version: int = Field(ge=1)


PushOperation = Annotated[
    Union[PushCreateOperation, PushUpdateOperation, PushDeleteOperation],
    Field(discriminator="type"),
]


class PushRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    operations: List[PushOperation] = Field(
        min_length=1,
        max_length=50,
        description="Operations processed in submission order with one transaction each.",
    )

    @model_validator(mode="after")
    def reject_duplicate_operation_ids(self) -> "PushRequest":
        operation_ids = [operation.operation_id for operation in self.operations]
        if len(operation_ids) != len(set(operation_ids)):
            raise ValueError("operation_id values must be unique within a batch")
        return self


class PushOperationResult(BaseModel):
    model_config = ConfigDict(extra="forbid")

    operation_id: UUID
    outcome: Literal["applied", "conflict", "not_found"]
    note_version: Optional[int] = Field(
        default=None,
        ge=1,
        description="Resulting version, or the observed version for a conflict.",
    )
    sync_sequence: Optional[int] = Field(
        default=None,
        ge=1,
        description="Sequence allocated only when the mutation was applied.",
    )
    replayed: bool = Field(description="True when returning a durable prior result.")


class PushResponse(BaseModel):
    results: List[PushOperationResult]


class RecoveryReceipts(BaseModel):
    receipts: List[PushOperationResult] = Field(
        description="Only exact, surviving receipts. Missing entries remain uncertain."
    )
