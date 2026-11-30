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

from content_engine import billing_outbox
from content_engine.errors import ContentEngineError
from content_engine.provider_tls import billing_feature, tag_billing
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
        with tempfile.TemporaryDirectory() as data, mock.patch.dict(os.environ, {"XIAOXI_PROVIDER_GATEWAY_ORIGIN": "https://gw.example", "XIAOXI_PROVIDER_ACCOUNT": "a"}):
            inside = urllib.request.Request("https://gw.example/v1/provider-gateway/deepseek/chat/completions", data=b"{}")
            with usage_scope(data, task_id="task_1", task_type="narrated_batch_v1"):
                tag_billing(inside)
            self.assertRegex(inside.get_header("X-xiaoxi-billing-job"), r"^ce:task_1\.[0-9a-f]{12}$")
            self.assertEqual("2", inside.get_header("X-xiaoxi-billing-protocol"))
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
        billing_outbox._open.clear()
        billing_outbox._set_aside.clear()
        billing_outbox._unsaved.clear()
        billing_outbox._inside.clear()
        billing_outbox._held.clear()
        # Sending is driven by hand here; the background sender has its own test.
        self.later = mock.patch.object(billing_outbox, "send_later")
        self.later.start()
        self.addCleanup(self.later.stop)

    def run_of(self, task_id, account="a", data_dir=None):
        with mock.patch.dict(os.environ, {"XIAOXI_PROVIDER_ACCOUNT": account}):
            return billing_outbox.open_run(data_dir or self.data, task_id)

    def send(self, result=("ok", {"ok": True, "known": True}), account="a"):
        sent = []

        def post(body):
            sent.append((body["jobId"], body["outcome"]))
            self.assertIs(True, body["durable"])
            return result(body) if callable(result) else result

        with mock.patch.dict(os.environ, {"XIAOXI_PROVIDER_ACCOUNT": account}), mock.patch.object(billing_outbox, "_post", side_effect=post):
            return billing_outbox.send(self.data), sent

    def test_the_outcome_is_kept_until_the_gateway_confirms_it(self):
        job = self.run_of("task_9")
        billing_outbox.finish(self.data, "task_9", "succeeded")
        self.assertEqual((False, [(job, "succeeded")]), self.send(("later", None)))
        self.assertEqual((True, [(job, "succeeded")]), self.send())
        self.assertEqual((True, []), self.send(), "delivered once")

    def test_a_retry_never_settles_the_failed_run(self):
        first = self.run_of("task_1")
        billing_outbox.finish(self.data, "task_1", "failed")  # the network is down: not delivered yet
        second = self.run_of("task_1")
        self.assertNotEqual(first, second)
        billing_outbox.finish(self.data, "task_1", "succeeded")
        self.assertEqual({(first, "failed"), (second, "succeeded")}, set(self.send()[1]))

    def test_a_paused_task_goes_on_with_its_run_after_a_restart(self):
        job = self.run_of("task_1")
        billing_outbox._open.clear()
        self.assertEqual(job, self.run_of("task_1"))

    def test_a_run_that_ended_unseen_is_reported_after_a_restart(self):
        done, stopped, paused = (self.run_of(task) for task in ("done", "stopped", "paused"))
        billing_outbox._open.clear()
        billing_outbox.resolve(self.data, {"done": "succeeded", "stopped": "failed", "paused": ""}.get)
        self.assertEqual({(done, "succeeded"), (stopped, "failed")}, set(self.send()[1]))
        self.assertEqual(paused, self.run_of("paused"))

    def test_a_run_whose_end_could_not_be_written_is_never_adopted_by_the_retry(self):
        first = self.run_of("task_1")
        with mock.patch.object(billing_outbox.os, "replace", side_effect=PermissionError), mock.patch.object(billing_outbox.time, "sleep"):
            billing_outbox.finish(self.data, "task_1", "failed")
        second = self.run_of("task_1")
        self.assertNotEqual(first, second)
        billing_outbox.finish(self.data, "task_1", "succeeded")
        self.assertEqual({(first, "failed"), (second, "succeeded")}, set(self.send()[1]))
        self.assertEqual((True, []), self.send())

    def test_a_video_finished_long_after_it_started_is_still_reported(self):
        job = self.run_of("task_1")
        now = time.time()
        with mock.patch.object(billing_outbox.time, "time", return_value=now + 40 * 86400):
            billing_outbox.finish(self.data, "task_1", "succeeded")
            self.assertEqual([(job, "succeeded")], self.send()[1])

    def inside(self, task_id, status):
        return billing_outbox.running(self.data, task_id, lambda _task: status)

    def test_a_running_task_reports_its_cancel_only_after_its_requests_ended(self):
        with self.inside("a1", "cancelled"):
            job = self.run_of("a1")
            billing_outbox.cancel(self.data, "a1")
            self.assertEqual((True, []), self.send(), "a request may still be uploading")
            late = self.run_of("a1")  # one more call before the worker notices
            self.assertNotEqual(job, late)
        self.assertEqual({(job, "failed"), (late, "failed")}, set(self.send()[1]))
        self.assertEqual(({}, {}), (billing_outbox._held, billing_outbox._inside))

    def test_cancelled_then_retried_and_completed_by_the_same_worker_is_charged(self):
        with self.inside("a1", "completed"):
            first = self.run_of("a1")
            billing_outbox.cancel(self.data, "a1")
            retry = self.run_of("a1")
        self.assertEqual({(first, "failed"), (retry, "succeeded")}, set(self.send()[1]))

    def test_cancelled_and_queued_again_starts_the_retry_on_its_own_run(self):
        with self.inside("a1", "queued"):
            first = self.run_of("a1")
            billing_outbox.cancel(self.data, "a1")
            between = self.run_of("a1")
            billing_outbox.cancel(self.data, "a1")  # started again
        with self.inside("a1", "completed"):
            retry = self.run_of("a1")
        self.assertEqual({(first, "failed"), (between, "failed"), (retry, "succeeded")}, set(self.send()[1]))

    def test_the_new_attempt_keeps_its_run_when_it_is_paused_before_the_worker_left(self):
        with self.inside("a1", "paused"):
            first = self.run_of("a1")
            billing_outbox.cancel(self.data, "a1")
            billing_outbox.cancel(self.data, "a1")  # started again, then paused
            retry = self.run_of("a1")
        self.assertEqual([(first, "failed")], self.send()[1])
        self.assertEqual(retry, self.run_of("a1"), "paused, not failed: it goes on and is charged when it completes")

    def test_what_was_spent_between_cancel_and_restart_stays_free_after_a_crash(self):
        with self.inside("a1", "queued"):
            billing_outbox.cancel(self.data, "a1")
            between = self.run_of("a1")
            billing_outbox.cancel(self.data, "a1")  # started again
            for memory in (billing_outbox._held, billing_outbox._inside, billing_outbox._open):  # the program was killed
                memory.clear()
            billing_outbox.resolve(self.data, lambda _task: "")
            self.assertEqual([(between, "failed")], self.send()[1])
            self.assertNotEqual(between, self.run_of("a1"))
            billing_outbox._inside[(str(self.data), "a1")] = 1

    def test_restarting_a_cancelled_import_ends_the_old_attempts_run(self):
        from content_engine.service import ContentEngineService
        service = ContentEngineService(self.data, start_background_jobs=False)
        self.addCleanup(service.close)
        domain = service.creative_domain
        for status, ends in (("cancelled", True), ("paused", False)):
            billing_outbox._open.clear()
            with mock.patch.object(billing_outbox, "cancel") as cancel:
                domain._end_cancelled_billing("t1", status)
            self.assertEqual(ends, cancel.called, "a paused task goes on with its run")

    def test_a_call_made_after_the_cancel_is_never_billed_to_the_retry(self):
        for status in ("queued", "paused"):
            with self.inside("a1", status):
                billing_outbox.cancel(self.data, "a1")  # still before its first paid call
                between = self.run_of("a1")
                billing_outbox.cancel(self.data, "a1")  # started again
            self.assertEqual([(between, "failed")], self.send()[1])

    def test_the_hold_does_not_depend_on_how_the_folder_is_spelled(self):
        other = self.data / "x" / ".."
        (self.data / "x").mkdir()
        with billing_outbox.running(other, "a1", lambda _task: "cancelled"):
            job = self.run_of("a1", data_dir=other)
            billing_outbox.cancel(other, "a1")
            self.assertEqual((True, []), self.send())
        self.assertEqual([(job, "failed")], self.send()[1])

    def test_a_cancel_with_nothing_open_leaves_no_hold_behind(self):
        with self.inside("a1", "paused"):
            billing_outbox.cancel(self.data, "a1")
        self.assertEqual({}, billing_outbox._held)
        with self.inside("a1", "completed"):
            job = self.run_of("a1")
        self.assertEqual([(job, "succeeded")], self.send()[1])

    def test_a_paused_task_is_reported_at_once_and_a_paused_run_stays_open(self):
        with self.inside("a1", "paused"):
            job = self.run_of("a1")
        self.assertEqual((True, []), self.send())
        self.assertEqual(job, self.run_of("a1"))
        billing_outbox.cancel(self.data, "a1")
        self.assertEqual([(job, "failed")], self.send()[1])

    def test_a_cover_inside_its_video_is_held_too_and_a_crash_releases(self):
        with self.assertRaises(RuntimeError), self.inside("video", "failed"):
            with self.inside("cover", "cancelled"):
                cover = self.run_of("cover")
                billing_outbox.cancel(self.data, "cover")
                self.assertEqual((True, []), self.send())
            self.assertEqual([(cover, "failed")], self.send()[1])
            video = self.run_of("video")
            raise RuntimeError("worker error")
        self.assertEqual([(video, "failed")], self.send()[1])
        self.assertEqual({}, billing_outbox._inside)

    def test_a_held_cancel_is_reported_after_a_restart(self):
        with self.inside("a1", "cancelled"):
            job = self.run_of("a1")
            billing_outbox.cancel(self.data, "a1")
            billing_outbox._held.clear()  # the program was closed
            self.assertEqual([(job, "failed")], self.send()[1])

    def test_cancels_at_any_moment_never_leave_a_run_unreported(self):
        for round_number in range(40):
            task, state, started = f"t{round_number}", {"status": "analyzing"}, threading.Event()

            def work():
                with billing_outbox.running(self.data, task, lambda _task: state["status"]):
                    self.run_of(task)
                    started.set()
                    time.sleep(0.001 * (round_number % 5))

            thread = threading.Thread(target=work)
            thread.start()
            started.wait(5)
            time.sleep(0.0007 * (round_number % 7))
            state["status"] = "cancelled"
            billing_outbox.cancel(self.data, task)
            thread.join()
        self.assertEqual(({}, {}), (billing_outbox._held, billing_outbox._inside))
        done, sent = self.send()
        self.assertEqual((True, 40, {"failed"}), (done, len(sent), {outcome for _job, outcome in sent}))

    def test_the_real_worker_holds_the_report_until_its_request_ended(self):
        from content_engine.service import ContentEngineService
        calling, answer = threading.Event(), threading.Event()
        jobs = []

        def analysis(domain, task_id, _payload):
            jobs.append(billing_outbox.open_run(domain.data_dir, task_id))
            calling.set()
            answer.wait(10)
            return {}

        with mock.patch.dict(os.environ, {"XIAOXI_PROVIDER_ACCOUNT": "a"}), \
                mock.patch("content_engine.creative_domain.CreativeDomain._run_analysis", autospec=True, side_effect=analysis):
            service = ContentEngineService(self.data)
            try:
                service.database._require_connection().execute(
                    "INSERT INTO content_tasks(id,task_type,status,payload_json,created_at,updated_at) VALUES('t1','creative_analysis','queued','{}','2026','2026')")
                service.database._require_connection().commit()
                service._creative_jobs.enqueue("t1")
                self.assertTrue(calling.wait(10))
                service.update_task("t1", "cancelled")
                self.assertEqual((True, []), self.send())
                answer.set()
                deadline = time.time() + 10
                while billing_outbox._inside and time.time() < deadline:
                    time.sleep(0.02)
                self.assertEqual([(jobs[0], "failed")], self.send()[1])
            finally:
                answer.set()
                service.close()

    def test_each_login_settles_its_own_part(self):
        mine, theirs = self.run_of("task_1", "a"), self.run_of("task_1", "b")
        billing_outbox.finish(self.data, "task_1", "succeeded")
        self.assertEqual([(theirs, "succeeded")], self.send(account="b")[1])
        self.assertEqual([(mine, "succeeded")], self.send(account="a")[1])

    def test_one_refused_report_does_not_hold_up_the_others(self):
        jobs = [self.run_of(task) for task in ("a1", "b2")]
        for task in ("a1", "b2"):
            billing_outbox.finish(self.data, task, "succeeded")
        done, sent = self.send(lambda body: ("refused", None) if body["jobId"] == jobs[0] else ("ok", {"ok": True, "known": True}))
        self.assertEqual((True, {(job, "succeeded") for job in jobs}), (done, set(sent)))

    def test_without_a_saved_run_the_call_is_charged_at_once(self):
        blocked = self.data / "file"
        blocked.write_text("x")
        self.assertEqual("", self.run_of("task_2", data_dir=blocked))
        self.assertEqual("", self.run_of("task_2", account=""))
        billing_outbox.finish(self.data, "never_called_ai", "succeeded")
        self.assertEqual((True, []), self.send())

    def test_the_background_sender_keeps_trying_and_new_calls_never_wait_for_it(self):
        self.later.stop()
        try:
            answers, entered, release = [("later", None), ("later", None)], threading.Event(), threading.Event()

            def post(_body):
                if answers:
                    return answers.pop()
                entered.set()
                release.wait(5)
                return "ok", {"ok": True, "known": True}

            with mock.patch.dict(os.environ, {"XIAOXI_PROVIDER_ACCOUNT": "a"}), mock.patch.object(billing_outbox, "_post", side_effect=post), \
                    mock.patch.object(billing_outbox, "RETRY_SECONDS", (0.01,)):
                billing_outbox.open_run(self.data, "task_1")
                billing_outbox.finish(self.data, "task_1", "succeeded")
                self.assertTrue(entered.wait(5))
                started = time.monotonic()
                billing_outbox.open_run(self.data, "task_2")
                billing_outbox.finish(self.data, "task_2", "failed")
                self.assertLess(time.monotonic() - started, 2, "work does not wait for a slow gateway")
                release.set()
                deadline = time.time() + 5
                while (list((self.data / "billing-outbox").glob("*.json")) or billing_outbox._sender) and time.time() < deadline:
                    time.sleep(0.02)
                self.assertEqual([], list((self.data / "billing-outbox").glob("*.json")))
        finally:
            self.later.start()

    def test_the_report_reaches_the_gateway(self):
        _Recorder.received = []
        server = HTTPServer(("127.0.0.1", 0), _Recorder)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            env = {"XIAOXI_PROVIDER_GATEWAY_ORIGIN": f"http://127.0.0.1:{server.server_port}", "XIAOXI_PROVIDER_ACCOUNT": "a",
                   "XIAOXI_PROVIDER_GATEWAY_TOKEN": "t" * 40, "XIAOXI_PROVIDER_GATEWAY_CA_PEM": ""}
            with mock.patch.dict(os.environ, env):
                job = billing_outbox.open_run(self.data, "task_9")
                billing_outbox.finish(self.data, "task_9", "succeeded")
                self.assertTrue(billing_outbox.send(self.data))
        finally:
            server.shutdown()
            server.server_close()
        self.assertEqual([("/v1/provider-gateway/billing/settle", "Bearer " + "t" * 40,
                           {"jobId": job, "outcome": "succeeded", "durable": True})], _Recorder.received)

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
