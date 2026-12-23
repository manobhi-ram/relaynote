import logging
from contextlib import asynccontextmanager, contextmanager

from fastapi import FastAPI, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from sqlalchemy.exc import SQLAlchemyError

from app.api.dependencies import DatabaseSession
from app.api.router import api_router
from app.core.config import get_settings
from app.core.http_safety import HttpSafetyMiddleware
from app.core.sync_history import HistoryUnavailable, require_active_history
from app.db.session import get_db

logger = logging.getLogger(__name__)


def create_app() -> FastAPI:
    settings = get_settings()
    docs_enabled = settings.api_docs_enabled
    if docs_enabled is None:
        docs_enabled = settings.environment != "production"

    @asynccontextmanager
    async def lifespan(application: FastAPI):
        session_provider = application.dependency_overrides.get(get_db, get_db)
        with contextmanager(session_provider)() as db:
            require_active_history(db, application.state.sync_history_file)
        yield

    application = FastAPI(
        title=settings.app_name,
        version="0.6.0",
        summary="Secure, multi-user notes API",
        description=(
            "RelayNote note CRUD with Phase 2 change tracking, consistent pull, and idempotent "
            "version-aware batched push. Data is protected in transit by the deployment's TLS "
            "configuration, but note content is not end-to-end encrypted."
        ),
        docs_url="/docs" if docs_enabled else None,
        redoc_url="/redoc" if docs_enabled else None,
        openapi_url="/openapi.json" if docs_enabled else None,
        lifespan=lifespan,
    )
    application.state.sync_history_file = settings.sync_history_file
    application.add_middleware(HttpSafetyMiddleware)
    application.include_router(api_router)

    @application.exception_handler(RequestValidationError)
    async def sanitized_validation_error(
        request: Request,
        exc: RequestValidationError,
    ) -> JSONResponse:
        del request
        errors = [
            {
                "type": error["type"],
                # Extra field names and library messages can contain attacker input.
                "loc": (
                    (*error["loc"][:-1], "<extra>")
                    if error["type"] == "extra_forbidden"
                    else error["loc"]
                ),
                "msg": "Invalid request value",
            }
            for error in exc.errors()[:50]
        ]
        return JSONResponse(
            status_code=422,
            content={"detail": errors},
        )

    @application.exception_handler(SQLAlchemyError)
    async def database_error(_request: Request, exc: SQLAlchemyError) -> JSONResponse:
        # Driver exceptions can include bound values and PostgreSQL row details.
        logger.error("Database request failed (%s)", type(exc).__name__)
        return JSONResponse({"detail": "Database request failed"}, status_code=500)

    @application.exception_handler(HistoryUnavailable)
    async def history_unavailable(_request: Request, _exc: HistoryUnavailable) -> JSONResponse:
        logger.warning("sync_history_unavailable")
        return JSONResponse({"detail": {"code": "sync_history_unavailable"}}, status_code=503)

    @application.get("/health", tags=["health"])
    def health() -> dict:
        return {"status": "ok"}

    @application.get(
        "/ready", tags=["health"], responses={503: {"description": "Database unavailable"}}
    )
    def ready(db: DatabaseSession, response: Response) -> dict:
        try:
            require_active_history(db, application.state.sync_history_file)
        except HistoryUnavailable:
            response.status_code = 503
            return {"status": "unavailable"}
        return {"status": "ready"}

    return application


app = create_app()
