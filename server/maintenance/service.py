"""Small test maintenance service. Public HTTPS, administrator UI via SSH tunnel only."""
import argparse
import collections
from contextlib import contextmanager
import hashlib
import json
import os
import re
import sqlite3
import ssl
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit, parse_qs
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener
import urllib.request
from feedback import FeedbackStoreMixin, FeedbackConflict, FeedbackUnauthorized, NicknameTaken, validate_feedback, STATES, MAX_FEEDBACK_IMAGE_BYTES
from capsules import CapsuleStoreMixin, validate_capsule, MAX_CAPSULE_BYTES, MAX_EVIDENCE_BYTES, MAX_ATTACHMENT_BYTES
from materials import MaterialsStore, MAX_FILE
from tutorials import TutorialsStore, serve_file as serve_tutorial_file
from legacy_releases import LegacyReleaseRouter
import mobile_releases

TOKEN = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}\Z")
HEX = re.compile(r"[a-f0-9]{64}\Z")
UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\Z")
VERSION = re.compile(r"(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}\Z")
TOUCH_SEND_EVENT = "send_point.batch_summary"
TOUCH_SEND_COUNTS = ("verified_count", "pass_count", "recurrence_count", "partial_count", "unknown_count", "revision")
CLEANUP_CONFIRM_EVENT = "contact_cleanup.symbol_confirm"
CLEANUP_CONFIRM_COUNTS = ("confirm_pass_count", "confirm_recurrence_count", "confirm_inconclusive_count", "confirm_delete_unknown_count")
CLEANUP_LONG_COUNTS = ("long_pass_count", "long_recurrence_count", "long_inconclusive_count", "long_delete_unknown_count")
APP_IDS = {"test": "com.aihuoke.desktop.test", "beta": "com.aihuoke.desktop.test", "delivery": "com.aihuoke.desktop", "smoke": "com.aihuoke.maintenance.smoke"}
WINDOW_STAGES = ("bootstrap", "compile", "process", "enumerate", "select", "shell", "recover", "selected", "restore", "focus", "verify", "complete")
MOMENTS_STAGES = ("bootstrap", "window_identity", "moments_entry", "discover_entry", "first_capture", "first_surface", "first_candidates", "stability_wait", "second_capture", "second_surface", "second_candidates", "complete")
# A measurement is a whole number named by its unit: a new one needs no entry here or in the client
# (desktop/src/shared/cloud-report.cjs, same rule). Only text fields are listed one by one.
MEASUREMENT = re.compile(r"(?:[a-z][a-z0-9_]{0,58}_(?:mb|ms|count|bytes|percent)|backups_(?:before|after)|s_[a-z0-9_]{1,40})")
MOMENTS_METRICS = ("moments_elapsed_ms", "moments_timeout_ms", "moments_discover_scan_ms", "moments_discover_candidate_count", "moments_discover_match_count") + tuple(f"moments_{stage}_ms" for stage in MOMENTS_STAGES)
WINDOW_METRICS = ("elapsed_ms", "total_ms", "timeout_ms", "process_count", "native_count", "candidate_count", "main_count", "render_count", "hidden_count", "minimized_count", "rejected_layout_count", "recovery_candidate_count", "recovery_main_count", "obstacle_width", "obstacle_height") + tuple(f"{stage}_ms" for stage in WINDOW_STAGES)
INPUT_PHASES = ("preflight", "prepare_wechat_window", "click_search_result", "before_search_result_click",
                "search_quiet_check", "search_focus", "search_select_all", "search_query_input",
                "search_observation", "before_search_result_press", "search_landing", "search_result_enter", "pre_input", "after_input_click",
                "typing", "after_paste", "copy_probe")
INPUT_METRICS = ("expected_input_tick", "current_input_tick", "required_idle_ms", "observed_idle_ms",
                 "expected_hWnd", "foreground_hWnd")
PROVIDER_GATEWAY_PREFIX = "/v1/provider-gateway"
# Customer accounts are managed by the gateway on loopback; only this admin server forwards to it.
ACCOUNTS_ADMIN_ROUTE = re.compile(r"/api/accounts(?:/(\d{1,9})/(reset-password|status|sign-out|recharge|billing-access|multi-device|device-sign-out|expires|admin))?")
ACCOUNTS_BILLING_ROUTE = re.compile(r"/api/accounts/\d{1,9}/billing")
PROVIDER_GATEWAY_ORIGIN = "http://127.0.0.1:8444"
PROVIDER_GATEWAY_MAX_REQUEST_BYTES = 32 * 1024 * 1024
PROVIDER_GATEWAY_MAX_RESPONSE_BYTES = 96 * 1024 * 1024


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


PROVIDER_GATEWAY_OPENER = build_opener(_NoRedirect())

def safe_token(value):
    return value if isinstance(value, str) and TOKEN.fullmatch(value) and not re.search(r"sk-|ak-|ltai", value, re.I) else ""

