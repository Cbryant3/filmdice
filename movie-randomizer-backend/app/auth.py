"""
Makes sure only a signed-in user can read or change their own data.

Signed-in users have IDs like "google:1234..." (set by the frontend's Auth.js
config). For those IDs, every request must carry a short-lived token that the
frontend's server signs with API_TOKEN_SECRET after checking the session:

    Authorization: Bearer <HS256 JWT, sub = the user ID, aud = "filmdice-api">

Anonymous visitors use a random ID kept in their browser. Those IDs can't be
guessed, so they need no token and work exactly as before.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import time

from fastapi import HTTPException, Request

from app.config import settings

log = logging.getLogger("filmdice")

SIGNED_IN_PREFIX = "google:"
AUDIENCE = "filmdice-api"
CLOCK_SKEW_SECONDS = 60


def _b64decode(part: str) -> bytes:
    return base64.urlsafe_b64decode(part + "=" * (-len(part) % 4))


def verify_token(token: str, secret: str, now: float | None = None) -> str | None:
    """Return the token's user ID if it is a valid, unexpired HS256 token for this API."""
    try:
        header_b64, payload_b64, sig_b64 = token.split(".")
        header = json.loads(_b64decode(header_b64))
        if header.get("alg") != "HS256":
            return None
        expected = hmac.new(
            secret.encode(), f"{header_b64}.{payload_b64}".encode(), hashlib.sha256
        ).digest()
        if not hmac.compare_digest(expected, _b64decode(sig_b64)):
            return None
        claims = json.loads(_b64decode(payload_b64))
    except (ValueError, TypeError):
        return None

    now = time.time() if now is None else now
    exp = claims.get("exp")
    if not isinstance(exp, (int, float)) or exp + CLOCK_SKEW_SECONDS < now:
        return None
    aud = claims.get("aud")
    if aud != AUDIENCE and not (isinstance(aud, list) and AUDIENCE in aud):
        return None
    sub = claims.get("sub")
    return sub if isinstance(sub, str) and sub else None


def require_owner(user_id: str, request: Request) -> None:
    """Reject the request unless the caller is allowed to act as user_id."""
    if not user_id.startswith(SIGNED_IN_PREFIX):
        return  # anonymous browser ID

    secret = settings.api_token_secret
    if not secret:
        log.error("API_TOKEN_SECRET is not set; refusing signed-in requests")
        raise HTTPException(status_code=503, detail="Sign-in checks are not configured.")

    header = request.headers.get("authorization", "")
    scheme, _, token = header.partition(" ")
    if scheme.lower() != "bearer" or not token:
        raise HTTPException(status_code=401, detail="Sign-in required for this account.")

    if verify_token(token.strip(), secret) != user_id:
        raise HTTPException(status_code=403, detail="Not allowed to access this account.")
