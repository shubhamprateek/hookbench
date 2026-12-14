"""Small webhook inbox for synthetic or test events."""
import argparse
import base64
import hmac
import json
import os
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
import sqlite3
from urllib.parse import urlsplit
import uuid

MAX_BODY = 16 * 1024
ASSETS = {"/": ("index.html", "text/html; charset=utf-8"), "/app.js": ("app.js", "text/javascript; charset=utf-8"), "/style.css": ("style.css", "text/css; charset=utf-8")}
EVENT_ID = re.compile(r"[a-zA-Z0-9._:-]{1,128}")
WEB = Path(__file__).resolve().parent / "web"


def make_server(bind, port, db_path, password):
    if not password:
        raise ValueError("HOOKBENCH_PASSWORD must be set")
    expected = base64.b64encode(f"hookbench:{password}".encode())
    with sqlite3.connect(db_path) as db:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("""CREATE TABLE IF NOT EXISTS events (
            seq INTEGER PRIMARY KEY, id TEXT UNIQUE, received TEXT NOT NULL,
            payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 1)""")

    class Handler(BaseHTTPRequestHandler):
        def setup(self):
            super().setup()
            self.connection.settimeout(10)

        def log_message(self, format, *args):
            # Do not log headers, paths or arbitrary webhook payload details.
            pass

        def reply(self, code, body, content_type, challenge=False):
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'")
            if challenge:
                self.send_header("WWW-Authenticate", 'Basic realm="HookBench", charset="UTF-8"')
            self.end_headers()
            self.wfile.write(body)

        def send_json(self, code, payload, challenge=False):
            self.reply(code, json.dumps(payload, allow_nan=False).encode(), "application/json", challenge)

        def authorized(self):
            scheme, _, credential = self.headers.get("Authorization", "").partition(" ")
            if scheme.lower() == "basic" and hmac.compare_digest(credential.encode(), expected):
                return True
            self.send_json(401, {"error": "Authentication required"}, challenge=True)
            return False

        def do_GET(self):
            if not self.authorized():
                return
            path = urlsplit(self.path).path
            if path in ASSETS:
                file, mime = ASSETS[path]
                self.reply(200, (WEB / file).read_bytes(), mime)
            elif path == "/api/events":
                with sqlite3.connect(db_path) as db:
                    rows = db.execute("SELECT id, received, payload, attempts FROM events ORDER BY seq DESC LIMIT 50").fetchall()
                self.send_json(200, {"events": [{"id": ident, "received": received, "payload": json.loads(payload), "attempts": attempts} for ident, received, payload, attempts in rows]})
            else:
                self.send_json(404, {"error": "Not found"})

        def do_POST(self):
            if not self.authorized():
                return
            if self.path != "/api/events":
                self.send_json(404, {"error": "Not found"})
                return
            if self.headers.get_content_type() != "application/json" or self.headers.get("Transfer-Encoding"):
                self.send_json(415, {"error": "Use application/json with Content-Length"})
                return
            try:
                length = int(self.headers.get("Content-Length", ""))
            except ValueError:
                length = -1
            if length <= 0 or length > MAX_BODY:
                self.send_json(413 if length > MAX_BODY else 400, {"error": "Provide 1–16384 bytes of JSON"})
                return
            ident = self.headers.get("X-Event-Id", str(uuid.uuid4()))
            if not EVENT_ID.fullmatch(ident):
                self.send_json(400, {"error": "Invalid X-Event-Id"})
                return
            try:
                payload = json.loads(self.rfile.read(length))
                if not isinstance(payload, dict):
                    raise ValueError("Not an object")
                raw = json.dumps(payload, allow_nan=False)
            except (ValueError, UnicodeError, RecursionError):
                self.send_json(400, {"error": "Expected a valid JSON object"})
                return
            now = datetime.now(timezone.utc).isoformat(timespec="seconds")
            with sqlite3.connect(db_path) as db:
                inserted = db.execute("INSERT OR IGNORE INTO events (id, received, payload) VALUES (?, ?, ?)", (ident, now, raw)).rowcount == 1
                if not inserted:
                    db.execute("UPDATE events SET attempts = attempts + 1 WHERE id = ?", (ident,))
            self.send_json(201 if inserted else 200, {"id": ident, "duplicate": not inserted})

    return ThreadingHTTPServer((bind, port), Handler)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--db", default=os.environ.get("HOOKBENCH_DB", "hookbench.sqlite3"))
    opts = parser.parse_args()
    password = os.environ.get("HOOKBENCH_PASSWORD")
    if not password:
        parser.error("set HOOKBENCH_PASSWORD before starting")
    with make_server(opts.bind, opts.port, opts.db, password) as server:
        print(f"HookBench listening on {opts.bind}:{opts.port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