def validate_report(body):
    if not isinstance(body, dict) or body.get("schema") != 1:
        raise ValueError("schema")
    channel = body.get("channel")
    if channel not in APP_IDS or body.get("appId") != APP_IDS[channel]:
        raise ValueError("app")
    if not UUID.fullmatch(str(body.get("installId", ""))) or not VERSION.fullmatch(str(body.get("version", ""))):
        raise ValueError("identity")
    if body.get("platform") != "win32" or body.get("arch") != "x64":
        raise ValueError("platform")
    entries = body.get("entries")
    if not isinstance(entries, list) or not 1 <= len(entries) <= 20:
        raise ValueError("entries")
    clean = {key: body[key] for key in ("schema", "appId", "channel", "installId", "version", "platform", "arch")}
    clean.update(buildId=safe_token(body.get("buildId")), osRelease=safe_token(body.get("osRelease")))
    clean["entries"] = []
    for entry in entries:
        if not isinstance(entry, dict) or not HEX.fullmatch(str(entry.get("id", ""))):
            raise ValueError("entry")
        if entry.get("level") not in ("info", "warn", "error", "fatal"):
            raise ValueError("level")
        if not safe_token(entry.get("module")) or not safe_token(entry.get("event")):
            raise ValueError("event")
        ts = entry.get("ts", "")
        if not isinstance(ts, str) or not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", ts):
            raise ValueError("time")
        row = {"id": entry["id"], "ts": ts, "level": entry["level"]}
        row.update({key: safe_token(entry.get(key)) for key in ("module", "event", "code", "phase")})
        row["traceId"] = entry.get("traceId") if UUID.fullmatch(str(entry.get("traceId", ""))) else ""
        duration = entry.get("durationMs", 0)
        row["durationMs"] = duration if type(duration) is int and 0 <= duration <= 86400000 else 0
        row["details"] = {}
        details = entry.get("details", {})
        if row["module"] == "wechat_workflow" and row["event"] == CLEANUP_CONFIRM_EVENT:
            if isinstance(details, dict) and type(details.get("complete")) is bool and all(
                type(details.get(key)) is int and 0 <= details[key] <= 1000000 for key in CLEANUP_CONFIRM_COUNTS
            ):
                row["details"] = {key: details[key] for key in ("complete", *CLEANUP_CONFIRM_COUNTS)}
                for key in ("confirm_manual_count", "confirm_visual_count"):
                    if type(details.get(key)) is int and 0 <= details[key] <= 1000000:
                        row["details"][key] = details[key]
                if all(type(details.get(key)) is int and 0 <= details[key] <= 1000000 for key in CLEANUP_LONG_COUNTS):
                    row["details"].update({key: details[key] for key in CLEANUP_LONG_COUNTS})
            clean["entries"].append(row)
            continue
        if row["module"] == "active_touch" and row["event"] == TOUCH_SEND_EVENT:
            if (row["traceId"] and isinstance(details, dict) and type(details.get("complete")) is bool
                    and all(type(details.get(key)) is int and 0 <= details[key] <= 1000000 for key in TOUCH_SEND_COUNTS)
                    and details["revision"] >= 1 and details["pass_count"] <= details["verified_count"]):
                row["details"] = {key: details[key] for key in ("complete", *TOUCH_SEND_COUNTS)}
            clean["entries"].append(row)
            continue
        if isinstance(details, dict):
            if type(details.get("ocr_ok")) is bool:
                row["details"]["ocr_ok"] = details["ocr_ok"]
            if type(details.get("visual_candidate_count")) is int and 0 <= details["visual_candidate_count"] <= 86400000:
                row["details"]["visual_candidate_count"] = details["visual_candidate_count"]
            for key in ("rule_id", "evidence_id", "capture_status", "redaction_mode", "context_exception_type", "context_exception_code", "capture_exception_type", "capture_failure_code", "input_read_exception_type", "input_read_exception_id", "input_read_exception_hresult", "input_read_exception_category", "decision_scope"):
                if safe_token(details.get(key)):
                    row["details"][key] = details[key]
            if details.get("input_phase") in INPUT_PHASES:
                row["details"]["input_phase"] = details["input_phase"]
            # Window metadata is never a title, path, or a free-form description.
            for key in ("foreground_process", "foreground_class", "hit_process", "hit_class"):
                value = safe_token(details.get(key))
                if value and len(value) <= 64 and not value.isdigit() and not re.search(r"wxid|ghp_|token|secret|password|\d{7,}|[a-f0-9]{16,}", value, re.I):
                    row["details"][key] = value
            for key in ("foreground_external", "hit_external"):
                if type(details.get(key)) is bool:
                    row["details"][key] = details[key]
            if details.get("search_mode") in ("uia_value", "unicode", "keyboard"):
                row["details"]["search_mode"] = details["search_mode"]
            for key in INPUT_METRICS:
                if type(details.get(key)) is int and 0 <= details[key] <= 9007199254740991:
                    row["details"][key] = details[key]
            for key in ("receipt_stage", "receipt_code", "receipt_draft_read_stage", "state", "status", "phase", "reason_code", "error_code", "stage", "wx_hook_stage", "wx_hook_error_code", "blocked_reason", "action", "task_kind", "scenario", "outcome", "reason", "send_status", "verification_mode", "input_read_reason", "exception_code", "wechat_version", "parent_trace_code", "service_kind", "rollback_code", "failure_code"):
                if safe_token(details.get(key)):
                    row["details"][key] = details[key]
            for key in ("receipt_conversation_verified", "receipt_draft_read_ok", "receipt_draft_consumed", "receipt_input_lease_valid", "receipt_bubble_verified", "helper_configured", "wechat_exe_configured", "wechat_root_configured", "ok", "send_attempted", "send_clicked", "exact_match", "outgoing", "is_latest", "is_new", "same_window", "input_cleared", "before_exact", "input_read_ok", "input_empty", "session_verified", "composer_verified", "input_verified", "restart_requested", "had_running_process", "stop_verified", "launch_deferred", "handled", "busy", "reply_enabled", "window_recovery_attempted", "window_recovery_succeeded"):
                if type(details.get(key)) is bool:
                    row["details"][key] = details[key]
            if "send_attempted" in details and details["send_attempted"] is None:
                row["details"]["send_attempted"] = None
            for key in ("elapsed_ms", "duration_ms", "current_index", "done", "total", "pending_count", "process_count", "dpi", "window_width", "window_height", "candidate_count", "outgoing_exact_count", "previous_exact_count", "new_outgoing_exact_count", "receipt_verification_attempts"):
                if type(details.get(key)) is int and 0 <= details[key] <= 86400000:
                    row["details"][key] = details[key]
            # Maintenance only: other modules (WeChat among them) keep their fields listed one by one.
            for key, value in (details.items() if entry.get("module") == "maintenance" else ()):
                if key not in row["details"] and MEASUREMENT.fullmatch(str(key)) and type(value) is int and 0 <= value <= 100000000:
                    row["details"][key] = value
            if type(details.get("complete")) is bool:
                row["details"]["complete"] = details["complete"]
            if details.get("window_stage") in WINDOW_STAGES:
                row["details"]["window_stage"] = details["window_stage"]
            if details.get("moments_stage") in MOMENTS_STAGES:
                row["details"]["moments_stage"] = details["moments_stage"]
            for key in MOMENTS_METRICS + ("scan_ms", "capture_attempts", "verification_attempts", "verification_elapsed_ms", "verification_capture_ms", "verification_ocr_ms", "verification_candidates_ms", "verification_feed_ocr_ms", "verification_post_count", "verification_text_length"):
                if type(details.get(key)) is int and 0 <= details[key] <= 86400000:
                    row["details"][key] = details[key]
            for key in ("last_verification_reason", "capture_mode", "scan_mode", "trigger_code"):
                if safe_token(details.get(key)):
                    row["details"][key] = details[key]
            if type(details.get("verification_anchor_present")) is bool:
                row["details"]["verification_anchor_present"] = details["verification_anchor_present"]
            if details.get("header_state") in ("matched", "unresolved", "different"):
                row["details"]["header_state"] = details["header_state"]
            if type(details.get("header_candidate_count")) is int and 0 <= details["header_candidate_count"] <= 1000:
                row["details"]["header_candidate_count"] = details["header_candidate_count"]
            for key in ("header_recovery_attempted", "header_recovery_ok"):
                if type(details.get(key)) is bool:
                    row["details"][key] = details[key]
            if details.get("window_detection_mode") in ("exact_hwnd", "render_child", "native_main", "shell_navigation"):
                row["details"]["window_detection_mode"] = details["window_detection_mode"]
            if safe_token(details.get("window_class_code")):
                row["details"]["window_class_code"] = details["window_class_code"]
            if details.get("window_obstacle_kind") in ("moments", "wechat", "empty", "other"):
                row["details"]["window_obstacle_kind"] = details["window_obstacle_kind"]
            for suffix in WINDOW_METRICS:
                key = f"window_{suffix}"
                if type(details.get(key)) is int and 0 <= details[key] <= 86400000:
                    row["details"][key] = details[key]
        clean["entries"].append(row)
    return clean

