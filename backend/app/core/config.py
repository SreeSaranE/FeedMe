from functools import lru_cache
from typing import Literal

from pydantic import field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Application configuration loaded from environment variables."""

    model_config = SettingsConfigDict(
        env_file=("../.env", ".env"),
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
    )

    app_name: str = "FeedMe API"
    environment: Literal["development", "staging", "production"] = "development"
    log_level: str = "INFO"

    # Database (PostgreSQL / Supabase Supavisor)
    database_url: str = "postgresql+asyncpg://feedme:feedme@localhost:5432/feedme"
    database_ssl: bool = False
    database_ssl_ca_cert: str | None = None
    database_pooler: bool = False
    database_pool_size: int = 5
    database_max_overflow: int = 5

    # Supabase Auth & Admin API
    supabase_url: str = "http://localhost:54321"
    supabase_service_role_key: str = "dev-insecure-supabase-service-role-key"

    # Centralized AI API Gateway (Backend-only)
    ai_base_url: str = "https://api-manager-backend-y7n5.onrender.com/v1"
    ai_model: str = "fast-model"
    ai_api_key: str = "dev-insecure-ai-api-key"

    # Internal Cron Trigger Secret
    cron_secret: str = "dev-insecure-cron-secret"

    # CORS Allowlist (comma-separated)
    frontend_origins: str = "http://localhost:8081,http://localhost:3000"

    # Pipeline Guardrails
    max_daily_ai_summaries: int = 500
    max_feeds_per_run: int = 10
    max_summaries_per_run: int = 15

    @field_validator("database_url", mode="before")
    @classmethod
    def normalize_database_url(cls, value: str) -> str:
        """Ensure PostgreSQL URLs use the asyncpg driver."""
        if not isinstance(value, str):
            return value
        if value.startswith("postgres://"):
            return value.replace("postgres://", "postgresql+asyncpg://", 1)
        if value.startswith("postgresql://") and "+asyncpg" not in value:
            return value.replace("postgresql://", "postgresql+asyncpg://", 1)
        return value

    @field_validator("supabase_url", "ai_base_url", mode="before")
    @classmethod
    def strip_trailing_slash(cls, value: str) -> str:
        if isinstance(value, str):
            return value.rstrip("/")
        return value

    @model_validator(mode="after")
    def validate_production_secrets(self) -> "Settings":
        """Fail fast on startup if production uses insecure placeholder secrets."""
        if self.environment == "production":
            for field_name in (
                "supabase_service_role_key",
                "ai_api_key",
                "cron_secret",
            ):
                val = getattr(self, field_name)
                if not val or val.startswith("dev-insecure-"):
                    raise ValueError(
                        f"Production environment requires a non-default '{field_name.upper()}'"
                    )
            if not self.supabase_url.startswith("https://"):
                raise ValueError(
                    "Production environment requires an HTTPS 'SUPABASE_URL'"
                )
            if "*" in self.cors_origins_list:
                raise ValueError(
                    "Production environment must not allow wildcard '*' in 'FRONTEND_ORIGINS'"
                )
        return self

    @property
    def cors_origins_list(self) -> list[str]:
        return [
            origin.strip()
            for origin in self.frontend_origins.split(",")
            if origin.strip()
        ]

    @property
    def is_production(self) -> bool:
        return self.environment == "production"


@lru_cache
def get_settings() -> Settings:
    return Settings()
