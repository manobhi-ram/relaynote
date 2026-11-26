from fastapi import APIRouter

from app.api.routers import auth, notes, sync

api_router = APIRouter(prefix="/api/v1")
api_router.include_router(auth.router)
api_router.include_router(notes.router)
api_router.include_router(sync.router)
