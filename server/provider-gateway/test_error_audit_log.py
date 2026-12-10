"""Unit tests for Provider Gateway scrubbed JSONL error audit logging."""
import io
import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

from service import ErrorAuditLog, GatewayConfig, GatewayServer, Handler
import test_service
from test_service import FakeResponse


class ErrorAuditLogTest(unittest.TestCase):
    post_json = test_service.GatewayTest.post_json
    session = test_service.GatewayTest.session

    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.log_path = os.path.join(self.directory.name, "gateway-errors.jsonl")
        self.upstream_result = FakeResponse(body=b'{"ok":true}')
        self.config = GatewayConfig(
            keys={"deepseek": "sk-secret-deepseek-canary-999999"},
            session_secret="audit-secret-canary",
            receipt_db_path=os.path.join(self.directory.name, "receipts.db"),
            error_log_path=self.log_path,
            license_validator=lambda _: {
                "license_id": "customer-audit",
                "expires_at": (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat(),
            },
        )
        self.config.upstream_open = self.upstream
        self.server = GatewayServer(("127.0.0.1", 0), Handler, self.config)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.origin = "http://127.0.0.1:" + str(self.server.server_port)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.directory.cleanup()

    def upstream(self, _request, timeout=None):
        if isinstance(self.upstream_result, BaseException):
            raise self.upstream_result
        return self.upstream_result

    def _read_entries(self):
        if not os.path.exists(self.log_path):
            return []
        with open(self.log_path, "r", encoding="utf-8") as handle:
            return [json.loads(line) for line in handle if line.strip()]

    def test_logs_4xx_5xx_and_upstream_errors_without_leaking_body_or_secrets(self):
        token = self.session()
        headers = {"Authorization": "Bearer " + token, "X-Xiaoxi-Operation-Id": "op-audit-1"}
        secret_script = "客户机密口播文案不应该出现在错误日志里 sk-user-leak-123456"

        # 2xx must NOT be logged.
        with self.post_json("/v1/provider-gateway/deepseek/chat/completions", {"messages": [{"role": "user", "content": secret_script}]}, headers) as res:
            self.assertEqual(res.status, 200)
        self.assertEqual(self._read_entries(), [])

        # 401 unauthorized gateway error.
        with self.assertRaises(urllib.error.HTTPError) as unauth:
            self.post_json("/v1/provider-gateway/deepseek/chat/completions", {"messages": [{"role": "user", "content": secret_script}]},
                           {"X-Xiaoxi-Operation-Id": "op-unauth-1"})
        self.assertEqual(unauth.exception.code, 401)
        unauth.exception.close()

        # Upstream 502 error with structured upstream code and sensitive message.
        err_body = json.dumps({
            "error": {"code": "upstream_overloaded", "message": "failed for " + secret_script + " bearer " + token}
        }).encode("utf-8")
        self.upstream_result = urllib.error.HTTPError(
            "https://api.deepseek.com/chat/completions",
            502,
            "Bad Gateway",
            {"Content-Type": "application/json", "X-Api-Status-Code": "502001"},
            io.BytesIO(err_body),
        )
        with self.assertRaises(urllib.error.HTTPError) as upstream_err:
            self.post_json(
                "/v1/provider-gateway/deepseek/chat/completions",
                {"messages": [{"role": "user", "content": secret_script}]},
                {"Authorization": "Bearer " + token, "X-Xiaoxi-Operation-Id": "op-upstream-502"},
            )
        self.assertEqual(upstream_err.exception.code, 502)
        upstream_err.exception.close()

        # Upstream transport timeout.
        self.upstream_result = TimeoutError("proxy https://user:pass@proxy.local timed out")
        with self.assertRaises(urllib.error.HTTPError) as timeout_err:
            self.post_json(
                "/v1/provider-gateway/deepseek/chat/completions",
                {"messages": [{"role": "user", "content": secret_script}]},
                {"Authorization": "Bearer " + token, "X-Xiaoxi-Operation-Id": "op-timeout-504"},
            )
        self.assertEqual(timeout_err.exception.code, 504)
        timeout_err.exception.close()

        entries = self._read_entries()
        self.assertEqual(len(entries), 3)
        required_keys = {"ts", "route", "provider", "status", "error_origin", "upstream_code", "latency_ms", "operation_id"}
        for entry in entries:
            self.assertEqual(set(entry.keys()), required_keys)
            self.assertIsInstance(entry["latency_ms"], int)
            self.assertGreaterEqual(entry["latency_ms"], 0)

        self.assertEqual(entries[0]["status"], 401)
        self.assertEqual(entries[0]["error_origin"], "gateway")
        self.assertEqual(entries[0]["upstream_code"], "session_required")
        self.assertEqual(entries[0]["operation_id"], "op-unauth-1")

        self.assertEqual(entries[1]["status"], 502)
        self.assertEqual(entries[1]["provider"], "deepseek")
        self.assertEqual(entries[1]["error_origin"], "upstream")
        self.assertEqual(entries[1]["upstream_code"], "502001")
        self.assertEqual(entries[1]["operation_id"], "op-upstream-502")

        self.assertEqual(entries[2]["status"], 504)
        self.assertEqual(entries[2]["provider"], "deepseek")
        self.assertEqual(entries[2]["error_origin"], "gateway_transport")
        self.assertEqual(entries[2]["upstream_code"], "TimeoutError")
        self.assertEqual(entries[2]["operation_id"], "op-timeout-504")

        with open(self.log_path, "r", encoding="utf-8") as handle:
            raw_log = handle.read()
        for forbidden in (secret_script, token, "sk-secret-deepseek-canary", "sk-user-leak", "user:pass", "proxy.local"):
            self.assertNotIn(forbidden, raw_log)

    def test_rotation_bounds_disk_usage(self):
        log_file = os.path.join(self.directory.name, "rotate.jsonl")
        audit = ErrorAuditLog(log_file, max_bytes=1024, max_archives=2)
        for index in range(30):
            audit.record(
                route="/v1/provider-gateway/deepseek/chat/completions",
                provider="deepseek",
                status=502,
                error_origin="upstream",
                upstream_code="rate_limited",
                latency_ms=index,
                operation_id=f"op-rot-{index}",
            )
        self.assertTrue(os.path.exists(log_file))
        self.assertTrue(os.path.exists(log_file + ".1"))
        self.assertFalse(os.path.exists(log_file + ".3"))


if __name__ == "__main__":
    unittest.main()
