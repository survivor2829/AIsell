"""Compute credit (算力): content tasks tag their gateway calls and settle when they finish."""
import io
import json
import os
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest import mock

from content_engine import provider_tls
from content_engine.errors import ContentEngineError
from content_engine.provider_tls import billing_feature, settle_billing_job, tag_billing
from content_engine.provider_usage import observe_http_error, usage_scope


class _Recorder(BaseHTTPRequestHandler):
    received = []

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        _Recorder.received.append((self.path, self.headers.get("Authorization"), json.loads(body)))
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"ok":true}')

    def log_message(self, *_args):
        pass


class ProviderBillingTest(unittest.TestCase):
    def test_gateway_requests_inside_a_task_carry_its_job(self):
        with mock.patch.dict(os.environ, {"XIAOXI_PROVIDER_GATEWAY_ORIGIN": "https://gw.example"}):
            inside = urllib.request.Request("https://gw.example/v1/provider-gateway/deepseek/chat/completions", data=b"{}")
            with usage_scope(task_id="task_1", task_type="narrated_batch_v1"):
                tag_billing(inside)
            self.assertEqual("ce:task_1", inside.get_header("X-xiaoxi-billing-job"))
            self.assertEqual("mix", inside.get_header("X-xiaoxi-billing-feature"))
            outside = urllib.request.Request("https://gw.example/v1/provider-gateway/deepseek/chat/completions", data=b"{}")
            tag_billing(outside)
            self.assertIsNone(outside.get_header("X-xiaoxi-billing-job"), "no task, no job: charged at once")
            other_host = urllib.request.Request("https://api.deepseek.com/chat/completions", data=b"{}")
            with usage_scope(task_id="task_1", task_type="narrated_batch_v1"):
                tag_billing(other_host)
            self.assertIsNone(other_host.get_header("X-xiaoxi-billing-job"), "only gateway requests are tagged")
        self.assertEqual("product_video", billing_feature("product_generation"))
        self.assertEqual("digital_human", billing_feature("import_base_video"))

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.data = Path(self.temp.name)
        self.addCleanup(self.temp.cleanup)
        provider_tls._open_marks.clear()
        provider_tls._unknown_marks.clear()

    def tag(self, task_id, data_dir=None):
        with mock.patch.dict(os.environ, {"XIAOXI_PROVIDER_GATEWAY_ORIGIN": "https://gw.example"}):
            request = urllib.request.Request("https://gw.example/v1/provider-gateway/deepseek/chat/completions", data=b"{}")
            with usage_scope(data_dir or self.data, task_id=task_id, task_type="narrated_batch_v1"):
                tag_billing(request)
        return request.get_header("X-xiaoxi-billing-protocol")

    def marks(self):
        return sorted(path.stem for path in (self.data / "billing-outbox").glob("*.json"))

    def test_the_outcome_is_kept_until_the_gateway_confirms_it(self):
        self.assertEqual("2", self.tag("task_9"))
        sent = []
        with mock.patch.object(provider_tls, "_post_settlement", side_effect=lambda body: sent.append(body)):
            provider_tls.finish_billing_job(self.data, "task_9", "succeeded")
            self.assertFalse(provider_tls.flush_billing_jobs(self.data), "offline")
        self.assertEqual(["task_9"], self.marks())
        with mock.patch.object(provider_tls, "_post_settlement", side_effect=lambda body: sent.append(body) or {"ok": True, "known": True}):
            self.assertTrue(provider_tls.flush_billing_jobs(self.data))
            self.assertTrue(provider_tls.flush_billing_jobs(self.data))
        self.assertEqual([{"jobId": "ce:task_9", "outcome": "succeeded", "durable": True}] * 2, sent, "one failed try, one delivery")
        self.assertEqual([], self.marks())

    def test_a_task_that_ended_without_its_report_is_settled_after_a_restart(self):
        for task in ("done", "stopped", "paused"):
            self.tag(task)
        provider_tls._open_marks.clear()  # the program was closed
        provider_tls.resolve_billing_jobs(self.data, {"done": "succeeded", "stopped": "failed", "paused": ""}.get)
        sent = {}
        with mock.patch.object(provider_tls, "_post_settlement", side_effect=lambda body: sent.update({body["jobId"]: body["outcome"]}) or {"ok": True, "known": True}):
            provider_tls.flush_billing_jobs(self.data)
        self.assertEqual({"ce:done": "succeeded", "ce:stopped": "failed"}, sent)
        self.assertEqual(["paused"], self.marks(), "a paused task waits for its real outcome")

    def test_a_report_under_another_login_is_kept(self):
        self.tag("task_1")
        provider_tls.finish_billing_job(self.data, "task_1", "succeeded")
        with mock.patch.object(provider_tls, "_post_settlement", return_value={"ok": True, "known": False}) as post:
            provider_tls.flush_billing_jobs(self.data)
            provider_tls.flush_billing_jobs(self.data)
        self.assertEqual((1, ["task_1"]), (post.call_count, self.marks()))

    def test_without_a_saved_mark_the_call_is_charged_at_once(self):
        blocked = self.data / "file"
        blocked.write_text("x")
        self.assertIsNone(self.tag("task_2", blocked))
        with mock.patch.object(provider_tls, "flush_billing_jobs_later"):
            settle_billing_job("never_called_ai", "succeeded", self.data)
        self.assertEqual([], self.marks(), "a task without AI calls has nothing to report")

    def test_finished_task_is_reported_to_the_gateway(self):
        _Recorder.received = []
        server = HTTPServer(("127.0.0.1", 0), _Recorder)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            self.tag("task_9")
            env = {"XIAOXI_PROVIDER_GATEWAY_ORIGIN": f"http://127.0.0.1:{server.server_port}",
                   "XIAOXI_PROVIDER_GATEWAY_TOKEN": "t" * 40, "XIAOXI_PROVIDER_GATEWAY_CA_PEM": ""}
            with mock.patch.dict(os.environ, env):
                settle_billing_job("task_9", "succeeded", self.data)
                deadline = time.time() + 5
                while self.marks() and time.time() < deadline:
                    time.sleep(0.05)
        finally:
            server.shutdown()
            server.server_close()
        self.assertEqual([("/v1/provider-gateway/billing/settle", "Bearer " + "t" * 40,
                           {"jobId": "ce:task_9", "outcome": "succeeded", "durable": True})], _Recorder.received)
        self.assertEqual([], self.marks())

    def test_used_up_credit_becomes_a_clear_message(self):
        meter = mock.Mock()
        error = urllib.error.HTTPError("https://gw", 402, "Payment Required", {},
                                       io.BytesIO(json.dumps({"error": "credit_exhausted"}).encode()))
        with self.assertRaises(ContentEngineError) as raised:
            observe_http_error(meter, error)
        self.assertEqual("credit_exhausted", raised.exception.code)
        self.assertIn("充值", raised.exception.message)


    def test_supplier_out_of_balance_says_api_balance(self):
        # 2026-11-16: DeepSeek 402 "Insufficient Balance"; 百炼 answers Arrearage when overdue.
        for status, body in ((402, {"error": {"message": "Insufficient Balance (request_id: x)"}}),
                             (400, {"code": "Arrearage", "message": "Access denied, please make sure your account is in good standing."})):
            error = urllib.error.HTTPError("https://gw", status, "x", {}, io.BytesIO(json.dumps(body).encode()))
            with self.assertRaises(ContentEngineError) as raised:
                observe_http_error(mock.Mock(), error)
            self.assertEqual("provider_balance_insufficient", raised.exception.code)
            self.assertIn("API余额不足", raised.exception.message)

    def test_other_rejections_are_left_to_the_caller(self):
        error = urllib.error.HTTPError("https://gw", 429, "x", {}, io.BytesIO(b"{\"error\":\"rate_limit\"}"))
        observe_http_error(mock.Mock(), error)
        # A 5xx/409 mentioning balance may still have been delivered: left to receipt recovery.
        for status in (409, 502):
            error = urllib.error.HTTPError("https://gw", status, "x", {}, io.BytesIO(b"Insufficient Balance"))
            observe_http_error(mock.Mock(), error)

if __name__ == "__main__":
    unittest.main()
