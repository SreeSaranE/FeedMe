import base64
import json
from datetime import datetime
from uuid import UUID

from app.core.errors import AppError


def encode_cursor(ts: datetime, item_id: str) -> str:
    """Encode a keyset pagination `(timestamp, uuid)` cursor into URL-safe base64."""
    raw = json.dumps({"ts": ts.isoformat(), "id": item_id}).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii")


def decode_cursor(cursor: str) -> tuple[datetime, str]:
    """Decode and validate a keyset pagination cursor."""
    try:
        raw = base64.urlsafe_b64decode(cursor.encode("ascii")).decode("utf-8")
        data = json.loads(raw)
        ts = datetime.fromisoformat(data["ts"])
        item_id = str(UUID(str(data["id"])))
        return ts, item_id
    except Exception as exc:
        raise AppError(
            status_code=400,
            code="INVALID_CURSOR",
            message="Pagination cursor is malformed.",
        ) from exc


def escape_ilike(query: str) -> str:
    """Escape SQL LIKE/ILIKE wildcard characters using backslash."""
    return query.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
