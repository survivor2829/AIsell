import base64
import json
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock
import urllib.error
import urllib.request
from pathlib import Path

import capsules
from service import Handler, Server, Store
from feedback import validate_feedback
from service import validate_report, safe_token

CLIENT = {"schema": 1, "appId": "com.aihuoke.desktop.test", "channel": "test",
          "installId": "12345678-1234-1234-1234-123456789012", "version": "1.2.22", "platform": "win32", "arch": "x64"}
OTHER = {**CLIENT, "installId": "87654321-4321-4321-4321-210987654321"}
CAPSULE_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
EVIDENCE_ID = "0123456789abcdef0123456789abcdef"
PNG = b"\x89PNG\r\n\x1a\nfixture"


def capsule(**fields):
    return {"schema": 1, "id": CAPSULE_ID, "createdAt": "2026-10-29T10:00:00.000Z", "lastSeenAt": "2026-10-29T10:00:00.000Z",
            "occurrences": 1, "source": "engine", "module": "content_engine", "code": "auto_mix_music_not_audible",
            "taskId": "task_7", "message": "背景音乐在大部分口播中听不到", "traceback": "Traceback ...",
            "details": {"quiet": [{"captionId": "c2", "musicLufs": None}]}, "breadcrumbs": [], **fields}


class CapsuleServiceTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.store = Store(self.directory.name)
        self.public = Server(("127.0.0.1", 0), Handler, self.store)
        self.admin = Server(("127.0.0.1", 0), Handler, self.store, admin=True)
        for server in (self.public, self.admin):
            threading.Thread(target=server.serve_forever, daemon=True).start()
        self.origin = f"http://127.0.0.1:{self.public.server_port}"
        self.admin_origin = f"http://127.0.0.1:{self.admin.server_port}"

    def tearDown(self):
        for server in (self.public, self.admin):
            server.shutdown()
            server.server_close()
        self.directory.cleanup()

    def post(self, route, body):
        request = urllib.request.Request(self.origin + route, json.dumps(body).encode(), {"Content-Type": "application/json"})
        with urllib.request.urlopen(request) as response:
            return json.load(response)

    def rejected(self, route, body):
        with self.assertRaises(urllib.error.HTTPError) as caught:
            self.post(route, body)
        return caught.exception.code

    def get(self, route, raw=False):
        with urllib.request.urlopen(self.admin_origin + route) as response:
            return response.read() if raw else json.load(response)

    def test_capsule_and_original_screenshot_reach_the_administrator(self):
        self.assertEqual({"id": CAPSULE_ID, "evidence": [], "attachments": []}, self.post("/v1/capsules", {"client": CLIENT, "capsule": capsule()}))
        evidence = {"client": CLIENT, "capsuleId": CAPSULE_ID, "evidenceId": EVIDENCE_ID, "png": base64.b64encode(PNG).decode()}
        self.assertEqual({"ok": True}, self.post("/v1/capsules/evidence", evidence))
        # A repeat of the same failure re-sends the capsule with a higher count.
        again = self.post("/v1/capsules", {"client": CLIENT, "capsule": capsule(occurrences=3)})
        self.assertEqual([EVIDENCE_ID], again["evidence"], "screenshots already received are not sent twice")
        overview = self.get("/api/capsules")
        self.assertEqual(1, overview["total"])
        self.assertEqual(3, overview["items"][0]["occurrences"])
        self.assertNotIn("traceback", overview["items"][0], "the list stays light; the detail holds the rest")
        self.assertEqual([{"module": "content_engine", "code": "auto_mix_music_not_audible"}],
                         [{key: group[key] for key in ("module", "code")} for group in overview["groups"]])
        detail = self.get(f"/api/capsules/{CAPSULE_ID}")
        self.assertEqual("c2", detail["capsule"]["details"]["quiet"][0]["captionId"])
        self.assertEqual(PNG, self.get(f"/api/capsules/{CAPSULE_ID}/evidence/{EVIDENCE_ID}.png", raw=True))
        self.assertEqual(1, self.get("/api/capsules?module=content_engine")["total"])
        self.assertEqual(0, self.get("/api/capsules?code=other")["total"])

    def test_capsules_are_not_public(self):
        self.post("/v1/capsules", {"client": CLIENT, "capsule": capsule()})
        for route in ("/api/capsules", f"/api/capsules/{CAPSULE_ID}", f"/v1/capsules/{CAPSULE_ID}"):
            with self.assertRaises(urllib.error.HTTPError) as caught:
                urllib.request.urlopen(self.origin + route)
            self.assertEqual(404, caught.exception.code, route)

    def test_only_the_sending_computer_can_change_a_capsule_or_add_screenshots(self):
        self.post("/v1/capsules", {"client": CLIENT, "capsule": capsule()})
        self.assertEqual(400, self.rejected("/v1/capsules", {"client": OTHER, "capsule": capsule(occurrences=9)}))
        evidence = {"client": OTHER, "capsuleId": CAPSULE_ID, "evidenceId": EVIDENCE_ID, "png": base64.b64encode(PNG).decode()}
        self.assertEqual(400, self.rejected("/v1/capsules/evidence", evidence))
        unknown = {**evidence, "client": CLIENT, "capsuleId": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee"}
        self.assertEqual(400, self.rejected("/v1/capsules/evidence", unknown))

    def test_invalid_capsules_and_images_are_rejected(self):
        for invalid in (capsule(id="not-a-uuid"), capsule(code="bad code!"), capsule(schema=2), capsule(occurrences=0),
                        capsule(taskId="x" * 121), capsule(breadcrumbs=["x" * 1000] * 400)):
            self.assertEqual(400, self.rejected("/v1/capsules", {"client": CLIENT, "capsule": invalid}))
        self.assertEqual(400, self.rejected("/v1/capsules", {"client": {**CLIENT, "appId": "other"}, "capsule": capsule()}))
        self.post("/v1/capsules", {"client": CLIENT, "capsule": capsule()})
        for png in (base64.b64encode(b"GIF89a").decode(), "!!!not-base64"):
            body = {"client": CLIENT, "capsuleId": CAPSULE_ID, "evidenceId": EVIDENCE_ID, "png": png}
            self.assertEqual(400, self.rejected("/v1/capsules/evidence", body))

    def test_retention_removes_expired_capsules_and_their_screenshots(self):
        self.post("/v1/capsules", {"client": CLIENT, "capsule": capsule()})
        self.post("/v1/capsules/evidence", {"client": CLIENT, "capsuleId": CAPSULE_ID, "evidenceId": EVIDENCE_ID,
                                            "png": base64.b64encode(PNG).decode()})
        stray = Path(self.directory.name) / "capsule-evidence" / "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee"
        stray.mkdir()
        (stray / f"{EVIDENCE_ID}.png").write_bytes(PNG)
        self.store.prune()
        self.assertEqual([EVIDENCE_ID], self.store.evidence_ids(CAPSULE_ID))
        self.assertFalse(stray.exists(), "screenshots without a capsule are removed")
        with self.store.connect() as db:
            db.execute("UPDATE capsules SET received=?", (int(time.time()) - 31 * 86400,))
        self.store.prune()
        self.assertEqual(0, self.store.capsule_overview()["total"])
        self.assertEqual([], self.store.evidence_ids(CAPSULE_ID))

    def test_screenshot_space_is_capped_oldest_first(self):
        self.post("/v1/capsules", {"client": CLIENT, "capsule": capsule()})
        newer = "dddddddd-bbbb-4ccc-8ddd-eeeeeeeeeeee"
        self.post("/v1/capsules", {"client": CLIENT, "capsule": capsule(id=newer)})
        for capsule_id in (CAPSULE_ID, newer):
            self.post("/v1/capsules/evidence", {"client": CLIENT, "capsuleId": capsule_id, "evidenceId": EVIDENCE_ID,
                                                "png": base64.b64encode(PNG).decode()})
        with self.store.connect() as db:
            db.execute("UPDATE capsules SET received=received-100 WHERE id=?", (CAPSULE_ID,))
        original = capsules.MAX_EVIDENCE_TOTAL
        capsules.MAX_EVIDENCE_TOTAL = len(PNG)
        try:
            self.store.prune()
        finally:
            capsules.MAX_EVIDENCE_TOTAL = original
        self.assertEqual([], self.store.evidence_ids(CAPSULE_ID))
        self.assertEqual([EVIDENCE_ID], self.store.evidence_ids(newer))

    def test_flight_record_and_passport_attachments_reach_the_administrator(self):
        self.post("/v1/capsules", {"client": CLIENT, "capsule": capsule()})
        jpeg = bytes([0xFF, 0xD8, 0xFF]) + b"frame"
        for name, data in (("flight.json", b'[{"step": "moments.menu_scan"}]'), ("20261029t074106580-1-0001-moments.menu_scan.png", PNG),
                           ("20261029t074107265-1-0002-failure.wx5-r001.jpg", jpeg)):
            self.assertEqual({"ok": True}, self.post("/v1/capsules/attachments", {"client": CLIENT, "capsuleId": CAPSULE_ID, "name": name,
                                                                                  "data": base64.b64encode(data).decode()}))
        again = self.post("/v1/capsules", {"client": CLIENT, "capsule": capsule(occurrences=2)})
        self.assertEqual(3, len(again["attachments"]), "attachments already received are not sent twice")
        detail = self.get(f"/api/capsules/{CAPSULE_ID}")
        self.assertIn("flight.json", detail["attachments"])
        self.assertEqual(jpeg, self.get(f"/api/capsules/{CAPSULE_ID}/attachments/20261029t074107265-1-0002-failure.wx5-r001.jpg", raw=True))
        self.assertEqual(3, self.get("/api/capsules")["items"][0]["attachments"])

    def test_invalid_attachments_are_rejected(self):
        self.post("/v1/capsules", {"client": CLIENT, "capsule": capsule()})
        good = {"client": CLIENT, "capsuleId": CAPSULE_ID, "name": "flight.json", "data": base64.b64encode(b"[]").decode()}
        for invalid in ({"name": "../x.json"}, {"name": ".hidden.json"}, {"name": "x.exe"}, {"name": "x.png", "data": base64.b64encode(b"GIF89a").decode()},
                        {"name": "x.jpg", "data": base64.b64encode(PNG).decode()}, {"data": base64.b64encode(b"not json").decode()},
                        {"client": OTHER}, {"capsuleId": "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee"}):
            self.assertEqual(400, self.rejected("/v1/capsules/attachments", {**good, **invalid}), invalid)
        original = capsules.MAX_ATTACHMENTS_PER_CAPSULE
        capsules.MAX_ATTACHMENTS_PER_CAPSULE = 1
        try:
            self.post("/v1/capsules/attachments", good)
            self.post("/v1/capsules/attachments", good)
            self.assertEqual(400, self.rejected("/v1/capsules/attachments", {**good, "name": "other.json"}))
        finally:
            capsules.MAX_ATTACHMENTS_PER_CAPSULE = original
        with self.assertRaises(urllib.error.HTTPError) as caught:
            urllib.request.urlopen(self.origin + f"/api/capsules/{CAPSULE_ID}/attachments/flight.json")
        self.assertEqual(404, caught.exception.code, "attachments are not public")

    def test_full_cleanup_capsule_keeps_history_and_accepts_its_latest_failure_frame(self):
        route = "/v1/capsules/attachments"
        detail = f"/api/capsules/{CAPSULE_ID}"
        event = "contact_cleanup.retry"
        frames = [f"20261205t14140{i}343-35756-0005-cleanup.confirm_unread.jpg" for i in range(3)]
        failure = capsule(module="wechat_workflow", event=event, details={"frame_code": frames[0]})
        self.post("/v1/capsules", {"client": CLIENT, "capsule": failure})

        def send(name, client=CLIENT):
            return {"client": client, "capsuleId": CAPSULE_ID, "name": name,
                    "data": base64.b64encode(capsules.JPEG + name.encode()).decode()}

        with mock.patch.object(capsules, "MAX_ATTACHMENTS_PER_CAPSULE", 1):
            self.post(route, send(frames[0]))
            self.assertEqual(400, self.rejected(route, send(frames[1])))
            for count, frame in enumerate(frames[1:], start=2):
                updated = {**failure, "occurrences": count, "latest": {"event": event, "details": {"frame_code": frame}}}
                self.post("/v1/capsules", {"client": CLIENT, "capsule": updated})
                self.assertEqual(400, self.rejected(route, send(frame, OTHER)))
                self.post(route, send(frame))
                self.assertEqual([frames[0], frame], self.get(detail)["attachments"])
                self.assertEqual(frame, self.get("/api/capsules")["items"][0]["latestCleanupAttachment"])
                self.assertEqual(capsules.JPEG + frame.encode(), self.get(f"{detail}/attachments/{frame}", raw=True))

    def test_task_successes_per_computer_and_version(self):
        def report(entry_id, event, kind, client=CLIENT):
            entry = {"id": entry_id * 64, "ts": "2026-10-29T10:00:00.000Z", "level": "info", "module": "wechat_workflow", "event": event,
                     "code": "ok", "details": {"task_kind": kind}}
            return self.post("/v1/reports", {**client, "entries": [entry]})
        report("a", "task.succeeded", "interact")
        report("b", "task.succeeded", "interact")
        report("c", "task.succeeded", "touch", {**CLIENT, "version": "1.2.23"})
        report("d", "task_step.finished", "interact")
        engine = {"id": "e" * 64, "ts": "2026-10-29T10:00:00.000Z", "level": "info", "module": "content_engine", "event": "task_completed",
                  "code": "ok", "details": {"task_kind": "product_one_click"}}
        self.post("/v1/reports", {**CLIENT, "entries": [engine]})
        health = {(row["installId"], row["version"], row["module"], row["taskKind"]): row["successes"] for row in self.get("/api/health")["successes"]}
        self.assertEqual({(CLIENT["installId"], "1.2.22", "wechat_workflow", "interact"): 2, (CLIENT["installId"], "1.2.23", "wechat_workflow", "touch"): 1,
                          (CLIENT["installId"], "1.2.22", "content_engine", "product_one_click"): 1}, health)
        outcome_entries = [
            {"id": "f" * 64, "ts": "2026-10-29T10:05:00.000Z", "level": "info", "module": "touch_cleanup", "event": "feature.outcome",
             "code": "ok", "details": {"task_kind": "cleanup", "outcome": "succeeded", "scenario": "cleanup_symbol_confirm", "complete": True, "done": 3, "total": 4}},
            {"id": "0" * 64, "ts": "2026-10-29T10:06:00.000Z", "level": "info", "module": "geo_publish", "event": "feature.outcome",
             "code": "ok", "details": {"task_kind": "geo_publish", "outcome": "succeeded", "complete": True}},
        ]
        self.post("/v1/reports", {**CLIENT, "entries": outcome_entries})
        health_after = self.get("/api/health")
        success_map = {(row["installId"], row["version"], row["module"], row["taskKind"]): row["successes"] for row in health_after["successes"]}
        self.assertEqual(1, success_map[(CLIENT["installId"], "1.2.22", "touch_cleanup", "cleanup")])
        self.assertEqual(1, success_map[(CLIENT["installId"], "1.2.22", "geo_publish", "geo_publish")])
        scenarios = {(row["installId"], row["module"], row["scenario"]): row for row in health_after["scenarioHealth"]}
        self.assertEqual(1, scenarios[(CLIENT["installId"], "touch_cleanup", "cleanup_symbol_confirm")]["succeeded"])
        self.assertEqual(1, scenarios[(CLIENT["installId"], "touch_cleanup", "cleanup_symbol_confirm")]["completeBatches"])
        with self.assertRaises(urllib.error.HTTPError) as caught:
            urllib.request.urlopen(self.origin + "/api/health")
        self.assertEqual(404, caught.exception.code)

    @unittest.skipUnless(shutil.which("node"), "Node.js is needed for the desktop-to-daily-report integration")
    def test_touch_send_pause_summary_survives_retry_and_log_pruning(self):
        repo = Path(__file__).resolve().parents[2]
        client = {**CLIENT, "version": "1.4.4"}
        serialized = subprocess.check_output(["node", "-e", """
            const fs = require("node:fs"), assert = require("node:assert/strict");
            const { configureDiagnostics } = require("./desktop/src/main/diagnostics.cjs");
            const { createTouchWorkflow } = require("./desktop/src/main/touch-workflow.cjs");
            const { reportEntry } = require("./desktop/src/shared/cloud-report.cjs");
            const root = process.argv[1];
            const client = JSON.parse(fs.readFileSync(0, "utf8"));
            const contacts = [1, 2, 3, 4].map(n => ({ id: "receipt-test-"+n, name: "private-contact-"+n,
              wechatId: "wxid_contact_"+n, wechatAccountId: "test-account" }));
            const result = { reports: [] };
            configureDiagnostics({ rootDir: root }).subscribe(entry => {
              if (entry.event === "send_point.batch_summary") result.reports.push({ ...client, entries: [reportEntry(entry, client)] });
              if (entry.event === "wechat_window_paused") result.block = { ...entry, details: entry.details };
            });
            let clock = Date.now(), mode = "ok";
            const workflow = createTouchWorkflow({ dataDir: root, appVersion: client.version, random: () => 0,
              now: () => new Date(clock), readContacts: () => contacts,
              coordinator: { acquire: () => ({ ok: true, lock: { owner: "test" } }), release() {} },
              execute: async ({ requireVisibleSendPoint }) => {
                assert.equal(requireVisibleSendPoint, true);
                if (mode === "ok") return { ok: true, send_point_checked: true, state: { real_send_status: "sent_verified" } };
                if (mode === "unknown") return { ok: false, send_attempted: true, blocked_reason: "message_bubble_not_verified" };
                return { ok: false, send_attempted: false, blocked_reason: "wechat_send_point_obscured",
                  rule_id: "wx1-r049", frame_code: "20261205T112414077-4524-0005-failure.wx1-r049.jpg" };
              }
            });
            const task = { id: "touch-proof", payload: workflow.prepareWorkflowTask({
              script: "private-message", contactIds: contacts.map(item => item.id)
            }) };
            async function step() {
              clock += 60 * 60 * 1000;
              return workflow.runWorkflowStep(task, { isEnabled: () => true });
            }
            (async () => {
              assert.equal((await step()).progress.verifiedSent, 1);
              mode = "blocked";
              assert.equal((await step()).waitingReason, "wechat_send_point_obscured_wait");
              assert.equal((await step()).status, "needs_attention");
              assert.equal(workflow.diagnosticSnapshot(task.id).current_index, 1);
              mode = "ok"; await step();
              mode = "unknown"; await step();
              mode = "ok";
              const completed = await step();
              assert.equal(completed.status, "completed");
              assert.equal(completed.progress.verifiedSent, 3);
              process.stdout.write(JSON.stringify(result));
            })().catch(error => { console.error(error); process.exitCode = 1; });
        """, self.directory.name], cwd=repo, input=json.dumps(client).encode("utf-8"))
        result = json.loads(serialized)
        paused, completed = result["reports"]
        self.assertNotIn(b"private-contact", serialized)
        self.assertNotIn(b"private-message", serialized)
        self.assertEqual(paused["entries"][0]["traceId"], completed["entries"][0]["traceId"])
        self.assertEqual({
            "complete": True, "verified_count": 3, "pass_count": 2,
            "recurrence_count": 1, "partial_count": 0, "unknown_count": 1, "revision": 2,
        }, completed["entries"][0]["details"])

        # Delayed and duplicate snapshots must never restore the older paused totals.
        for report in (completed, paused, completed):
            self.assertEqual({"accepted": [report["entries"][0]["id"]]}, self.post("/v1/reports", report))
        # An existing cleanup batch surviving the old deployment is migrated before pruning.
        old_details = {"complete": True, "confirm_pass_count": 1, "confirm_recurrence_count": 0,
                       "confirm_inconclusive_count": 0, "confirm_delete_unknown_count": 0}
        old_envelope = {**CLIENT, "entries": [{"event": "contact_cleanup.symbol_confirm", "details": old_details}]}
        with self.store.connect() as db:
            db.execute("INSERT INTO reports VALUES (?,?,?,?,?,?,?,?,?,?)", (
                "legacy-cleanup", int(time.time())-100, CLIENT["installId"], CLIENT["version"], "test",
                "wechat_workflow", "ok", "info", "legacy-cleanup", json.dumps(old_envelope)))
            db.execute("""
                WITH RECURSIVE detail(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM detail WHERE n<50001)
                INSERT INTO reports(id, received, body) SELECT 'detail_' || n, ?, '{}' FROM detail
            """, (int(time.time()),))
        Store(self.directory.name).prune()
        health = self.get("/api/health")
        self.assertEqual(1, health["cleanupConfirm"][0]["passes"])
        self.assertEqual([{"installId": client["installId"], "channel": client["channel"], "version": client["version"],
                           "receivedBatches": 1, "completeBatches": 1, "verified": 3, "passes": 2,
                           "recurrences": 1, "partial": 0, "unknown": 1}], health["touchSend"])
        block = result["block"]
        frame = block["details"]["frame_code"]
        self.post("/v1/capsules", {"client": client, "capsule": capsule(
            module="active_touch", event=block["event"], code=block["code"], traceId=block["trace_id"], details=block["details"])})
        jpg = b"\xff\xd8\xfffixture"
        with mock.patch.object(capsules, "MAX_ATTACHMENTS_PER_CAPSULE", 1):
            for name in ("old.jpg", frame):
                self.post("/v1/capsules/attachments", {"client": client, "capsuleId": CAPSULE_ID, "name": name,
                    "data": base64.b64encode(jpg).decode()})
        detail = self.get(f"/api/capsules/{CAPSULE_ID}")
        self.assertCountEqual(["old.jpg", frame], detail["attachments"])
        self.assertEqual(jpg, self.get(f"/api/capsules/{CAPSULE_ID}/attachments/{frame}", raw=True))
        report = subprocess.check_output(["node", "-e", """
            const { report } = require("./desktop/scripts/issues-pull.cjs");
            const input = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
            process.stdout.write(report([], [], { touchSend: input.rows, cleanupCapsules: [input.detail] }));
        """], cwd=repo, input=json.dumps({"rows": health["touchSend"], "detail": detail}).encode("utf-8")).decode("utf-8")
        self.assertIn("\u6536\u5230 1 \u6279\u3001\u5b8c\u6574\u7ed3\u675f 1 \u6279\u3001\u6709\u6548\u6837\u672c 3", report)
        self.assertIn("\u5df2\u6838\u9a8c\u89e6\u8fbe 3\u3001\u590d\u9a8c\u901a\u8fc7 2\u3001\u906e\u6321\u62e6\u505c 1\u3001\u90e8\u5206\u53d1\u9001 0\u3001\u7ed3\u679c\u4e0d\u660e 1", report)
        self.assertIn(f"\u5199\u8349\u7a3f\u524d\uff0c\u89c4\u5219 wx1-r049\uff0c\u6279\u6b21 {completed['entries'][0]['traceId']}", report)
        self.assertIn(f"(capsules/{CAPSULE_ID}/attachments/{frame})", report)
        zero = {**completed, "entries": [{**completed["entries"][0], "id": "f"*64,
            "traceId": "bcbcbcbc-1234-4234-9234-123456789012",
            "details": {**dict.fromkeys(("verified_count", "pass_count", "recurrence_count", "partial_count", "unknown_count"), 0),
                "revision": 1, "complete": True}}]}
        self.post("/v1/reports", zero)
        after_zero = self.get("/api/health")["touchSend"][0]
        self.assertEqual({**health["touchSend"][0], "receivedBatches": 2, "completeBatches": 2}, after_zero)

    def test_cleanup_confirmation_from_client_report_to_daily_report(self):
        repo = Path(__file__).resolve().parents[2]
        batches = [
            (CLIENT, True, 2, 0, 0, 1),
            (CLIENT, True, 3, 0, 0, 0),
            (OTHER, True, 0, 1, 0, 0),
            ({**CLIENT, "version": "1.2.23"}, True, 0, 0, 0, 0),
            ({**CLIENT, "version": "1.2.23"}, False, 5, 0, 1, 0, 2),
            ({**CLIENT, "version": "1.2.24"}, True, 2, 0, 0, 2, 1, [0, 1, 0, 0]),
            ({**CLIENT, "version": "1.2.24"}, True, 3, 0, 0, 3, 0, [0, 0, 1, 1]),
        ]
        serialized = subprocess.check_output(["node", "-e", """
            const fs = require("node:fs");
            const { randomUUID } = require("node:crypto");
            const { createDiagnosticLogger } = require("./desktop/src/main/diagnostics.cjs");
            const { reportEntry } = require("./desktop/src/shared/cloud-report.cjs");
            const batches = JSON.parse(fs.readFileSync(0, "utf8"));
            const logger = createDiagnosticLogger({ rootDir: process.argv[1] });
            let client;
            const envelopes = [];
            logger.subscribe(entry => envelopes.push({ ...client, entries: [reportEntry(entry, client)] }));
            for (const [identity, complete, pass, recurred, inconclusive, unknown, manual, long] of batches) {
              client = identity;
              logger.event("wechat_workflow", "contact_cleanup.symbol_confirm", {
                complete, confirm_pass_count: pass, confirm_recurrence_count: recurred,
                confirm_inconclusive_count: inconclusive, confirm_delete_unknown_count: unknown,
                ...(manual === undefined ? {} : { confirm_manual_count: manual }), name: "private-contact",
                ...(long ? { long_pass_count: long[0], long_recurrence_count: long[1], long_inconclusive_count: long[2], long_delete_unknown_count: long[3] } : {})
              }, { trace: true, traceId: randomUUID(), level: "info", code: "ok" });
            }
            process.stdout.write(JSON.stringify(envelopes));
        """, self.directory.name], cwd=repo, input=json.dumps(batches).encode("utf-8"))
        reports = json.loads(serialized)
        self.assertEqual(len(batches), len(reports))
        self.assertNotIn(b"private-contact", serialized)
        for report in [*reports[:3], reports[0]]:
            self.assertEqual({"accepted": [report["entries"][0]["id"]]}, self.post("/v1/reports", report))

        def daily_report():
            return subprocess.check_output(["node", "-e", """
                const fs = require("node:fs");
                const { execFileSync } = require("node:child_process");
                const { COLLECTOR, collectorReader, pull } = require("./desktop/scripts/issues-pull.cjs");
                const [out, python, origin] = process.argv.slice(1);
                const collect = async (state) => {
                  const reader = collectorReader();
                  reader.push(execFileSync(python, ["-c", COLLECTOR.replace("http://127.0.0.1:8081", origin)],
                    { input: JSON.stringify(state), env: { ...process.env, PYTHONUTF8: "1" } }));
                  return reader.result();
                };
                pull({ out, collect })
                  .then(() => process.stdout.write(fs.readFileSync(require("node:path").join(out, "report.md"))))
                  .catch(error => { console.error(error); process.exitCode = 1; });
            """, str(Path(self.directory.name) / "daily"), sys.executable, self.admin_origin], cwd=repo).decode("utf-8")

        first = daily_report()
        self.assertIn(f'{CLIENT["installId"]}（test · 1.2.22） 待复验。收到 2 批、完整结束 2 批、有效样本 5', first)
        self.assertIn("旧版通过仅记录确认框识别", first)
        self.assertIn("纯符号昵称需人工确认：暂无统计", first)
        self.assertIn(f'{OTHER["installId"]}（test · 1.2.22） 已复发（程序观测）', first)
        for report in reports[3:5]:
            self.post("/v1/reports", report)
        current = daily_report()
        self.assertIn(f'{CLIENT["installId"]}（test · 1.2.23） 待复验。收到 2 批、完整结束 1 批、有效样本 5', current)
        self.assertIn("完整批次通过 0（0 批）", current)
        self.assertIn("纯符号昵称需人工确认 2", current)
        self.assertNotIn(f'{CLIENT["installId"]}（test · 1.2.22） 已验证', current)
        for report in reports[5:]:
            self.post("/v1/reports", report)
        batch = reports[5]["entries"][0]["traceId"]
        client = {**CLIENT, "version": "1.2.24"}
        frame = "20261205t112414077-4524-0005-cleanup.stop.jpg"
        self.post("/v1/capsules", {"client": client, "capsule": capsule(module="wechat_workflow", event="contact_cleanup.person_failed",
                  code="confirm_dialog_not_shown", traceId=batch, details={"stage": "confirm", "confirm_kind": "long", "frame_code": frame})})
        self.assertIn("暂缺该次截图", daily_report())
        jpg = b"\xff\xd8\xfffixture"
        self.post("/v1/capsules/attachments", {"client": client, "capsuleId": CAPSULE_ID, "name": frame, "data": base64.b64encode(jpg).decode()})
        current = daily_report()
        symbol, long = current.split("### 长备注换行确认框", 1)
        self.assertIn(f'{CLIENT["installId"]}（test · 1.2.24） 确认框已验证', symbol)
        self.assertIn("删除结果不明 5", symbol)
        self.assertIn(f'{CLIENT["installId"]}（test · 1.2.24） 已复发（程序观测）', long)
        self.assertIn(f"步骤 `confirm`，原因 `confirm_dialog_not_shown`，批次 `{batch}`", long)
        self.assertIn(f"[对应截图](capsules/{CAPSULE_ID}/attachments/{frame})", long)
        report_dir = Path(self.directory.name) / "daily"
        self.assertEqual(jpg, (report_dir / "capsules" / CAPSULE_ID / "attachments" / frame).read_bytes())
        archived = next((report_dir / "reports").glob("*.md")).read_text(encoding="utf-8")
        self.assertIn(f"[对应截图](../capsules/{CAPSULE_ID}/attachments/{frame})", archived)

    def test_feedback_carries_capsule_ids_without_changing_old_retries(self):
        base = {"schema": 2, "id": "12345678-1234-1234-1234-123456789011", "receiptToken": "1" * 64, "text": "还是卡在60%",
                "category": "problem", "createdAt": "2026-10-29T10:00:00.000Z", "client": CLIENT, "visibility": "private",
                "context": {"module": "content_engine", "taskId": "batch_9"}, "diagnostics": []}
        old, _ = validate_feedback(base, validate_report, safe_token)
        self.assertNotIn("capsules", old["context"], "feedback sent before capsules hashes exactly as before")
        self.assertNotIn("page", old["context"], "feedback without a page hashes exactly as before")
        paged, _ = validate_feedback({**base, "context": {**base["context"], "page": "ai-video"}}, validate_report, safe_token)
        self.assertEqual("ai-video", paged["context"]["page"], "the page the 吐槽 button was pressed on is kept")
        bound, _ = validate_feedback({**base, "context": {**base["context"], "capsules": [CAPSULE_ID, CAPSULE_ID]}}, validate_report, safe_token)
        self.assertEqual([CAPSULE_ID], bound["context"]["capsules"])
        for invalid in ([], ["x"], [CAPSULE_ID] * 6, "x"):
            with self.assertRaises(ValueError):
                validate_feedback({**base, "context": {**base["context"], "capsules": invalid}}, validate_report, safe_token)


if __name__ == "__main__":
    unittest.main()
