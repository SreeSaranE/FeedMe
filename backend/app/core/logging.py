import logging
import re
import sys

_SECRET_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"\bam_[A-Za-z0-9_-]{8,}"), "am_[REDACTED]"),
    (re.compile(r"\bsk-[A-Za-z0-9_-]{16,}"), "sk-[REDACTED]"),
    (re.compile(r"\bsb_secret_[A-Za-z0-9_-]{12,}"), "sb_secret_[REDACTED]"),
    (
        re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"),
        "[JWT_REDACTED]",
    ),
    (re.compile(r"(?i)(Bearer\s+)[A-Za-z0-9._-]+"), r"\1[REDACTED]"),
    (re.compile(r"(?i)(x-cron-secret['\":\s=]+)[A-Za-z0-9._-]+"), r"\1[REDACTED]"),
    (re.compile(r"(?i)(apikey['\":\s=]+)[A-Za-z0-9._-]+"), r"\1[REDACTED]"),
    (
        re.compile(r"(?i)((?:postgres(?:ql)?(?:\+\w+)?|redis|mysql)://[^:\s/]+:)([^@\s]+)(@)"),
        r"\1[REDACTED]\3",
    ),
]


def redact_secrets(text: str) -> str:
    """Scrub known API key, JWT, and authorization token patterns from log text."""
    for pattern, replacement in _SECRET_PATTERNS:
        text = pattern.sub(replacement, text)
    return text


class SecretRedactionFilter(logging.Filter):
    """Logging filter that redacts secrets from log records."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str):
            record.msg = redact_secrets(record.msg)
        if record.args:
            if isinstance(record.args, dict):
                record.args = {
                    k: redact_secrets(v) if isinstance(v, str) else v
                    for k, v in record.args.items()
                }
            elif isinstance(record.args, tuple):
                record.args = tuple(
                    redact_secrets(arg) if isinstance(arg, str) else arg
                    for arg in record.args
                )
        return True


class RedactingFormatter(logging.Formatter):
    """Formatter that scrubs secrets from both log messages and exception tracebacks."""

    def format(self, record: logging.LogRecord) -> str:
        return redact_secrets(super().format(record))


def configure_logging(level: str = "INFO") -> None:
    """Configure structured stdout logging with secret redaction."""
    root_logger = logging.getLogger()
    root_logger.setLevel(getattr(logging, level.upper(), logging.INFO))

    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(
        RedactingFormatter(
            fmt="%(asctime)s | %(levelname)-8s | %(name)s | %(message)s",
            datefmt="%Y-%m-%dT%H:%M:%S%z",
        )
    )
    handler.addFilter(SecretRedactionFilter())

    root_logger.handlers.clear()
    root_logger.addHandler(handler)

    # Silence verbose third-party HTTP client logs
    for noisy_logger in ("httpx", "httpx2", "httpcore", "openai._base_client"):
        logging.getLogger(noisy_logger).setLevel(logging.WARNING)
