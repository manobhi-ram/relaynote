"""Add durable push-operation idempotency and a retained-history cursor floor.

Revision ID: 20261120_0003
Revises: 20261120_0002
Create Date: 2026-11-20
"""

from typing import Sequence, Union

import sqlalchemy as sa

from alembic import op

revision: str = "20261120_0003"
down_revision: Union[str, None] = "20261120_0002"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    with op.batch_alter_table("users") as batch_op:
        batch_op.add_column(
            sa.Column(
                "minimum_valid_cursor",
                sa.BigInteger(),
                server_default=sa.text("0"),
                nullable=False,
            )
        )
        batch_op.create_check_constraint(
            op.f("ck_users_minimum_valid_cursor_nonnegative"),
            "minimum_valid_cursor >= 0",
        )
        batch_op.create_check_constraint(
            op.f("ck_users_minimum_valid_cursor_not_future"),
            "minimum_valid_cursor <= sync_sequence",
        )

    op.create_table(
        "sync_operations",
        sa.Column("owner_id", sa.Uuid(), nullable=False),
        sa.Column("operation_id", sa.Uuid(), nullable=False),
        sa.Column("request_fingerprint", sa.String(length=64), nullable=False),
        sa.Column("operation_type", sa.String(length=16), nullable=False),
        sa.Column("note_id", sa.Uuid(), nullable=False),
        sa.Column("outcome", sa.String(length=16), nullable=False),
        sa.Column("note_version", sa.Integer(), nullable=True),
        sa.Column("sync_sequence", sa.BigInteger(), nullable=True),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("CURRENT_TIMESTAMP"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "note_version IS NULL OR note_version >= 1",
            name=op.f("ck_sync_operations_note_version_positive"),
        ),
        sa.CheckConstraint(
            "operation_type IN ('create', 'update', 'delete')",
            name=op.f("ck_sync_operations_operation_type_valid"),
        ),
        sa.CheckConstraint(
            "outcome = 'applied' AND note_version IS NOT NULL AND sync_sequence IS NOT NULL OR "
            "outcome = 'conflict' AND note_version IS NOT NULL AND sync_sequence IS NULL OR "
            "outcome = 'not_found' AND note_version IS NULL AND sync_sequence IS NULL",
            name=op.f("ck_sync_operations_outcome_fields_valid"),
        ),
        sa.CheckConstraint(
            "outcome IN ('applied', 'conflict', 'not_found')",
            name=op.f("ck_sync_operations_outcome_valid"),
        ),
        sa.CheckConstraint(
            "sync_sequence IS NULL OR sync_sequence >= 1",
            name=op.f("ck_sync_operations_sync_sequence_positive"),
        ),
        sa.ForeignKeyConstraint(
            ["owner_id"],
            ["users.id"],
            name=op.f("fk_sync_operations_owner_id_users"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint(
            "owner_id",
            "operation_id",
            name=op.f("pk_sync_operations"),
        ),
    )


def downgrade() -> None:
    op.drop_table("sync_operations")

    with op.batch_alter_table("users") as batch_op:
        batch_op.drop_constraint(
            op.f("ck_users_minimum_valid_cursor_not_future"),
            type_="check",
        )
        batch_op.drop_constraint(
            op.f("ck_users_minimum_valid_cursor_nonnegative"),
            type_="check",
        )
        batch_op.drop_column("minimum_valid_cursor")
