import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.internal import router as internal_router
from app.api.v1.articles import router as articles_router
from app.api.v1.feeds import router as feeds_router
from app.api.v1.me import router as me_router
from app.api.v1.states import router as states_router
from app.api.v1.sync import router as sync_router
from app.api.v1.topics import router as topics_router
from app.core.config import get_settings
from app.core.errors import AppError, register_exception_handlers
from app.core.logging import configure_logging
from app.db.session import engine, get_db
from app.pipeline.coordinator import coordinator

logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    settings = get_settings()
    configure_logging(settings.log_level)
    logger.info("Starting %s in %s mode", settings.app_name, settings.environment)
    if settings.is_production and any("localhost" in o for o in settings.cors_origins_list):
        logger.warning(
            "FRONTEND_ORIGINS contains localhost in production: %s",
            settings.cors_origins_list,
        )
    try:
        yield
    finally:
        await coordinator.shutdown()
        await engine.dispose()
        logger.info("Shutdown complete for %s", settings.app_name)


def create_app() -> FastAPI:
    settings = get_settings()

    app = FastAPI(
        title=settings.app_name,
        version="0.1.0",
        lifespan=lifespan,
        docs_url=None if settings.is_production else "/docs",
        redoc_url=None if settings.is_production else "/redoc",
        openapi_url=None if settings.is_production else "/openapi.json",
    )

    register_exception_handlers(app)

    app.add_middleware(GZipMiddleware, minimum_size=1024)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins_list,
        allow_credentials=False,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type", "Idempotency-Key"],
    )

    @app.get("/health", tags=["Health"])
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/health/ready", tags=["Health"])
    async def health_ready(db: AsyncSession = Depends(get_db)) -> dict[str, str]:
        try:
            await db.execute(text("SELECT 1"))
        except Exception as exc:
            logger.warning("Readiness check failed: %s", exc)
            raise AppError(
                status_code=503,
                code="SERVICE_UNAVAILABLE",
                message="Database is unavailable.",
            ) from exc
        return {"status": "ready", "database": "ok"}

    app.include_router(me_router)
    app.include_router(topics_router)
    app.include_router(feeds_router)
    app.include_router(articles_router)
    app.include_router(states_router)
    app.include_router(sync_router)
    app.include_router(internal_router)

    return app


app = create_app()
