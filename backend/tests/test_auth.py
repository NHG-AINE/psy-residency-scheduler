import os
import unittest
from unittest.mock import patch

from tests.auth_client import configured_client


class AuthenticationTests(unittest.TestCase):
    def setUp(self):
        self.client, self.password = configured_client(self)

    def login(self):
        return self.client.post("/api/auth/login", json={"password": self.password})

    def test_auth_before_parsing_and_no_public_workspace_endpoints(self):
        self.assertEqual(self.client.get("/api/health").status_code, 200)
        for path in ("import", "draft", "draft/start", "draft/validate-change", "draft/id/finish",
                     "prepare-year", "history-review", "requirement-ledger", "export", "export/prepare-next-year"):
            with self.subTest(path=path):
                response = self.client.post("/api/" + path, content=b"not a workbook")
                self.assertEqual(response.status_code, 401)
                self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(self.client.get("/api/draft/id/status").status_code, 401)
        self.assertEqual(self.client.delete("/api/draft/id").status_code, 401)
        self.assertEqual(self.client.get("/docs").status_code, 401)

    def test_invalid_password_and_missing_configuration_never_set_a_cookie(self):
        for password in ("demo", "", self.password + "x"):
            response = self.client.post("/api/auth/login", json={"password": password})
            self.assertEqual(response.status_code, 401)
            self.assertNotIn("set-cookie", response.headers)
        for key in ("AUTH_PASSWORD_HASH", "AUTH_SESSION_SECRET"):
            with patch.dict(os.environ, {key: ""}):
                self.assertEqual(self.login().status_code, 503)
        self.assertEqual(self.client.get("/api/auth/session").json()["expires_in"], 0)

    def test_fixed_eight_hours_no_refresh_and_secure_cookie(self):
        with patch("auth.time", return_value=1000):
            response = self.login()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["expires_in"], 28800)
        self.assertEqual(response.headers["cache-control"], "no-store")
        cookie = response.headers["set-cookie"]
        for attribute in ("__Host-psy-session=", "Secure", "Path=/", "SameSite=strict", "HttpOnly", "Max-Age=28800"):
            self.assertIn(attribute, cookie)
        with patch("auth.time", return_value=29799):
            response = self.client.get("/api/auth/session")
            self.assertEqual(response.json()["expires_in"], 1)
            self.assertNotIn("set-cookie", response.headers)
            self.assertEqual(self.client.get("/openapi.json").status_code, 200)
        with patch("auth.time", return_value=29800):
            self.assertEqual(self.client.get("/api/auth/session").json()["expires_in"], 0)
            self.assertEqual(self.client.get("/openapi.json").status_code, 401)

    def test_tampering_and_secret_rotation_invalidate_cookie(self):
        self.login()
        with patch.dict(os.environ, {"AUTH_SESSION_SECRET": "x" * 32}):
            self.assertEqual(self.client.get("/docs").status_code, 401)
        name = "__Host-psy-session"
        token = self.client.cookies[name]
        self.client.cookies.clear()
        self.client.cookies.set(name, "9" + token)
        self.assertEqual(self.client.get("/docs").status_code, 401)

    def test_cross_origin_form_posts_denied_and_logout_clears_cookie(self):
        del self.client.headers["X-Scheduler"]
        self.assertEqual(self.login().status_code, 403)
        self.client.headers["X-Scheduler"] = "1"
        self.login()
        del self.client.headers["X-Scheduler"]
        self.assertEqual(self.client.post("/api/import").status_code, 403)
        self.assertEqual(self.client.post("/api/auth/logout").status_code, 403)
        self.assertGreater(self.client.get("/api/auth/session").json()["expires_in"], 0)
        self.client.headers["X-Scheduler"] = "1"
        self.assertEqual(self.client.post("/api/auth/logout").status_code, 204)
        self.assertEqual(self.client.get("/api/auth/session").json()["expires_in"], 0)
        self.assertEqual(self.client.post("/api/draft/start").status_code, 401)