class Store(FeedbackStoreMixin, CapsuleStoreMixin):
    def __init__(self, root):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)
        self.database = self.root / "reports.sqlite3"
        with self.connect() as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS reports (
                    id TEXT PRIMARY KEY, received INTEGER, install_id TEXT, version TEXT,
                    channel TEXT, module TEXT, code TEXT, level TEXT, issue TEXT, body TEXT);
                CREATE INDEX IF NOT EXISTS reports_received ON reports(received);
                CREATE INDEX IF NOT EXISTS reports_issue ON reports(issue);
                CREATE TABLE IF NOT EXISTS issues (id TEXT PRIMARY KEY, status TEXT, fixed_version TEXT);
                CREATE TABLE IF NOT EXISTS verification_batches (
                    install_id TEXT NOT NULL, channel TEXT NOT NULL, version TEXT NOT NULL,
                    event TEXT NOT NULL, batch_id TEXT NOT NULL, received INTEGER NOT NULL,
                    revision INTEGER NOT NULL, details TEXT NOT NULL,
                    PRIMARY KEY(install_id, channel, version, event, batch_id));
                CREATE INDEX IF NOT EXISTS verification_batches_received ON verification_batches(received);
                CREATE INDEX IF NOT EXISTS verification_batches_event ON verification_batches(event);
            """)
            # Preserve still-retained cleanup summaries from deployments predating this table.
            db.execute("""
                INSERT OR IGNORE INTO verification_batches
                SELECT install_id, channel, version, ?,
                    COALESCE(NULLIF(json_extract(body, '$.entries[0].traceId'), ''), id),
                    received, 1, json_extract(body, '$.entries[0].details')
                FROM reports WHERE module='wechat_workflow' AND json_extract(body, '$.entries[0].event')=?
                    AND json_type(body, '$.entries[0].details.confirm_pass_count')='integer'
            """, (CLEANUP_CONFIRM_EVENT, CLEANUP_CONFIRM_EVENT))
            self.initialize_feedback(db)
            self.initialize_capsules(db)
    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.database, timeout=10)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()
    def insert(self, report):
        accepted = []
        with self.connect() as db:
            for row in report["entries"]:
                issue = hashlib.sha256(f'{report["channel"]}:{row["module"]}:{row["event"]}:{row["code"]}'.encode()).hexdigest()
                details = row["details"]
                received = int(time.time())
                is_cleanup = row["module"] == "wechat_workflow" and row["event"] == CLEANUP_CONFIRM_EVENT
                is_touch = row["module"] == "active_touch" and row["event"] == TOUCH_SEND_EVENT
                if details and (is_cleanup or is_touch):
                    db.execute("""
                        INSERT INTO verification_batches VALUES (?,?,?,?,?,?,?,?)
                        ON CONFLICT(install_id, channel, version, event, batch_id) DO UPDATE SET
                            received=excluded.received, revision=excluded.revision, details=excluded.details
                        WHERE excluded.revision > verification_batches.revision
                    """, (report["installId"], report["channel"], report["version"], row["event"],
                        row["traceId"] or row["id"], received, details.get("revision", 1), json.dumps(details)))
                    accepted.append(row["id"])
                    continue
                full = {**report, "entries": [row]}
                inserted = db.execute("INSERT OR IGNORE INTO reports VALUES (?,?,?,?,?,?,?,?,?,?)", (
                    row["id"], received, report["installId"], report["version"], report["channel"],
                    row["module"], row["code"], row["level"], issue, json.dumps(full, ensure_ascii=False)))
                # A report from the declared fixed version (or newer) reopens the issue.
                if inserted.rowcount:
                    prior = db.execute("SELECT * FROM issues WHERE id=?", (issue,)).fetchone()
                    if prior and prior["fixed_version"] and tuple(map(int, report["version"].split("."))) >= tuple(map(int, prior["fixed_version"].split("."))):
                        db.execute("UPDATE issues SET status='reopened' WHERE id=?", (issue,))
                accepted.append(row["id"])
        return accepted
    def prune(self):
        with self.connect() as db:
            db.execute("UPDATE feedback SET diagnostics=NULL WHERE diagnostics_expires <= ?", (int(time.time()),))
            cutoff = int(time.time()) - 30 * 86400
            db.execute("DELETE FROM reports WHERE received < ?", (cutoff,))
            db.execute("DELETE FROM verification_batches WHERE received < ?", (cutoff,))
            db.execute("DELETE FROM reports WHERE id IN (SELECT id FROM reports ORDER BY received DESC LIMIT -1 OFFSET 50000)")
            db.execute("DELETE FROM issues WHERE id NOT IN (SELECT DISTINCT issue FROM reports)")
        self.prune_capsules()
    def overview(self):
        with self.connect() as db:
            issues = [dict(row) for row in db.execute("""
                SELECT r.issue AS id, r.channel, r.module, r.code, COUNT(*) AS occurrences,
                  GROUP_CONCAT(DISTINCT r.version) AS versions,
                  COUNT(DISTINCT r.install_id) AS installations, MAX(r.received) AS last_seen,
                  COALESCE(i.status,'open') AS status, COALESCE(i.fixed_version,'') AS fixed_version
                FROM reports r LEFT JOIN issues i ON r.issue=i.id WHERE r.level != 'info'
                GROUP BY r.issue ORDER BY last_seen DESC LIMIT 200
            """)]
            reports = [json.loads(row["body"]) for row in db.execute("SELECT body FROM reports ORDER BY received DESC LIMIT 200")]
            versions = [dict(row) for row in db.execute("SELECT channel,version,COUNT(DISTINCT install_id) AS installations,MAX(received) AS last_seen FROM reports GROUP BY channel,version ORDER BY last_seen DESC")]
        return {"issues": issues, "reports": reports, "versions": versions}
    # Success events: WeChat workflow tasks, content-engine tasks/batches, and unified feature.outcome.
    SUCCESS_EVENTS = (("wechat_workflow", "task.succeeded"), ("content_engine", "task_completed"), ("content_engine", "batch_completed"))
    def task_health(self):
        """Successes per computer, version, module and task kind. Next to the
        failure capsules they show whether a version made a kind of task worse,
        and whether the computers that failed complete it after a fix."""
        condition = " OR ".join("(module=? AND json_extract(body, '$.entries[0].event')=?)" for _ in self.SUCCESS_EVENTS)
        outcome_cond = "(json_extract(body, '$.entries[0].event')='feature.outcome' AND json_extract(body, '$.entries[0].details.outcome')='succeeded')"
        with self.connect() as db:
            successes = [dict(row) for row in db.execute(f"""
                SELECT install_id AS installId, version, module, json_extract(body, '$.entries[0].details.task_kind') AS taskKind,
                  COUNT(*) AS successes, MIN(received) AS firstSeen, MAX(received) AS lastSeen
                FROM reports WHERE {condition} OR {outcome_cond}
                GROUP BY install_id, version, module, taskKind ORDER BY lastSeen DESC LIMIT 5000""",
                [value for pair in self.SUCCESS_EVENTS for value in pair])]
            cleanup_confirm = [dict(row) for row in db.execute("""
                WITH batches AS (
                    SELECT install_id, channel, version, details FROM verification_batches WHERE event=?
                ), observations AS (
                    SELECT *, 'symbol' AS kind, 'confirm' AS prefix, json_type(details, '$.long_pass_count') IS 'integer' AS currentProof
                    FROM batches WHERE json_type(details, '$.confirm_pass_count')='integer'
                    UNION ALL
                    SELECT *, 'long', 'long', 1 FROM batches WHERE json_type(details, '$.long_pass_count')='integer'
                ), counts AS (
                    SELECT *, json_extract(details, '$.complete') AS complete,
                        json_extract(details, '$.' || prefix || '_pass_count') AS passed,
                        json_extract(details, '$.' || prefix || '_recurrence_count') AS recurred,
                        json_extract(details, '$.' || prefix || '_inconclusive_count') AS unsure,
                        json_extract(details, '$.' || prefix || '_delete_unknown_count') AS unknown
                    FROM observations
                )
                SELECT install_id AS installId, channel, version, kind, currentProof,
                    COUNT(*) AS receivedBatches, SUM(complete) AS completeBatches, SUM(passed + recurred) AS validSamples,
                    SUM(CASE WHEN complete THEN passed ELSE 0 END) AS passes,
                    SUM(CASE WHEN complete AND passed > 0 THEN 1 ELSE 0 END) AS passBatches,
                    SUM(recurred) AS recurrences, SUM(unsure) AS inconclusive, SUM(unknown) AS deleteUnknown,
                    SUM(CASE WHEN complete THEN json_extract(details, '$.confirm_visual_count') ELSE 0 END) AS visualChecks,
                    SUM(CASE WHEN kind='symbol' THEN json_extract(details, '$.confirm_manual_count') END) AS manual
                FROM counts GROUP BY install_id, channel, version, kind, currentProof
                """, (CLEANUP_CONFIRM_EVENT,))]
            touch_send = [dict(row) for row in db.execute("""
                SELECT install_id AS installId, channel, version,
                    COUNT(*) AS receivedBatches, SUM(json_extract(details, '$.complete')) AS completeBatches,
                    SUM(json_extract(details, '$.verified_count')) AS verified,
                    SUM(json_extract(details, '$.pass_count')) AS passes,
                    SUM(json_extract(details, '$.recurrence_count')) AS recurrences,
                    SUM(json_extract(details, '$.partial_count')) AS partial,
                    SUM(json_extract(details, '$.unknown_count')) AS unknown
                FROM verification_batches WHERE event=? GROUP BY install_id, channel, version
            """, (TOUCH_SEND_EVENT,))]
            scenario_health = [dict(row) for row in db.execute("""
                SELECT install_id AS installId, channel, version, module,
                    json_extract(body, '$.entries[0].details.scenario') AS scenario,
                    COUNT(*) AS batches,
                    SUM(CASE WHEN json_extract(body, '$.entries[0].details.complete') THEN 1 ELSE 0 END) AS completeBatches,
                    SUM(CASE WHEN json_extract(body, '$.entries[0].details.outcome')='succeeded' THEN 1 ELSE 0 END) AS succeeded,
                    SUM(CASE WHEN json_extract(body, '$.entries[0].details.outcome')='failed' THEN 1 ELSE 0 END) AS failed,
                    SUM(CASE WHEN json_extract(body, '$.entries[0].details.outcome')='unknown' THEN 1 ELSE 0 END) AS unknown,
                    SUM(CASE WHEN json_extract(body, '$.entries[0].details.outcome')='degraded' THEN 1 ELSE 0 END) AS degraded
                FROM reports
                WHERE json_extract(body, '$.entries[0].event')='feature.outcome'
                  AND json_type(body, '$.entries[0].details.scenario')='text'
                  AND json_extract(body, '$.entries[0].details.scenario') != ''
                GROUP BY install_id, channel, version, module, scenario
                ORDER BY MAX(received) DESC LIMIT 2000
                """)]
        return {"successes": successes, "cleanupConfirm": cleanup_confirm, "touchSend": touch_send, "scenarioHealth": scenario_health}

# When every worker is busy the server answers this itself, before reading anything (user 2026-11-09).
_BUSY_BODY = b'{"error":"server_busy"}'
BUSY_REPLY = (b"HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\n"
              b"X-Xiaoxi-Error-Origin: gateway_transport\r\nX-Xiaoxi-Request-Not-Sent: 1\r\nRetry-After: 3\r\n"
              b"Connection: close\r\nContent-Length: " + str(len(_BUSY_BODY)).encode() + b"\r\n\r\n" + _BUSY_BODY)
# Requests passed on to the provider gateway: a detail-image task alone polls several times a minute.
GATEWAY_RATE_LIMITS = (1200, 240)
# One office often shares one public address (field 2026-11-19: the computers behind one address
# were refused at 60 a minute, so 吐槽中心 showed no public feedback). Per address 300 a minute.
DEFAULT_RATE_LIMITS = (1500, 300)
# Reading the public feedback list has its own allowance, so uploads never crowd it out.
PUBLIC_FEEDBACK_RATE_LIMITS = (600, 120)
PUBLIC_IMAGE_RATE_LIMITS = (1800, 600)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    def __init__(self, address, handler, store, admin=False):
        super().__init__(address, handler)
        self.store, self.admin = store, admin
        self.release_router = LegacyReleaseRouter(store.root, APP_IDS) if store is not None else None
        self.materials = MaterialsStore(store.root) if store is not None else None
        self.tutorials = TutorialsStore(store.root) if store is not None else None
        self.slots = threading.BoundedSemaphore(64)
        self.refusals = threading.BoundedSemaphore(64)
        self.rate_lock = threading.Lock()
        self.rates = collections.OrderedDict()
    def server_close(self):
        super().server_close()
        if self.materials is not None:
            self.materials.db.close()
        if self.tutorials is not None:
            self.tutorials.db.close()
    def process_request(self, request, address):
        if not self.slots.acquire(False):
            if self.refusals.acquire(False):
                threading.Thread(target=self._refuse_busy, args=(request,), daemon=True).start()
            else:
                request.close()
            return
        try:
            super().process_request(request, address)
        except Exception:
            self.slots.release()
            raise
    def _refuse_busy(self, request):
        """Say "busy, not sent" instead of dropping the connection (customer PC 2026-11-09: a silent
        drop left a paid image request looking unknown). Nothing of the request has been read."""
        try:
            request.settimeout(5)
            if hasattr(request, "do_handshake"):
                request.do_handshake()
            request.sendall(BUSY_REPLY)
            request.shutdown(socket.SHUT_WR)
            # Take in what the caller still sends, so closing does not reset the reply away.
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline and request.recv(65536):
                pass
        except (OSError, ValueError):
            pass
        finally:
            try:
                request.close()
            except OSError:
                pass
            self.refusals.release()
    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.slots.release()
    def rate_limit(self, address, limits=DEFAULT_RATE_LIMITS, bucket=""):
        minute = int(time.time() / 60)
        retry_after = max(1, int((minute + 1) * 60 - time.time()))
        with self.rate_lock:
            pairs = (("global" + bucket, limits[0]), (address + bucket, limits[1]))
            for key, limit in pairs:
                stamp, count = self.rates.get(key, (minute, 0))
                if stamp == minute and count >= limit:
                    return {"allowed": False, "scope": key.removesuffix(bucket) if bucket else key, "retry_after": retry_after}
            for key, _limit in pairs:
                stamp, count = self.rates.get(key, (minute, 0))
                self.rates[key] = (minute, count + 1 if stamp == minute else 1)
                self.rates.move_to_end(key)
            while len(self.rates) > 2048:
                self.rates.popitem(last=False)
        return {"allowed": True, "scope": "", "retry_after": None}

    def allowed(self, address):
        return self.rate_limit(address)["allowed"]

class Handler(BaseHTTPRequestHandler):
    server_version = "Maintenance/1"
    def setup(self):
        super().setup()
        self.connection.settimeout(20)
    def log_message(self, *_args):
        pass  # Do not persist client IP, raw URLs, request bodies or credentials.
    def reply(self, status, value, headers=None):
        data = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for name, header_value in (headers or {}).items():
            if (
                name in {"X-Xiaoxi-Error-Origin", "Retry-After"}
                and isinstance(header_value, str)
                and len(header_value) <= 512
                and all(0x20 <= ord(char) <= 0x7e for char in header_value)
            ):
                self.send_header(name, header_value)
        self.end_headers()
        self.wfile.write(data)
    def body(self, max_bytes=65536):
        length = int(self.headers.get("Content-Length", "0"))
        if not 0 < length <= max_bytes or self.headers.get("Content-Type") != "application/json":
            raise ValueError("body")
        data = self.rfile.read(length)
        if len(data) != length:
            raise ValueError("incomplete")
        return json.loads(data)

    def accounts_admin(self, method, route):
        token = os.environ.get("XIAOXI_GATEWAY_ACCOUNTS_ADMIN_TOKEN", "").strip()
        if not token:
            return self.reply(503, {"error": "accounts_admin_unconfigured"})
        body = json.dumps(self.body()).encode("utf-8") if method == "POST" else None
        target = PROVIDER_GATEWAY_ORIGIN + "/v1/accounts-admin" + route.removeprefix("/api")
        request = Request(target, data=body, method=method, headers={"X-Xiaoxi-Accounts-Admin": token, "Content-Type": "application/json"})
        try:
            with PROVIDER_GATEWAY_OPENER.open(request, timeout=30) as response:
                return self.reply(int(getattr(response, "status", 200)), json.loads(response.read(2_000_001)))
        except HTTPError as error:
            try:
                payload = json.loads(error.read(64_001) or b"{}")
            except ValueError:
                payload = {"error": "accounts_admin_failed"}
            return self.reply(int(error.code or 502), payload)
        except (TimeoutError, URLError, OSError, ValueError):
            return self.reply(503, {"error": "provider_gateway_unavailable"})

    def proxy_provider_gateway(self, method):
        """Forward only the fixed gateway prefix to the loopback service."""
        self.connection.settimeout(240)
        body = None
        if method == "POST":
            raw_length = self.headers.get("Content-Length", "")
            if not re.fullmatch(r"\d{1,12}", raw_length):
                return self.reply(400, {"error": "invalid_body"})
            length = int(raw_length)
            if length <= 0 or length > PROVIDER_GATEWAY_MAX_REQUEST_BYTES:
                return self.reply(400, {"error": "invalid_body"})
            body = self.rfile.read(length)
            if len(body) != length:
                return self.reply(400, {"error": "invalid_body"})
        headers = {}
        for name in ("Authorization", "Content-Type", "Accept", "X-Xiaoxi-Admin-Ticket", "X-Api-Resource-Id", "X-Api-Request-Id", "X-Api-Sequence", "X-Control-Require-Usage-Tokens-Return", "X-Xiaoxi-Operation-Id", "X-DashScope-Async", "X-DashScope-OssResourceResolve", "X-DashScope-SSE"):
            value = self.headers.get(name)
            if value and len(value) <= 512 and all(0x20 <= ord(char) <= 0x7e for char in value):
                headers[name] = value
        # 算力: what the call was for, and which video it belongs to. The job is passed on only for clients that
        # report a finished video until it is confirmed (protocol 2); an older client's lost report would make
        # a finished video free, so its calls keep being charged at once.
        tags = ["X-Xiaoxi-Billing-Feature"]
        if self.headers.get("X-Xiaoxi-Billing-Protocol") == "2":
            tags.append("X-Xiaoxi-Billing-Job")
        for name in tags:
            value = self.headers.get(name, "")
            if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}", value):
                headers[name] = value
        headers["X-Xiaoxi-Client-Ip"] = self.client_address[0]
        if body is not None:
            headers["Content-Length"] = str(len(body))
        target = PROVIDER_GATEWAY_ORIGIN + self.path
        operation = Request(target, data=body, headers=headers, method=method)
        try:
            with PROVIDER_GATEWAY_OPENER.open(operation, timeout=240) as response:
                status = int(getattr(response, "status", getattr(response, "code", 200)))
                response_headers = response.headers
                raw = response.read(PROVIDER_GATEWAY_MAX_RESPONSE_BYTES + 1)
        except HTTPError as error:
            status = int(error.code or 503)
            response_headers = error.headers or {}
            try:
                raw = error.read(PROVIDER_GATEWAY_MAX_RESPONSE_BYTES + 1)
            except Exception:
                raw = b""
        except (TimeoutError, URLError, OSError):
            return self.reply(503, {"error": "provider_gateway_unavailable"}, {"X-Xiaoxi-Error-Origin": "maintenance_transport"})
        except Exception:
            return self.reply(503, {"error": "provider_gateway_unavailable"}, {"X-Xiaoxi-Error-Origin": "maintenance_transport"})
        if not isinstance(raw, (bytes, bytearray)) or len(raw) > PROVIDER_GATEWAY_MAX_RESPONSE_BYTES:
            return self.reply(502, {"error": "provider_gateway_response_too_large"}, {"X-Xiaoxi-Error-Origin": "maintenance_transport"})
        self.send_response(status)
        content_type = response_headers.get("Content-Type", "application/octet-stream")
        if not isinstance(content_type, str) or len(content_type) > 512 or any(ord(char) < 0x20 or ord(char) > 0x7e for char in content_type):
            content_type = "application/octet-stream"
        self.send_header("Content-Type", content_type)
        for name in ("X-Api-Status-Code", "X-Request-Id", "X-Xiaoxi-Error-Origin", "X-Xiaoxi-Request-Not-Sent",
                     "X-Xiaoxi-Transport-Phase", "Retry-After", "Cache-Control"):
            value = response_headers.get(name)
            if isinstance(value, str) and len(value) <= 512 and all(0x20 <= ord(char) <= 0x7e for char in value):
                self.send_header(name, value)
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        try:
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            pass

    def do_POST(self):
        try:
            gateway = not self.server.admin and urlsplit(self.path).path.startswith(PROVIDER_GATEWAY_PREFIX + "/")
            limit = self.server.rate_limit(self.client_address[0], *((GATEWAY_RATE_LIMITS, ":gateway") if gateway else ()))
            if not limit["allowed"]:
                return self.reply(
                    429,
                    {"error": "rate_limit", "scope": limit["scope"]},
                    {"X-Xiaoxi-Error-Origin": "maintenance_rate_limit", "Retry-After": str(limit["retry_after"])},
                )
            if not self.server.admin and urlsplit(self.path).path.startswith(PROVIDER_GATEWAY_PREFIX + "/"):
                return self.proxy_provider_gateway("POST")
            if self.server.admin:
                if not re.fullmatch(r"(?:127\.0\.0\.1|localhost):\d{1,5}", self.headers.get("Host", "")) or self.headers.get("Origin") != "http://" + self.headers.get("Host", ""):
                    return self.reply(403, {"error": "origin"})
                if urlsplit(self.path).path == "/api/tutorials/files":
                    self.connection.settimeout(120)
                    query = parse_qs(urlsplit(self.path).query)
                    result = self.server.tutorials.upload(self.rfile, int(self.headers.get("Content-Length", "0")),
                        query.get("kind", [""])[0], self.headers.get("Content-Type", ""))
                    return self.reply(200, result)
                if self.path == "/api/tutorials":
                    return self.reply(200, self.server.tutorials.change(self.body()))
                if self.path == "/api/materials":
                    if self.server.materials is None:
                        return self.reply(503, {"error": "materials_unavailable"})
                    length = int(self.headers.get("Content-Length", "0"))
                    if not 0 < length <= MAX_FILE * 2 or self.headers.get("Content-Type") != "application/json":
                        raise ValueError("body")
                    raw = self.rfile.read(length)
                    if len(raw) != length:
                        raise ValueError("body")
                    return self.reply(200, self.server.materials.change(json.loads(raw)))
                if ACCOUNTS_ADMIN_ROUTE.fullmatch(urlsplit(self.path).path):
                    return self.accounts_admin("POST", urlsplit(self.path).path)
                if self.path == "/api/feedback/status":
                    updated = self.server.store.update_feedback(self.body())
                    return self.reply(200 if updated else 404, {"ok": updated})
                if self.path == "/api/nicknames/release":
                    released = self.server.store.release_nickname(self.body())
                    return self.reply(200 if released else 404, {"ok": released})
            if self.server.admin and self.path == "/api/issues":
                # Only same-origin JSON from the loopback admin UI is accepted.
                if self.headers.get("Origin") != "http://" + self.headers.get("Host", ""):
                    return self.reply(403, {"error": "origin"})
                body = self.body()
                if not HEX.fullmatch(str(body.get("id", ""))) or body.get("status") not in ("open", "investigating", "fixed"):
                    raise ValueError("issue")
                fixed = body.get("fixedVersion", "")
                if fixed and not VERSION.fullmatch(fixed) or body["status"] == "fixed" and not fixed:
                    raise ValueError("version")
                with self.server.store.connect() as db:
                    db.execute("INSERT OR REPLACE INTO issues VALUES (?,?,?)", (body["id"], body["status"], fixed))
                return self.reply(200, {"ok": True})
            if not self.server.admin and self.path == "/v1/feedback":
                clean, secret = validate_feedback(self.body(), validate_report, safe_token)
                return self.reply(200, self.server.store.insert_feedback(clean, secret))
            if not self.server.admin and self.path == "/v1/feedback/images":
                self.connection.settimeout(120)
                return self.reply(200, self.server.store.insert_feedback_image(self.body(MAX_FEEDBACK_IMAGE_BYTES * 4 // 3 + 16384)))
            if not self.server.admin and self.path == "/v1/feedback/status":
                return self.reply(200, self.server.store.feedback_statuses(self.body()))
            if not self.server.admin and self.path == "/v1/feedback/visibility":
                return self.reply(200, self.server.store.withdraw_feedback(self.body()))
            if not self.server.admin and self.path == "/v1/nickname":
                return self.reply(200, self.server.store.set_nickname(self.body()))
            if not self.server.admin and self.path == "/v1/capsules":
                client, capsule, serialized = validate_capsule(self.body(MAX_CAPSULE_BYTES + 16384), validate_report, safe_token)
                return self.reply(200, self.server.store.insert_capsule(client, capsule, serialized))
            if not self.server.admin and self.path == "/v1/capsules/evidence":
                self.connection.settimeout(120)
                return self.reply(200, self.server.store.insert_evidence(self.body(MAX_EVIDENCE_BYTES * 4 // 3 + 16384), validate_report))
            if not self.server.admin and self.path == "/v1/capsules/attachments":
                self.connection.settimeout(120)
                return self.reply(200, self.server.store.insert_attachment(self.body(MAX_ATTACHMENT_BYTES * 4 // 3 + 16384), validate_report))
            if self.server.admin or self.path != "/v1/reports":
                return self.reply(404, {"error": "not_found"})
            report = validate_report(self.body())
            return self.reply(200, {"accepted": self.server.store.insert(report)})
        except FeedbackConflict:
            self.reply(409, {"error": "feedback_conflict"})
        except NicknameTaken:
            self.reply(409, {"error": "nickname_taken"})
        except FeedbackUnauthorized:
            self.reply(403, {"error": "feedback_access_denied"})
        except (ValueError, TypeError, KeyError):
            self.reply(400, {"error": "invalid_report"})
        except Exception:
            self.reply(503, {"error": "unavailable"})
    def do_HEAD(self):
        # Public hash-addressed artifacts only. Used to recheck availability after
        # the publisher has already downloaded and hashed this exact installer.
        match = re.fullmatch(r"/(artifacts|components)/([a-f0-9]{64})\.(exe|zip|apk)", self.path)
        if not match or (match[1], match[3]) not in (("artifacts", "exe"), ("artifacts", "apk"), ("components", "zip")):
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        file = self.server.store.root / match[1] / (match[2] + "." + match[3])
        exists = file.is_file() and not file.is_symlink()
        self.send_response(200 if exists else 404)
        self.send_header("Content-Length", str(file.stat().st_size if exists else 0))
        self.end_headers()

    def do_GET(self):
        route = urlsplit(self.path).path
        if not self.server.admin and route.startswith(PROVIDER_GATEWAY_PREFIX + "/"):
            limit = self.server.rate_limit(self.client_address[0], GATEWAY_RATE_LIMITS, ":gateway")
            if not limit["allowed"]:
                return self.reply(
                    429,
                    {"error": "rate_limit", "scope": limit["scope"]},
                    {"X-Xiaoxi-Error-Origin": "maintenance_rate_limit", "Retry-After": str(limit["retry_after"])},
                )
            return self.proxy_provider_gateway("GET")
        if self.server.admin:
            if not re.fullmatch(r"(?:127\.0\.0\.1|localhost):\d{1,5}", self.headers.get("Host", "")):
                return self.reply(403, {"error": "host"})
            if route == "/api/overview":
                return self.reply(200, self.server.store.overview())
            if route == "/api/health":
                return self.reply(200, self.server.store.task_health())
            if route == "/api/accounts" or ACCOUNTS_BILLING_ROUTE.fullmatch(route):
                return self.accounts_admin("GET", route)
            if route == "/tutorials-admin.js":
                data = Path(__file__).with_name("tutorials-admin.js").read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "application/javascript; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                return self.wfile.write(data)
            if route == "/api/materials":
                if self.server.materials is None:
                    return self.reply(503, {"error": "materials_unavailable"})
                return self.reply(200, self.server.materials.catalog(admin=True))
            if route == "/api/tutorials":
                return self.reply(200, self.server.tutorials.catalog(admin=True))
            if route.startswith("/api/tutorials/files/"):
                target = self.server.tutorials.public_file(route.removeprefix("/api/tutorials/files/"), admin=True)
                return serve_tutorial_file(self, target) if target else self.reply(404, {"error": "not_found"})
            if route == "/api/capsules":
                query = parse_qs(urlsplit(self.path).query)
                raw_offset = query.get("offset", ["0"])[0]
                filters = {key: query.get(key, [""])[0] for key in ("module", "code", "install_id")}
                if not re.fullmatch(r"\d{1,9}", raw_offset) or any(value and not safe_token(value) for value in filters.values()):
                    return self.reply(400, {"error": "invalid_query"})
                # A custom nickname stands for the computer that holds it (user 2026-11-29).
                nickname = query.get("nickname", [""])[0]
                if nickname:
                    found = self.server.store.install_for_nickname(nickname)
                    if not found or (filters["install_id"] and filters["install_id"] != found):
                        return self.reply(200, {"items": [], "total": 0, "groups": []})
                    filters["install_id"] = found
                return self.reply(200, self.server.store.capsule_overview(int(raw_offset), **filters))
            if route == "/api/nicknames":
                return self.reply(200, self.server.store.nickname_overview())
            screenshot = re.fullmatch(r"/api/feedback/([a-f0-9-]{36})/images/([0-9])\.jpg", route)
            if screenshot:
                target = self.server.store.feedback_image_file(screenshot[1], screenshot[2])
                if not target:
                    return self.reply(404, {"error": "not_found"})
                data = target.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "image/jpeg")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                return self.wfile.write(data)
            attachment = re.fullmatch(r"/api/capsules/([a-f0-9-]{36})/attachments/([a-z0-9][a-z0-9_.-]{0,140}\.(png|jpg|json))", route)
            if attachment:
                target = self.server.store.attachment_file(attachment[1], attachment[2])
                if not target:
                    return self.reply(404, {"error": "not_found"})
                try:
                    data = target.read_bytes()
                except FileNotFoundError:
                    return self.reply(404, {"error": "not_found"})
                self.send_response(200)
                self.send_header("Content-Type", {"png": "image/png", "jpg": "image/jpeg", "json": "application/json; charset=utf-8"}[attachment[3]])
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                return self.wfile.write(data)
            match = re.fullmatch(r"/api/capsules/([a-f0-9-]{36})(?:/evidence/([a-f0-9]{32})\.png)?", route)
            if match and match[2]:
                target = self.server.store.evidence_file(match[1], match[2])
                if not target:
                    return self.reply(404, {"error": "not_found"})
                data = target.read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "image/png")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                return self.wfile.write(data)
            if match:
                detail = self.server.store.capsule_detail(match[1])
                return self.reply(200, detail) if detail else self.reply(404, {"error": "not_found"})
            if route == "/api/feedback":
                query = parse_qs(urlsplit(self.path).query)
                raw_offset = query.get("offset", ["0"])[0]
                status = query.get("status", [""])[0]
                if not re.fullmatch(r"\d{1,9}", raw_offset):
                    return self.reply(400, {"error": "invalid_offset"})
                if status and status not in STATES:
                    return self.reply(400, {"error": "invalid_status"})
                return self.reply(200, self.server.store.feedback_overview(int(raw_offset), status))
            if route == "/":
                data = Path(__file__).with_name("admin.html").read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Frame-Options", "DENY")
                self.end_headers()
                return self.wfile.write(data)
            return self.reply(404, {"error": "not_found"})
        if route == "/health":
            return self.reply(200, {"ok": True, "service": "maintenance", "schema": 1})
        if route == "/v1/tutorials/catalog":
            return self.reply(200, self.server.tutorials.catalog())
        if route.startswith("/v1/tutorials/files/"):
            target = self.server.tutorials.public_file(route.removeprefix("/v1/tutorials/files/"))
            return serve_tutorial_file(self, target) if target else self.reply(404, {"error": "not_found"})
        if route == "/v1/materials/catalog":
            if self.server.materials is None:
                return self.reply(503, {"error": "materials_unavailable"})
            return self.reply(200, self.server.materials.catalog())
        if route.startswith("/v1/materials/files/"):
            if self.server.materials is None:
                return self.reply(503, {"error": "materials_unavailable"})
            target = self.server.materials.public_file(route.removeprefix("/v1/materials/files/"))
            if not target:
                return self.reply(404, {"error": "not_found"})
            self.send_response(200)
            self.send_header("Content-Type", "video/mp4" if target.suffix == ".mp4" else "image/png" if target.suffix == ".png" else "image/jpeg")
            self.send_header("Content-Length", str(target.stat().st_size))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            with target.open("rb") as stream:
                while chunk := stream.read(65536):
                    self.wfile.write(chunk)
            return
        if route == "/v1/feedback/public":
            limit = self.server.rate_limit(self.client_address[0], PUBLIC_FEEDBACK_RATE_LIMITS, ":public")
            if not limit["allowed"]:
                return self.reply(
                    429,
                    {"error": "rate_limit", "scope": limit["scope"]},
                    {"X-Xiaoxi-Error-Origin": "maintenance_rate_limit", "Retry-After": str(limit["retry_after"])},
                )
            query = parse_qs(urlsplit(self.path).query)
            offset, limit = query.get("offset", ["0"])[0], query.get("limit", ["30"])[0]
            if not re.fullmatch(r"\d{1,9}", offset) or not re.fullmatch(r"[1-9]\d{0,8}", limit):
                return self.reply(400, {"error": "invalid_pagination"})
            try:
                return self.reply(200, self.server.store.public_feedback(int(offset), int(limit)))
            except Exception:
                return self.reply(503, {"error": "unavailable"})
        if route == "/v1/feedback/public/image":
            # Its own allowance: scrolling past pictures must not shut anyone out of the list.
            limit = self.server.rate_limit(self.client_address[0], PUBLIC_IMAGE_RATE_LIMITS, ":public-image")
            if not limit["allowed"]:
                return self.reply(
                    429,
                    {"error": "rate_limit", "scope": limit["scope"]},
                    {"X-Xiaoxi-Error-Origin": "maintenance_rate_limit", "Retry-After": str(limit["retry_after"])},
                )
            query = parse_qs(urlsplit(self.path).query)
            feedback_id, index = query.get("id", [""])[0], query.get("index", [""])[0]
            if not re.fullmatch(r"[a-f0-9-]{36}", feedback_id) or not re.fullmatch(r"[0-9]", index):
                return self.reply(400, {"error": "invalid_query"})
            try:
                picture = self.server.store.public_feedback_image(feedback_id, index)
            except Exception:
                return self.reply(503, {"error": "unavailable"})
            return self.reply(200, picture) if picture else self.reply(404, {"error": "not_found"})
        if route == "/v1/feedback/stats":
            limit = self.server.rate_limit(self.client_address[0], PUBLIC_FEEDBACK_RATE_LIMITS, ":public")
            if not limit["allowed"]:
                return self.reply(
                    429,
                    {"error": "rate_limit", "scope": limit["scope"]},
                    {"X-Xiaoxi-Error-Origin": "maintenance_rate_limit", "Retry-After": str(limit["retry_after"])},
                )
            try:
                return self.reply(200, self.server.store.feedback_stats())
            except Exception:
                return self.reply(503, {"error": "unavailable"})
        match = re.fullmatch(r"/v([12])/releases/(test|beta|delivery|smoke)/latest", route)
        if match:
            try:
                envelope = self.server.release_router.latest(match[2], match[1], self.headers)
            except ValueError as error:
                if str(error) == "update_capability_invalid":
                    return self.reply(400, {"error": "update_capability_invalid"})
                return self.reply(503, {"error": "release_route_unavailable"})
            except Exception:
                return self.reply(503, {"error": "release_route_unavailable"})
            return self.reply(200, envelope)
        match = mobile_releases.MOBILE_ROUTE.fullmatch(route)
        if match:
            try:
                return self.reply(200, mobile_releases.latest(self.server.store.root, match[1]))
            except Exception:
                return self.reply(503, {"error": "release_route_unavailable"})
        match = re.fullmatch(r"/(artifacts|components)/([a-f0-9]{64})\.(exe|zip|apk)", route)
        if match:
            if (match[1], match[3]) not in (("artifacts", "exe"), ("artifacts", "apk"), ("components", "zip")):
                return self.reply(404, {"error": "not_found"})
            file = self.server.store.root / match[1] / (match[2] + "." + match[3])
            if file.is_file():
                size = file.stat().st_size
                start, end, status = 0, size - 1, 200
                requested = self.headers.get("Range")
                if requested:
                    span = re.fullmatch(r"bytes=(\d{1,20})-(\d{0,20})", requested)
                    if span:
                        start = int(span[1])
                        end = min(int(span[2]), size - 1) if span[2] else size - 1
                    if not span or start >= size or end < start:
                        self.send_response(416)
                        self.send_header("Content-Range", f"bytes */{size}")
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                        return
                    status = 206
                self.send_response(status)
                self.send_header("Content-Type", "application/vnd.android.package-archive" if match[3] == "apk" else "application/octet-stream")
                self.send_header("Content-Length", str(max(0, end - start + 1)))
                self.send_header("Accept-Ranges", "bytes")
                if status == 206:
                    self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                try:
                    with file.open("rb") as stream:
                        stream.seek(start)
                        remaining = end - start + 1
                        while remaining > 0 and (chunk := stream.read(min(256 * 1024, remaining))):
                            self.wfile.write(chunk)
                            remaining -= len(chunk)
                except (BrokenPipeError, ConnectionResetError, TimeoutError):
                    pass
                return
        self.reply(404, {"error": "not_found"})

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", default="/var/lib/ai-maintenance")
    parser.add_argument("--port", type=int, default=8443)
    parser.add_argument("--cert", required=True)
    parser.add_argument("--key", required=True)
    args = parser.parse_args()
    store = Store(args.root)
    admin = Server(("127.0.0.1", 8081), Handler, store, admin=True)
    threading.Thread(target=admin.serve_forever, daemon=True).start()
    public = Server(("0.0.0.0", args.port), Handler, store)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_cert_chain(args.cert, args.key)
    public.socket = context.wrap_socket(public.socket, server_side=True, do_handshake_on_connect=False)
    def prune():
        while True:
            store.prune()
            time.sleep(60)
    threading.Thread(target=prune, daemon=True).start()
    public.serve_forever()

if __name__ == "__main__":
    main()
