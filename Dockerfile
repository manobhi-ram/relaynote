FROM python:3.12.16-slim@sha256:191083cdf6c7bda8c76158983163ead5d5cf7b77cf3033e805bb0f5296f51b4b AS base

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app

RUN groupadd --system relaynote \
    && useradd --system --gid relaynote --home-dir /app relaynote \
    && chown relaynote:relaynote /app

# Apply Debian security updates newer than the pinned base digest.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        libzstd1=1.5.7+dfsg-1+deb13u1 \
        libssl3t64=3.5.10-1~deb13u1 \
        openssl=3.5.10-1~deb13u1 \
        openssl-provider-legacy=3.5.10-1~deb13u1 \
    && rm -rf /var/lib/apt/lists/*

COPY requirements/runtime.txt ./requirements/runtime.txt
RUN pip install --no-cache-dir -r requirements/runtime.txt && pip check

COPY --chown=relaynote:relaynote pyproject.toml alembic.ini ./
COPY --chown=relaynote:relaynote app ./app
COPY --chown=relaynote:relaynote alembic ./alembic

FROM base AS test

COPY requirements/test.txt requirements/benchmark.txt ./requirements/
RUN pip install --no-cache-dir -r requirements/test.txt && pip check
COPY --chown=relaynote:relaynote tests ./tests
COPY --chown=relaynote:relaynote benchmarks ./benchmarks
USER relaynote
CMD ["pytest"]

FROM base AS benchmark

COPY requirements/benchmark.txt ./requirements/benchmark.txt
RUN pip install --no-cache-dir -r requirements/benchmark.txt && pip check
COPY --chown=relaynote:relaynote benchmarks ./benchmarks
COPY --chown=relaynote:relaynote tests/__init__.py ./tests/__init__.py
COPY --chown=relaynote:relaynote tests/support ./tests/support
USER relaynote
ENTRYPOINT ["python", "-m", "benchmarks"]
CMD ["run"]

FROM base AS runtime

# The API does not mount filesystems. Retain the Debian libraries used by
# other packages while removing the optional mount commands from the runtime.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        libc-bin=2.41-12+deb13u6 \
        libc6=2.41-12+deb13u6 \
        login.defs=1:4.17.5-0+deb13u1 \
        passwd=1:4.17.5-0+deb13u1 \
    && apt-get purge -y mount \
    && rm -rf /var/lib/apt/lists/* \
    && python -m pip uninstall --yes pip

USER relaynote
EXPOSE 8000
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log"]

