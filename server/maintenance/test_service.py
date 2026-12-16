import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
import time
import hashlib
import http.client
import sqlite3
from contextlib import closing
from pathlib import Path
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import patch
from service import Handler, Server, Store, validate_report, safe_token
from feedback import validate_feedback

class ServiceTest(unittest.TestCase):
    def test_bailian_async_headers_survive_public_maintenance_forwarder(self):
        received = []
        class Upstream(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers.get('Content-Length', '0')))
                received.append(dict((k.lower(), v) for k, v in self.headers.items()))
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(b'{"output":{"task_id":"fixture"}}')
            def log_message(self, *args):
                pass
        upstream = HTTPServer(('127.0.0.1', 0), Upstream)
        public = Server(('127.0.0.1', 0), Handler, None)
        for server in (upstream, public):
            threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with patch('service.PROVIDER_GATEWAY_ORIGIN', f'http://127.0.0.1:{upstream.server_port}'):
                request = urllib.request.Request(
                    f'http://127.0.0.1:{public.server_port}/v1/provider-gateway/bailian/api/v1/services/aigc/video-generation/video-synthesis',
                    b'{}', headers={'Content-Type': 'application/json', 'x-dashscope-async': 'enable',
                        'X-DashScope-OssResourceResolve': 'enable', 'X-DashScope-SSE': 'enable', 'X-Unrelated': 'drop'})
                with urllib.request.urlopen(request) as response:
                    self.assertEqual(json.load(response)['output']['task_id'], 'fixture')
            self.assertEqual(received[0]['x-dashscope-async'], 'enable')
            self.assertEqual(received[0]['x-dashscope-ossresourceresolve'], 'enable')
            self.assertEqual(received[0]['x-dashscope-sse'], 'enable')
            self.assertNotIn('x-unrelated', received[0])
        finally:
            for server in (public, upstream):
                server.shutdown()
                server.server_close()

    def test_gateway_not_sent_mark_reaches_the_client(self):
        # The gateway's "nothing was sent" mark used to be dropped here, so a safe resend looked unknown.
        class Upstream(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers.get('Content-Length', '0')))
                self.send_response(503)
                self.send_header('Content-Type', 'application/json')
                self.send_header('X-Xiaoxi-Error-Origin', 'gateway_transport')
                self.send_header('X-Xiaoxi-Request-Not-Sent', '1')
                self.end_headers()
                self.wfile.write(b'{"error":"server_busy"}')
            def log_message(self, *args):
                pass
        upstream = HTTPServer(('127.0.0.1', 0), Upstream)
        public = Server(('127.0.0.1', 0), Handler, None)
        for server in (upstream, public):
            threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with patch('service.PROVIDER_GATEWAY_ORIGIN', f'http://127.0.0.1:{upstream.server_port}'):
                request = urllib.request.Request(f'http://127.0.0.1:{public.server_port}/v1/provider-gateway/apimart/images/generations',
                                                 b'{}', headers={'Content-Type': 'application/json'})
                with self.assertRaises(urllib.error.HTTPError) as error:
                    urllib.request.urlopen(request)
            self.assertEqual(error.exception.code, 503)
            self.assertEqual(error.exception.headers.get('X-Xiaoxi-Request-Not-Sent'), '1')
            self.assertEqual(error.exception.headers.get('X-Xiaoxi-Error-Origin'), 'gateway_transport')
        finally:
            for server in (public, upstream):
                server.shutdown()
                server.server_close()

    def test_a_full_server_says_busy_instead_of_dropping(self):
        public = Server(('127.0.0.1', 0), Handler, None)
        threading.Thread(target=public.serve_forever, daemon=True).start()
        held = [public.slots.acquire(False) for _ in range(64)]
        try:
            self.assertTrue(all(held))
            with self.assertRaises(urllib.error.HTTPError) as error:
                urllib.request.urlopen(f'http://127.0.0.1:{public.server_port}/v1/provider-gateway/health', timeout=10)
            self.assertEqual(error.exception.code, 503)
            self.assertEqual(error.exception.headers.get('X-Xiaoxi-Request-Not-Sent'), '1')
        finally:
            for _ in held:
                public.slots.release()
            public.shutdown()
            public.server_close()

    def test_feedback_screenshots_need_the_receipt_and_stay_within_the_declared_count(self):
        import base64
        from feedback import FeedbackUnauthorized
        with tempfile.TemporaryDirectory() as root:
            store = Store(root)
            feedback_id, secret = "12345678-1234-1234-1234-1234567890ab", "a" * 64
            clean = {"schema": 2, "id": feedback_id, "text": "看截图", "category": "problem", "createdAt": "2026-11-09T10:00:00.000Z",
                     "client": {}, "context": {}, "diagnostics": [], "visibility": "private", "images": 1}
            store.insert_feedback(clean, secret)
            jpg = base64.b64encode(bytes([0xFF, 0xD8, 0xFF, 0xE0]) + b"0" * 64).decode()
            with self.assertRaises(FeedbackUnauthorized):
                store.insert_feedback_image({"id": feedback_id, "receiptToken": "b" * 64, "index": 0, "jpg": jpg})
            with self.assertRaises(ValueError):
                store.insert_feedback_image({"id": feedback_id, "receiptToken": secret, "index": 1, "jpg": jpg})
            with self.assertRaises(ValueError):
                store.insert_feedback_image({"id": feedback_id, "receiptToken": secret, "index": 0, "jpg": base64.b64encode(b"<svg/>").decode()})
            self.assertEqual(store.insert_feedback_image({"id": feedback_id, "receiptToken": secret, "index": 0, "jpg": jpg})["index"], 0)
            self.assertEqual(store.feedback_overview()["items"][0]["imageFiles"], [0])
            self.assertTrue(store.feedback_image_file(feedback_id, "0").read_bytes().startswith(bytes([0xFF, 0xD8, 0xFF])))
            self.assertIsNone(store.feedback_image_file("../etc", "0"))

    def test_gateway_requests_have_their_own_larger_allowance(self):
        public = Server(('127.0.0.1', 0), Handler, None)
        minute = int(time.time() / 60)
        public.rates['127.0.0.1'] = (minute, 300)
        self.assertFalse(public.rate_limit('127.0.0.1')['allowed'], 'other routes keep their limit')
        self.assertTrue(public.rate_limit('127.0.0.1', (1200, 240), ':gateway')['allowed'])
        self.assertTrue(public.rate_limit('127.0.0.1', (600, 120), ':public')['allowed'], 'the public list has its own allowance')
        public.rates['10.0.0.2'] = (minute, 299)
        self.assertTrue(public.rate_limit('10.0.0.2')['allowed'], 'an office behind one address gets 300 a minute')
        public.server_close()

    def test_input_diagnostics_survive_report_and_feedback_without_raw_input(self):
        details = {"input_phase": "search_query_input", "expected_input_tick": 4294967295,
                   "foreground_process": "media_container", "foreground_class": "DemoOverlay",
                   "foreground_external": True, "search_mode": "keyboard",
                   "current_input_tick": 4294967296, "required_idle_ms": 450,
                   "observed_idle_ms": 600, "expected_hWnd": 9007199254740991,
                   "foreground_hWnd": 123456789}
        client = {"schema": 1, "appId": "com.aihuoke.desktop.test", "channel": "test",
                  "installId": "12345678-1234-1234-1234-123456789012", "version": "1.1.27",
                  "platform": "win32", "arch": "x64"}
        entry = {"id": "a" * 64, "ts": "2026-09-14T14:00:00.000Z", "level": "warn",
                 "module": "touch", "event": "workflow_contact_send.failed",
                 "details": {**details, "query": "private", "foreground_title": "private title",
                             "hit_process": "C:/private.exe", "hit_class": "wxid_private", "keyCode": 65, "mouse_x": 100}}
        report = validate_report({**client, "entries": [entry]})
        self.assertEqual(report["entries"][0]["details"], details)
        feedback, _ = validate_feedback({"schema": 2,
            "id": "12345678-1234-1234-1234-123456789013", "receiptToken": "b" * 64,
            "createdAt": entry["ts"], "category": "problem", "text": "input check",
            "client": client, "visibility": "private", "diagnostics": [entry]}, validate_report, safe_token)
        self.assertEqual(feedback["diagnostics"][0]["details"], details)
        with tempfile.TemporaryDirectory() as directory:
            store = Store(directory)
            store.insert(report)
            with store.connect() as db:
                stored = json.loads(db.execute("SELECT body FROM reports WHERE id=?", (entry["id"],)).fetchone()[0])
            self.assertEqual(stored["entries"][0]["details"], details)
        for invalid in (-1, True, "123", 1.5, 9007199254740992):
            entry["details"] = {key: invalid for key in details if key != "foreground_external"}
            entry["details"]["foreground_external"] = "true"
            self.assertEqual(validate_report({**client, "entries": [entry]})["entries"][0]["details"], {})
        entry["details"] = {"input_phase": "private_search_query"}
        self.assertEqual(validate_report({**client, "entries": [entry]})["entries"][0]["details"], {})

    def test_provider_gateway_rate_limit_identifies_maintenance_scope(self):
        server = Server(("127.0.0.1", 0), Handler, None)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            minute = int(time.time() / 60)
            server.rates["global:gateway"] = (minute, 1200)
            with self.assertRaises(urllib.error.HTTPError) as error:
                urllib.request.urlopen(
                    f"http://127.0.0.1:{server.server_port}/v1/provider-gateway/health"
                )
            self.assertEqual(error.exception.code, 429)
            self.assertEqual(
                error.exception.headers.get("X-Xiaoxi-Error-Origin"),
                "maintenance_rate_limit",
            )
            payload = json.loads(error.exception.read())
            self.assertEqual(payload, {"error": "rate_limit", "scope": "global"})
        finally:
            server.shutdown()
            server.server_close()

    def test_feedback_preserves_client_phase_diagnostics(self):
        details = {"moments_stage": "stability_wait", "moments_first_candidates_ms": 4200,
                   "moments_stability_wait_ms": 180, "moments_discover_scan_ms": 240,
                   "moments_discover_candidate_count": 4, "moments_discover_match_count": 1,
                   "capture_mode": "foreground_screen", "scan_mode": "scan_driver", "trigger_code": "poll",
                   "scan_ms": 530, "capture_attempts": 2, "last_verification_reason": "moments_publish_visible_anchor_missing",
                   "verification_attempts": 2, "verification_elapsed_ms": 19936, "verification_capture_ms": 32,
                   "verification_ocr_ms": 450, "verification_candidates_ms": 630, "verification_feed_ocr_ms": 150,
                   "verification_post_count": 1, "verification_text_length": 30, "verification_anchor_present": False,
                   "header_state": "unresolved", "header_candidate_count": 0,
                   "header_recovery_attempted": True, "header_recovery_ok": False}
        client = {"schema": 1, "appId": "com.aihuoke.desktop.test", "channel": "test",
                  "installId": "12345678-1234-1234-1234-123456789012", "version": "1.1.13", "platform": "win32", "arch": "x64"}
        entry = {"id": "a" * 64, "ts": "2026-09-10T05:11:52.197Z", "level": "warn", "module": "moments",
                 "event": "campaign.observation_finished", "details": {**details, "messageText": "private",
                 "moments_unknown_ms": 7, "verification_secret": "private", "moments_second_candidates_ms": -1}}
        body = {"schema": 2, "id": "12345678-1234-1234-1234-123456789013", "receiptToken": "b" * 64,
                "createdAt": entry["ts"], "category": "problem", "text": "timeout", "client": client,
                "visibility": "private", "diagnostics": [entry]}
        clean, _ = validate_feedback(body, validate_report, safe_token)
        self.assertEqual(clean["diagnostics"][0]["details"], details)

    def test_feedback_receipt_access_retention_and_admin_status(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Store(directory)
            public = Server(("127.0.0.1", 0), Handler, store)
            admin = Server(("127.0.0.1", 0), Handler, store, admin=True)
            for server in (public, admin):
                threading.Thread(target=server.serve_forever, daemon=True).start()
            origin = f"http://127.0.0.1:{public.server_port}"
            admin_origin = f"http://127.0.0.1:{admin.server_port}"
            feedback = {"schema": 1, "id": "12345678-1234-1234-1234-123456789011", "receiptToken": "1" * 64,
                        "text": "制作失败 <img src=x onerror=alert(1)>", "category": "problem", "createdAt": "2026-09-08T10:00:00.000Z",
                        "client": {"schema": 1, "appId": "com.aihuoke.desktop.test", "channel": "test", "installId": "12345678-1234-1234-1234-123456789012", "version": "1.0.0", "platform": "win32", "arch": "x64"},
                        "context": {"module": "content_engine", "taskId": "task_1"}, "diagnostics": [{"id": "a" * 64, "ts": "2026-09-08T10:00:00.000Z", "level": "error", "module": "app", "event": "failed", "message": "never-upload-this"}]}
            def post(base, route, body, with_origin=False):
                headers = {"Content-Type": "application/json"}
                if with_origin:
                    headers["Origin"] = base
                request = urllib.request.Request(base + route, json.dumps(body).encode(), headers)
                with urllib.request.urlopen(request) as response:
                    return json.load(response)
            try:
                receipt = post(origin, "/v1/feedback", feedback)
                self.assertEqual(receipt["status"], "pending")
                self.assertEqual(post(origin, "/v1/feedback", feedback), receipt)
                self.assertEqual(store.feedback_overview()["total"], 1)
                with self.assertRaises(urllib.error.HTTPError) as conflict:
                    post(origin, "/v1/feedback", {**feedback, "text": "changed"})
                self.assertEqual(conflict.exception.code, 409)
                query = {"items": [{"id": feedback["id"], "receiptToken": feedback["receiptToken"]}]}
                for count in (0, 100, 101):
                    bulk = {"items": query["items"] * count}
                    if count == 100:
                        self.assertEqual(post(origin, "/v1/feedback/status", bulk)["items"], [receipt] * count)
                    else:
                        with self.assertRaises(urllib.error.HTTPError) as rejected:
                            post(origin, "/v1/feedback/status", bulk)
                        self.assertEqual(rejected.exception.code, 400)
                with self.assertRaises(urllib.error.HTTPError) as changed_secret:
                    post(origin, "/v1/feedback", {**feedback, "receiptToken": "2" * 64})
                self.assertEqual(changed_secret.exception.code, 409)
                for invalid in ({"items": [{"id": feedback["id"]}]}, {"items": [{"id": feedback["id"], "receiptToken": "2" * 64}]}):
                    with self.assertRaises(urllib.error.HTTPError) as denied:
                        post(origin, "/v1/feedback/status", invalid)
                    self.assertEqual(denied.exception.code, 403)
                with self.assertRaises(urllib.error.HTTPError) as denied:
                    post(admin_origin, "/api/feedback/status", {"id": feedback["id"], "status": "resolved"})
                self.assertEqual(denied.exception.code, 403)
                post(admin_origin, "/api/feedback/status", {"id": feedback["id"], "status": "resolved"}, True)
                resolved = post(origin, "/v1/feedback/status", query)["items"][0]
                self.assertEqual(resolved["status"], "resolved")
                self.assertGreater(resolved["updatedAt"], receipt["updatedAt"])
                post(admin_origin, "/api/feedback/status", {"id": feedback["id"], "status": "resolved"}, True)
                self.assertEqual(post(origin, "/v1/feedback/status", query)["items"][0], resolved, "A repeated status update keeps its revision")
                with urllib.request.urlopen(admin_origin + "/api/feedback") as response:
                    details = json.load(response)
                self.assertIn("<img", details["items"][0]["text"], "Feedback stays plain text and is rendered via textContent")
                self.assertNotIn("never-upload-this", json.dumps(details))
                self.assertNotIn(feedback["receiptToken"], json.dumps(details))
                with store.connect() as db:
                    stored = dict(db.execute("SELECT * FROM feedback").fetchone())
                    self.assertNotIn(feedback["receiptToken"], json.dumps(stored))
                    self.assertEqual(stored["diagnostics_expires"] - stored["received"], 30 * 86400)
                    db.execute("UPDATE feedback SET diagnostics_expires=?", (int(time.time()) - 1,))
                store.prune()
                retained = store.feedback_overview()["items"][0]
                self.assertEqual(retained["text"], feedback["text"])
                self.assertEqual(retained["status"], "resolved")
                self.assertEqual(retained["diagnostics"], [])
                self.assertEqual(post(origin, "/v1/feedback", feedback)["status"], "resolved", "Late retry remains idempotent after diagnostic pruning")
                text_only = {**feedback, "id": "12345678-1234-1234-1234-123456789010", "diagnostics": []}
                self.assertEqual(post(origin, "/v1/feedback", text_only)["status"], "pending")
                for route in ("/api/feedback", "/v1/feedback", "/v1/feedback/status"):
                    with self.assertRaises(urllib.error.HTTPError) as denied:
                        urllib.request.urlopen(origin + route)
                    self.assertEqual(denied.exception.code, 404)
                def get(base, route):
                    with urllib.request.urlopen(base + route) as response:
                        return json.load(response)
                self.assertEqual(get(origin, "/v1/feedback/public")["total"], 0, "Legacy feedback stays private")
                community = {**feedback, "schema": 2, "visibility": "public", "id": "12345678-1234-1234-1234-123456789099",
                             "client": {**feedback["client"], "version": "1.3.93"}}
                post(origin, "/v1/feedback", community)
                private = {**community, "visibility": "private", "id": "12345678-1234-1234-1234-123456789098"}
                post(origin, "/v1/feedback", private)
                visible = get(origin, "/v1/feedback/public?offset=0&limit=99")
                self.assertEqual(visible["total"], 1)
                self.assertEqual(set(visible["items"][0]), {"id", "text", "category", "createdAt", "receivedAt", "updatedAt", "status", "officialReply",
                                                            "avatarSeed", "nickname"})
                # 2026-11-18: an anonymous face and nickname, stable per computer, never the install id itself.
                persona = visible["items"][0]
                self.assertRegex(persona["avatarSeed"], r"^[a-f0-9]{12}$")
                self.assertRegex(persona["nickname"], r"^[一-鿿]{4,8}·\d{1,2}$")
                self.assertNotIn(community["client"]["installId"], json.dumps(visible))
                from feedback import feedback_persona
                self.assertNotEqual(feedback_persona(community["client"]["installId"], b"x" * 32)["avatarSeed"], persona["avatarSeed"],
                                    "without the server key the persona cannot be recomputed from an install id")
                again = get(origin, "/v1/feedback/public?offset=0&limit=99")["items"][0]
                self.assertEqual((again["avatarSeed"], again["nickname"]), (persona["avatarSeed"], persona["nickname"]), "stable per computer")
                # 2026-12-02: the admin list shows the name 大家的声音 shows, also for a computer that never named itself.
                listed = {item["id"]: item for item in get(admin_origin, "/api/feedback")["items"]}
                self.assertEqual((listed[community["id"]]["nickname"], listed[community["id"]]["nicknameOwn"]), (persona["nickname"], False))
                self.assertEqual(listed[private["id"]]["nickname"], persona["nickname"], "a private note from the same computer carries the same name")
                # 2026-12-01: screenshots of a public post are public; private, hidden and withdrawn ones are not.
                import base64 as b64
                for feedback_id in (community["id"], private["id"]):
                    folder = store.feedback_image_root / feedback_id
                    folder.mkdir(parents=True)
                    (folder / "0.jpg").write_bytes(bytes([0xFF, 0xD8, 0xFF, 0xE0]))
                def picture(feedback_id, index=0):
                    try:
                        return get(origin, f"/v1/feedback/public/image?id={feedback_id}&index={index}")
                    except urllib.error.HTTPError as error:
                        return error.code
                def hide(hidden):
                    post(admin_origin, "/api/feedback/status", {"id": community["id"], "status": "pending", "officialReply": "", "hidden": hidden}, True)
                self.assertEqual(get(origin, "/v1/feedback/public")["items"][0]["images"], [0])
                self.assertEqual(picture(community["id"])["jpg"], b64.b64encode(bytes([0xFF, 0xD8, 0xFF, 0xE0])).decode())
                self.assertEqual(picture(community["id"], 1), 404)
                self.assertEqual(picture(private["id"]), 404)
                self.assertEqual(picture("../../etc"), 400)
                for version, shown in (("1.3.92", []), ("", []), ("1.3.93", [0]), ("1.10.0", [0]), ("2.0.0", [0])):
                    self.assertEqual(store.public_image_indexes(community["id"], {"client": {"version": version}}), shown, version)
                hide(True)
                self.assertEqual(picture(community["id"]), 404)
                hide(False)
                self.assertEqual(picture(community["id"])["jpg"][:4], "/9j/")
                initial_time = visible["items"][0]["updatedAt"]
                post(admin_origin, "/api/feedback/status", {"id": community["id"], "status": "in_progress", "officialReply": "已复现，下一版修复", "hidden": False}, True)
                visible = get(origin, "/v1/feedback/public")["items"][0]
                self.assertEqual(visible["officialReply"], "已复现，下一版修复")
                self.assertGreater(visible["updatedAt"], initial_time)
                self.assertEqual(get(admin_origin, "/api/feedback?status=in_progress")["total"], 1)
                post(admin_origin, "/api/feedback/status", {"id": community["id"], "status": "in_progress", "officialReply": "修复正在验收"}, True)
                revised = get(origin, "/v1/feedback/public")["items"][0]
                self.assertGreater(revised["updatedAt"], visible["updatedAt"], "Reply-only changes increment the revision")
                self.assertEqual(revised["officialReply"], "修复正在验收")
                for invalid in ({"officialReply": "x" * 2001}, {"hidden": "false"}):
                    with self.assertRaises(urllib.error.HTTPError) as denied:
                        post(admin_origin, "/api/feedback/status", {"id": community["id"], "status": "in_progress", **invalid}, True)
                    self.assertEqual(denied.exception.code, 400)
                post(admin_origin, "/api/feedback/status", {"id": community["id"], "status": "in_progress", "hidden": True}, True)
                self.assertEqual(get(origin, "/v1/feedback/public")["total"], 0)
                post(admin_origin, "/api/feedback/status", {"id": community["id"], "status": "in_progress", "hidden": False}, True)
                author = {"id": community["id"], "receiptToken": community["receiptToken"], "visibility": "private"}
                with self.assertRaises(urllib.error.HTTPError) as denied:
                    post(origin, "/v1/feedback/visibility", {**author, "receiptToken": "f" * 64})
                self.assertEqual(denied.exception.code, 403)
                withdrawn = post(origin, "/v1/feedback/visibility", author)
                self.assertEqual(withdrawn["visibility"], "private")
                self.assertGreater(withdrawn["updatedAt"], visible["updatedAt"])
                self.assertEqual(post(origin, "/v1/feedback", community), withdrawn, "An upload retry cannot republish withdrawn feedback")
                self.assertEqual(post(origin, "/v1/feedback/visibility", author), withdrawn)
                self.assertEqual(get(origin, "/v1/feedback/public")["total"], 0)
                with self.assertRaises(urllib.error.HTTPError) as denied:
                    post(origin, "/v1/feedback/visibility", {**author, "visibility": "public"})
                self.assertEqual(denied.exception.code, 400)
                for base, route, origin_header, expected in ((origin, "/api/feedback/status", True, 404), (admin_origin, "/api/feedback/status", False, 403)):
                    with self.assertRaises(urllib.error.HTTPError) as denied:
                        post(base, route, {"id": community["id"], "status": "resolved"}, origin_header)
                    self.assertEqual(denied.exception.code, expected)
                connection = http.client.HTTPConnection("127.0.0.1", admin.server_port)
                try:
                    connection.request("GET", "/api/feedback", headers={"Host": "evil.example"})
                    self.assertEqual(connection.getresponse().status, 403)
                finally:
                    connection.close()
            finally:
                for server in (public, admin):
                    server.shutdown()
                    server.server_close()

    def test_legacy_database_migration_preserves_original_retry_hash(self):
        # This fixture is the old schema and canonical object, independent of the
        # new validator. Changing schema-1 defaults would break its saved hash.
        with tempfile.TemporaryDirectory() as directory:
            clean = {"schema": 1, "id": "12345678-1234-1234-1234-123456789011", "text": "旧版本反馈", "category": "problem",
                     "createdAt": "2026-09-08T10:00:00.000Z", "client": {"schema": 1, "appId": "com.aihuoke.desktop.test", "channel": "test",
                     "installId": "12345678-1234-1234-1234-123456789012", "version": "1.0.2", "platform": "win32", "arch": "x64", "buildId": "", "osRelease": ""},
                     "context": {"module": "", "taskId": ""}, "diagnostics": []}
            secret = "a" * 64
            payload_hash = hashlib.sha256(json.dumps(clean, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
            with closing(sqlite3.connect(Path(directory) / "reports.sqlite3")) as db:
                db.execute("CREATE TABLE feedback(id TEXT PRIMARY KEY,received INTEGER,updated INTEGER,status TEXT,token_hash TEXT,payload_hash TEXT,body TEXT,diagnostics TEXT,diagnostics_expires INTEGER)")
                db.execute("INSERT INTO feedback VALUES (?,?,?,?,?,?,?,?,?)", (clean["id"], 1, 2, "resolved", hashlib.sha256(secret.encode()).hexdigest(), payload_hash,
                           json.dumps({k: v for k, v in clean.items() if k != "diagnostics"}), None, 3))
                db.commit()
            store = Store(directory)
            Store(directory)  # Migration may run on every service startup.
            validated, token = validate_feedback({**clean, "receiptToken": secret}, validate_report, safe_token)
            receipt = store.insert_feedback(validated, token)
            self.assertEqual(receipt["status"], "resolved")
            self.assertEqual(receipt["updatedAt"], 2)
            self.assertEqual(receipt["visibility"], "private")
            self.assertEqual(store.public_feedback()["total"], 0)
            with store.connect() as db:
                self.assertEqual(db.execute("SELECT payload_hash FROM feedback").fetchone()[0], payload_hash)

    def test_storage_cleanup_numbers_survive_report(self):
        client = {"schema": 1, "appId": "com.aihuoke.desktop.test", "channel": "test", "installId": "12345678-1234-1234-1234-123456789012", "version": "1.3.84", "platform": "win32", "arch": "x64"}
        entry = {"id": "b" * 64, "ts": "2026-11-30T10:00:00.000Z", "level": "info", "module": "maintenance", "event": "storage_cleanup", "code": "done",
                 "details": {"outcome": "done", "freed_mb": 21000, "free_mb": 26000, "backups_before": 5, "backups_after": 0, "removed_count": 9,
                             "s_data_generated": 7538, "complete": True, "s_../escape": 1, "freed_mb_text": "x", "huge_mb": 10 ** 12,
                             "browser_cache_mb": 160, "some_new_step_ms": 42, "Phone_count": 1, "contact_name_mb": "张三", "negative_count": -1}}
        details = validate_report({**client, "entries": [entry]})["entries"][0]["details"]
        for key, value in {"freed_mb": 21000, "free_mb": 26000, "backups_before": 5, "backups_after": 0, "removed_count": 9, "s_data_generated": 7538, "complete": True, "browser_cache_mb": 160, "some_new_step_ms": 42}.items():
            self.assertEqual(details[key], value, key)
        for key in ("s_../escape", "freed_mb_text", "huge_mb", "Phone_count", "contact_name_mb", "negative_count"):
            self.assertNotIn(key, details)

    def test_ingestion_dedupe_and_private_admin(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Store(directory)
            server = Server(("127.0.0.1", 0), Handler, store)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            origin = f"http://127.0.0.1:{server.server_port}"
            report = {"schema": 1, "appId": "com.aihuoke.desktop.test", "channel": "test", "installId": "12345678-1234-1234-1234-123456789012", "version": "1.0.0", "platform": "win32", "arch": "x64", "secret": "never-store", "entries": [{"id": "a" * 64, "ts": "2026-09-07T10:00:00.000Z", "level": "error", "module": "app", "event": "test.failed", "code": "test_error", "message": "customer content", "details": {"password": "secret"}}]}
            try:
                report["entries"][0]["details"].update(stage="capture_timeout_wx_hook", wx_hook_stage="init_failed", helper_configured=True, wechat_exe_configured=True, wechat_root_configured=False)
                report["entries"][0]["details"].update(wechat_version="4.1.3.12", stop_verified=False, send_attempted=None, is_new=False, input_empty=True, elapsed_ms=1234, candidate_count=0, messageText="never-store-proof-text")
                window_details = {"window_stage": "recover", "window_class_code": "mmui::MainWindow", "window_candidate_count": 2, "window_recovery_candidate_count": 1, "window_recovery_main_count": 0, "window_compile_ms": 200, "window_recovery_attempted": True, "window_recovery_succeeded": False, "window_recover_ms": 300, "window_total_ms": 20001, "window_obstacle_kind": "moments", "window_obstacle_width": 974, "window_obstacle_height": 998, "moments_stage": "first_candidates", "moments_elapsed_ms": 30000, "moments_timeout_ms": 30000}
                report["entries"][0]["details"].update(window_details, window_title="never-store-window-title")
                for _ in range(2):
                    request = urllib.request.Request(origin + "/v1/reports", json.dumps(report).encode(), {"Content-Type": "application/json"})
                    with urllib.request.urlopen(request) as response:
                        self.assertEqual(json.load(response)["accepted"], ["a" * 64])
                overview = store.overview()
                self.assertEqual(len(overview["reports"]), 1)
                self.assertNotIn("never-store", json.dumps(overview))
                self.assertNotIn("customer content", json.dumps(overview))
                self.assertEqual(overview["reports"][0]["entries"][0]["details"], {"stage": "capture_timeout_wx_hook", "wx_hook_stage": "init_failed", "helper_configured": True, "wechat_exe_configured": True, "wechat_root_configured": False, "wechat_version": "4.1.3.12", "stop_verified": False, "send_attempted": None, "is_new": False, "input_empty": True, "elapsed_ms": 1234, "candidate_count": 0, **window_details})
                self.assertNotIn("never-store-proof-text", json.dumps(overview))
                self.assertEqual(overview["issues"][0]["occurrences"], 1)
                issue_id = overview["issues"][0]["id"]
                with store.connect() as db:
                    db.execute("INSERT INTO issues VALUES (?, 'fixed', '1.0.0')", (issue_id,))
                store.insert(validate_report(report))
                self.assertEqual(store.overview()["issues"][0]["status"], "fixed", "Duplicate retry must not reopen a fixed issue")
                report["entries"][0]["id"] = "b" * 64
                store.insert(validate_report(report))
                self.assertEqual(store.overview()["issues"][0]["status"], "reopened")
                with self.assertRaises(urllib.error.HTTPError) as error:
                    urllib.request.urlopen(origin + "/api/overview")
                self.assertEqual(error.exception.code, 404)
                with self.assertRaises(ValueError):
                    validate_report({**report, "appId": "other"})
            finally:
                server.shutdown()
                server.server_close()

if __name__ == "__main__":
    unittest.main()
