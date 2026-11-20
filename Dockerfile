FROM python:3.12-slim AS base

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app

RUN groupadd --system relaynote \
    && useradd --system --gid relaynote --home-dir /app relaynote \
    && chown relaynote:relaynote /app

COPY --chown=relaynote:relaynote pyproject.toml README.md alembic.ini ./
COPY --chown=relaynote:relaynote app ./app
COPY --chown=relaynote:relaynote alembic ./alembic

RUN pip install --no-cache-dir .

FROM base AS test

COPY --chown=relaynote:relaynote tests ./tests
RUN pip install --no-cache-dir ".[dev]"
USER relaynote
CMD ["pytest"]

FROM base AS runtime

USER relaynote
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]

