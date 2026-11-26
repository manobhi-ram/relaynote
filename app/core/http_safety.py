from fastapi import HTTPException
from fastapi.responses import JSONResponse
from starlette.datastructures import Headers, MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

AUTH_BODY_LIMIT = 16 * 1024
API_BODY_LIMIT = 2 * 1024 * 1024
# Preserve 50 maximum-size note bodies even when astral characters are
# encoded as pairs of JSON Unicode escapes (12 bytes per character).
PUSH_BODY_LIMIT = 64 * 1024 * 1024


class HttpSafetyMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers["Cache-Control"] = "no-store"
                headers["X-Content-Type-Options"] = "nosniff"
                headers["Referrer-Policy"] = "no-referrer"
                headers["X-Frame-Options"] = "DENY"
            await send(message)

        path = scope["path"].rstrip("/")
        if path.startswith("/api/v1/auth/"):
            limit = AUTH_BODY_LIMIT
        elif path == "/api/v1/sync/push":
            limit = PUSH_BODY_LIMIT
        else:
            limit = API_BODY_LIMIT

        detail = {
            "code": "request_body_too_large",
            "message": "Request body exceeds the size limit.",
            "max_bytes": limit,
        }
        length = Headers(scope=scope).get("content-length")
        if length is not None:
            try:
                advertised_bytes = int(length)
            except ValueError:
                advertised_bytes = -1
            if advertised_bytes < 0:
                response = JSONResponse({"detail": "Invalid Content-Length"}, status_code=400)
                await response(scope, receive, send_with_headers)
                return
            if advertised_bytes > limit:
                response = JSONResponse({"detail": detail}, status_code=413)
                await response(scope, receive, send_with_headers)
                return

        received_bytes = 0

        async def receive_limited() -> Message:
            nonlocal received_bytes
            message = await receive()
            if message["type"] == "http.request":
                received_bytes += len(message.get("body", b""))
                if received_bytes > limit:
                    raise HTTPException(status_code=413, detail=detail)
            return message

        await self.app(scope, receive_limited, send_with_headers)
