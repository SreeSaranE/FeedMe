"""Decoupled RSS fetching, parsing, deduplication, extraction, and runner package.

Imports only app.core and app.db so it can run inside the FastAPI web service
on Render Free Tier or as a standalone worker process on paid hosting.
"""
