import base64
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
import json
import unittest
from urllib.request import urlopen, Request
from urllib.error import HTTPError
from app import make_server


class HookBenchTests(unittest.TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "events.sqlite"
        self.start()

    def start(self):
        self.server = make_server("127.0.0.1", 0, self.path, "demo-password")
        self.thread = Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.endpoint = f"http://localhost:{self.server.server_port}"

    def request(self, path, data=None, auth=True, ident=None):
        headers = {}
        if auth:
            headers["Authorization"] = "Basic " + base64.b64encode(b"hookbench:demo-password").decode()
        if data is not None:
            headers["Content-Type"] = "application/json"
        if ident is not None:
            headers["X-Event-Id"] = ident
        try:
            response = urlopen(Request(self.endpoint + path, data, headers), timeout=3)
        except HTTPError as exc:
            response = exc
        with response:
            return response.status, response.read()

    def test_inbox_frontend_and_api_require_authentication(self):
        for route in ("/", "/api/events", "/app.js", "/style.css"):
            self.assertEqual(self.request(route, auth=False)[0], 401)
        self.assertEqual(self.request("/api/events", b'{}', auth=False)[0], 401)
        code, body = self.request("/")
        self.assertEqual(code, 200)
        self.assertIn(b'Send a test event', body)

    def test_deduplication_and_restart(self):
        self.assertEqual(self.request("/api/events", b'{"first":true}', ident="demo-1")[0], 201)
        self.assertEqual(self.request("/api/events", b'{"changed":true}', ident="demo-1")[0], 200)
        self.server.shutdown()
        self.start()
        status, body = self.request("/api/events")
        records = json.loads(body)["events"]
        self.assertEqual(status, 200)
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["payload"], {"first": True})
        self.assertEqual(records[0]["attempts"], 2)

    def test_validation(self):
        for bad in (b'{"a":NaN}', b'[1]', b'nope', b''):
            self.assertEqual(self.request("/api/events", bad, ident="demo")[0], 400)
        self.assertEqual(self.request("/api/events", b'{}', ident="bad ID")[0], 400)
        self.assertEqual(self.request("/api/events", b'x' * 16385)[0], 413)
