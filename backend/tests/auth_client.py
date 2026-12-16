import os
import secrets
from unittest.mock import patch

from argon2 import PasswordHasher
from fastapi.testclient import TestClient
from main import app


def configured_client(test):
    password = secrets.token_urlsafe()
    settings = patch.dict(os.environ, AUTH_SESSION_SECRET=secrets.token_hex(32),
                          AUTH_PASSWORD_HASH=PasswordHasher(memory_cost=1024).hash(password),
                          AUTH_LOCAL_HTTP="0")
    settings.start()
    test.addCleanup(settings.stop)
    return TestClient(app, base_url="https://testserver", headers={"X-Scheduler": "1"}), password


def authenticated_client(test):
    client, password = configured_client(test)
    response = client.post("/api/auth/login", json={"password": password})
    test.assertEqual(response.status_code, 200)
    return client
