"""Add the database witness for the externally controlled sync history."""

import sqlalchemy as sa

from alembic import op

revision = "20261128_0004"
down_revision = "20261120_0003"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "sync_generation",
        sa.Column("id", sa.Integer(), nullable=False, autoincrement=False),
        sa.Column("generation", sa.Uuid(), nullable=False),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_sync_generation")),
        sa.CheckConstraint("id = 1", name=op.f("ck_sync_generation_single_witness")),
    )


def downgrade() -> None:
    op.drop_table("sync_generation")
