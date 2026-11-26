"""Add per-user change tracking and note tombstones.

Revision ID: 20261120_0002
Revises: 20261120_0001
Create Date: 2026-11-20
"""

from typing import Sequence, Union

import sqlalchemy as sa

from alembic import op

revision: str = "20261120_0002"
down_revision: Union[str, None] = "20261120_0001"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    with op.batch_alter_table("users") as batch_op:
        batch_op.add_column(
            sa.Column(
                "sync_sequence",
                sa.BigInteger(),
                server_default=sa.text("0"),
                nullable=False,
            )
        )
        batch_op.create_check_constraint(
            op.f("ck_users_sync_sequence_nonnegative"),
            "sync_sequence >= 0",
        )

    op.drop_index("ix_notes_owner_updated", table_name="notes")
    with op.batch_alter_table("notes") as batch_op:
        batch_op.add_column(sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True))
        batch_op.create_unique_constraint(
            op.f("uq_notes_id_owner_id"),
            ["id", "owner_id"],
        )
    op.create_index(
        "ix_notes_owner_active_updated",
        "notes",
        ["owner_id", "deleted_at", "updated_at", "id"],
    )

    op.create_table(
        "note_changes",
        sa.Column("owner_id", sa.Uuid(), nullable=False),
        sa.Column("sequence", sa.BigInteger(), nullable=False),
        sa.Column("note_id", sa.Uuid(), nullable=False),
        sa.Column("note_version", sa.Integer(), nullable=False),
        sa.Column("change_type", sa.String(length=16), nullable=False),
        sa.Column(
            "changed_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("CURRENT_TIMESTAMP"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "change_type IN ('created', 'updated', 'deleted')",
            name=op.f("ck_note_changes_change_type_valid"),
        ),
        sa.CheckConstraint(
            "note_version >= 1",
            name=op.f("ck_note_changes_note_version_positive"),
        ),
        sa.CheckConstraint(
            "sequence >= 1",
            name=op.f("ck_note_changes_sequence_positive"),
        ),
        sa.ForeignKeyConstraint(
            ["note_id", "owner_id"],
            ["notes.id", "notes.owner_id"],
            name=op.f("fk_note_changes_note_id_notes"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["owner_id"],
            ["users.id"],
            name=op.f("fk_note_changes_owner_id_users"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint(
            "owner_id",
            "sequence",
            name=op.f("pk_note_changes"),
        ),
    )
    op.create_index(
        "ix_note_changes_owner_note",
        "note_changes",
        ["owner_id", "note_id"],
    )


def downgrade() -> None:
    op.drop_index("ix_note_changes_owner_note", table_name="note_changes")
    op.drop_table("note_changes")

    op.drop_index("ix_notes_owner_active_updated", table_name="notes")
    with op.batch_alter_table("notes") as batch_op:
        batch_op.drop_constraint(op.f("uq_notes_id_owner_id"), type_="unique")
        batch_op.drop_column("deleted_at")
    op.create_index("ix_notes_owner_updated", "notes", ["owner_id", "updated_at"])

    with op.batch_alter_table("users") as batch_op:
        batch_op.drop_constraint(
            op.f("ck_users_sync_sequence_nonnegative"),
            type_="check",
        )
        batch_op.drop_column("sync_sequence")
