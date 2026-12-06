import math
import time
from collections import deque

from fastapi import Request

from app.core.errors import AppError


class SlidingWindowRateLimiter:
    """In-memory sliding-window rate limiter with automatic stale-key eviction."""

    def __init__(
        self,
        *,
        max_requests: int,
        window_seconds: float,
        max_keys: int = 10_000,
    ) -> None:
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self.max_keys = max_keys
        self._buckets: dict[str, deque[float]] = {}

    def check(self, key: str, *, now: float | None = None) -> tuple[bool, int]:
        """Record a hit for `key`. Returns `(allowed, retry_after_seconds)`."""
        ts = time.monotonic() if now is None else now
        cutoff = ts - self.window_seconds

        if len(self._buckets) >= self.max_keys and key not in self._buckets:
            self._evict_stale(cutoff)
            while len(self._buckets) >= self.max_keys:
                self._buckets.pop(next(iter(self._buckets)), None)

        bucket = self._buckets.get(key)
        if bucket is None:
            bucket = deque()
            self._buckets[key] = bucket

        while bucket and bucket[0] <= cutoff:
            bucket.popleft()

        if len(bucket) >= self.max_requests:
            retry_after = max(1, math.ceil(self.window_seconds - (ts - bucket[0])))
            return False, retry_after

        bucket.append(ts)
        return True, 0

    def enforce(self, key: str, *, now: float | None = None) -> None:
        """Raise a 429 AppError if `key` has exceeded its rate limit."""
        allowed, retry_after = self.check(key, now=now)
        if not allowed:
            raise AppError(
                status_code=429,
                code="RATE_LIMITED",
                message="Too many requests. Please try again later.",
                details={"retry_after_seconds": retry_after},
                headers={"Retry-After": str(retry_after)},
            )

    def clear(self) -> None:
        self._buckets.clear()

    def _evict_stale(self, cutoff: float) -> None:
        stale_keys = [
            k for k, bucket in self._buckets.items() if not bucket or bucket[-1] <= cutoff
        ]
        for k in stale_keys:
            self._buckets.pop(k, None)


def get_client_ip(request: Request) -> str:
    """Extract client IP using trusted proxy headers without trusting client-spoofed hops."""
    for header in ("x-render-client-ip", "cf-connecting-ip"):
        val = (request.headers.get(header) or "").strip()
        if val:
            return val
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        # Use the rightmost hop appended by the reverse proxy rather than spoofable leftmost entries
        last = forwarded.split(",")[-1].strip()
        if last:
            return last
    if request.client and request.client.host:
        return request.client.host
    return "unknown"
