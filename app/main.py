from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from app.api.router import api_router
from app.core.config import get_settings


def create_app() -> FastAPI:
    settings = get_settings()
    application = FastAPI(
        title=settings.app_name,
        version="0.1.0",
        summary="Secure, multi-user notes API",
        description=(
            "Phase 1 of RelayNote. Data is protected in transit by the deployment's TLS "
            "configuration, but note content is not end-to-end encrypted."
        ),
        docs_url="/docs",
        redoc_url="/redoc",
        openapi_url="/openapi.json",
    )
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
                "loc": error["loc"],
                "msg": error["msg"],
            }
            for error in exc.errors()
        ]
        return JSONResponse(
            status_code=422,
            content={"detail": errors},
        )

    @application.get("/health", tags=["health"])
    def health() -> dict:
        return {"status": "ok"}

    return application


app = create_app()
