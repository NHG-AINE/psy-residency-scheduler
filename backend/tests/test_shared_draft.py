import json
import os
import unittest
from threading import Event, Thread
from time import monotonic, sleep
from unittest.mock import patch

import fakeredis
import httpx

import main
from tests.auth_client import authenticated_client
from tests.schedule_fixtures import r1_book


class SharedDraftTests(unittest.TestCase):
    def setUp(self):
        self.fail_publish = False
        self.redis = fakeredis.FakeRedis(decode_responses=True)
        self.addCleanup(self.redis.close)
        self.enterContext(patch.dict(os.environ, VERCEL_ENV="production",
                                     UPSTASH_REDIS_REST_URL="", UPSTASH_REDIS_REST_TOKEN="",
                                     KV_REST_API_URL="https://redis.example", KV_REST_API_TOKEN="example"))
        self.enterContext(patch("draft_store.POLL_SECONDS", 0.01))
        self.enterContext(patch("main._draft_operations", {}))
        client = httpx.AsyncClient
        self.enterContext(patch("draft_store.httpx.AsyncClient",
                                lambda **kwargs: client(transport=httpx.MockTransport(self.upstash), **kwargs)))
        self.client = self.enterContext(authenticated_client(self))

    async def upstash(self, request):
        self.assertEqual(request.headers["Authorization"], "Bearer example")
        self.assertEqual(request.url.host, "redis.example")
        command = json.loads(request.content)
        if self.fail_publish and b"resident_requests" in request.content:
            self.fail_publish = False
            raise httpx.ConnectError("transient")
        result = self.redis.execute_command(*command)
        return httpx.Response(200, json={"result": result})

    def test_registration_expiry_and_cancellation_before_claim(self):
        token = self.client.post("/api/draft/start").json()["token"]
        key, = self.redis.keys()
        self.assertNotIn(token, key)
        self.assertTrue(0 < self.redis.ttl(key) <= 180)
        self.client.delete(f"/api/draft/{token}")
        response = self.client.post(f"/api/draft?token={token}", json={"workbook": r1_book()})
        self.assertEqual(response.status_code, 409)
        self.assertEqual(self.redis.dbsize(), 0)

    def test_cross_instance_progress_and_finish(self):
        self.check_controls(finish=True)

    def test_cross_instance_cancellation_rejects_late_result(self):
        self.check_controls(finish=False)

    def check_controls(self, finish):
        self.fail_publish = True

        def solve(workbook, *, max_seconds, search, cancel):
            search.has_requests = True
            search.priority = "resident_requests"
            search.ready.set()
            self.assertTrue((search.finish if finish else cancel).wait(5))
            return {"status": "feasible", "finished_early": search.observe_finish()}

        token = self.client.post("/api/draft/start").json()["token"]
        path = f"/api/draft/{token}"
        self.assertEqual(self.client.post(f"{path}/finish").status_code, 409)
        replies = []

        def generate():
            replies.append(self.client.post(f"/api/draft?token={token}", json={"workbook": r1_book()}))

        with patch("main.draft_schedule", solve):
            worker = Thread(target=generate)
            worker.start()
            deadline = monotonic() + 3
            while monotonic() < deadline:
                status = self.client.get(f"{path}/status").json()
                if status["ready"]:
                    break
                sleep(0.01)
            self.assertEqual(status, {"ready": True, "priority": "resident_requests", "has_requests": True})
            self.assertFalse(self.fail_publish)
            self.assertFalse(main._draft_operations)
            key, = self.redis.keys()
            self.assertTrue(600 < self.redis.ttl(key) <= 900)
            duplicate = self.client.post(f"/api/draft?token={token}", json={"workbook": r1_book()})
            self.assertEqual(duplicate.status_code, 409)
            if finish:
                self.assertEqual(self.client.post(f"{path}/finish").status_code, 204)
            else:
                self.assertEqual(self.client.delete(path).status_code, 200)
            worker.join(5)
        self.assertEqual(replies[0].status_code, 200 if finish else 409)
        if finish:
            self.assertTrue(replies[0].json()["finished_early"])
        self.assertEqual(self.redis.dbsize(), 0)

    def test_outage_does_not_start_uncontrollable_local_draft(self):
        with patch.object(self, "upstash", side_effect=httpx.ConnectError("private details")):
            response = self.client.post("/api/draft/start")
        self.assertEqual(response.status_code, 503)
        self.assertNotIn("private details", response.text)
        self.assertFalse(main._draft_operations)

    def test_vercel_requires_shared_storage(self):
        with patch.dict(os.environ, KV_REST_API_URL="", KV_REST_API_TOKEN=""):
            response = self.client.post("/api/draft/start")
        self.assertEqual(response.status_code, 503)
        self.assertFalse(main._draft_operations)

    def test_cancel_before_the_final_poll_still_discards_the_result(self):
        entered, release = Event(), Event()

        def solve(*args, **kwargs):
            entered.set()
            self.assertTrue(release.wait(3))
            return {"status": "optimal"}

        token = self.client.post("/api/draft/start").json()["token"]
        replies = []
        with patch("main.draft_schedule", solve), patch("draft_store.POLL_SECONDS", 60):
            worker = Thread(target=lambda: replies.append(self.client.post(
                f"/api/draft?token={token}", json={"workbook": r1_book()})))
            worker.start()
            self.assertTrue(entered.wait(3))
            self.client.delete(f"/api/draft/{token}")
            release.set()
            worker.join(3)
        self.assertEqual(replies[0].status_code, 409)
        self.assertEqual(self.redis.dbsize(), 0)
