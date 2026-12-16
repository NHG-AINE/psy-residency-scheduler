import gzip
import json
import unittest

from tests.auth_client import authenticated_client
from tests.test_history_review import workbook


class WorkbookTransportTests(unittest.TestCase):
    def test_large_compressed_review_matches_plain_review(self):
        client = authenticated_client(self)
        book = workbook()
        book["notes"] = "x" * 4_500_000
        payload = {"workbook": book, "store": {"version": 1, "decisions": []}}
        expected = client.post("/api/history-review", json=payload, headers={"Accept-Encoding": "identity"})
        self.assertEqual(expected.status_code, 200)
        body = json.dumps(payload).encode()
        self.assertGreater(len(body), 4_500_000)
        result = client.post("/api/history-review", content=gzip.compress(body), headers={
            "Content-Type": "application/json", "Content-Encoding": "gzip", "Accept-Encoding": "gzip",
        })
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.headers.get("content-encoding"), "gzip")
        self.assertEqual(result.json(), expected.json())

    def test_corrupt_and_oversized_gzip_are_rejected_before_validation(self):
        client = authenticated_client(self)
        headers = {"Content-Type": "application/json", "Content-Encoding": "gzip"}
        for body, status in [(gzip.compress(b"{}")[:-1], 400), (gzip.compress(b"x" * (32 * 1024 * 1024 + 1)), 413)]:
            with self.subTest(status=status):
                result = client.post("/api/history-review", content=body, headers=headers)
                self.assertEqual(result.status_code, status)
                self.assertIsInstance(result.json()["detail"], str)
