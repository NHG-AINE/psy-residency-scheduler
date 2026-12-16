import hmac
import os
import secrets
from time import time

from argon2 import PasswordHasher
from argon2.exceptions import VerificationError, VerifyMismatchError
from fastapi import APIRouter, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, SecretStr

router = APIRouter(prefix="/api/auth")
LIFETIME = 8 * 60 * 60
PUBLIC = {"/api/health", "/api/auth/login", "/api/auth/session", "/api/auth/logout"}


def cookie_settings():
    secure = os.getenv("AUTH_LOCAL_HTTP") != "1"
    return dict(key="__Host-psy-session" if secure else "psy-session", secure=secure,
                httponly=True, samesite="strict", path="/")


def signature(payload):
    # Changing either the signing secret or the password invalidates existing sessions.
    secret = os.getenv("AUTH_SESSION_SECRET", "")
    password_hash = os.getenv("AUTH_PASSWORD_HASH", "")
    if len(secret) < 32 or not password_hash.startswith("$argon2id$"):
        raise ValueError("Authentication is not configured")
    return hmac.digest(secret.encode(), f"{password_hash}:{payload}".encode(), "sha256").hex()


def session_expiry(request):
    token = request.cookies.get(cookie_settings()["key"], "")
    try:
        payload, mac = token.rsplit(".", 1)
        if not hmac.compare_digest(mac, signature(payload)):
            return 0
        expires = int(payload.split(".", 1)[0])
        return expires if expires > time() else 0
    except (ValueError, TypeError):
        return 0


async def protect(request: Request, call_next):
    # Require a preflight for cross-origin writes, including multipart uploads.
    request.state.expiry = session_expiry(request)
    if request.scope["path"] not in PUBLIC and not request.state.expiry:
        response = JSONResponse({"detail": "Authentication required"}, status_code=401)
    elif request.method not in ("GET", "HEAD") and request.headers.get("X-Scheduler") != "1":
        response = JSONResponse({"detail": "Invalid request"}, status_code=403)
    else:
        response = await call_next(request)
    response.headers["Cache-Control"] = "no-store"
    return response


class Login(BaseModel):
    password: SecretStr


@router.post("/login")
def login(credentials: Login, response: Response):
    password = credentials.password.get_secret_value()
    try:
        secret_hash = os.getenv("AUTH_PASSWORD_HASH", "")
        if not password or len(password) > 1024:
            raise VerifyMismatchError
        PasswordHasher().verify(secret_hash, password)
        expires = int(time()) + LIFETIME
        payload = f"{expires}.{secrets.token_hex(16)}"
        token = f"{payload}.{signature(payload)}"
    except VerifyMismatchError:
        return JSONResponse({"detail": "Incorrect password"}, status_code=401)
    except (ValueError, VerificationError):
        return JSONResponse({"detail": "Authentication unavailable"}, status_code=503)
    response.set_cookie(value=token, max_age=LIFETIME, **cookie_settings())
    return {"expires_in": LIFETIME}


@router.get("/session")
def session(request: Request):
    return {"expires_in": max(0, request.state.expiry - time())}


@router.post("/logout", status_code=204)
def logout(response: Response):
    response.delete_cookie(**cookie_settings())
