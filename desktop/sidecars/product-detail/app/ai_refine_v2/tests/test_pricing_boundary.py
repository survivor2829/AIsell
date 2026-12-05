"""Quotes must guard the real entry, not merely label a finished paid result."""
import json
import time
from unittest.mock import Mock

import pytest

from ai_refine_v2 import pipeline_runner as runner, pricing, refine_planner


def quote():
    return {"version": 1, "checked_at": time.time(), "image_unit_cny": 1.6872,
            "image_model": "gpt-image-2", "image_resolution": "1K",
            "planner_per_million_cny": {"input": 2, "cache": .04, "output": 8}}


def test_actual_screen_count_and_missing_quote_stop_before_image_post(tmp_path, monkeypatch):
    from ai_refine_v2 import refine_generator
    calls = Mock()
    monkeypatch.setattr(refine_generator, "generate_v2", calls)
    monkeypatch.setattr(pricing, "read_quote", lambda **kw: quote())
    monkeypatch.setattr("pricing_config.MAX_REFINE_COST_PER_RUN", 5)
    planning = {"screens": [{}, {}, {}]}
    with pytest.raises(pricing.PricingRequired, match="超过单次上限"):
        runner._run_real_generator_v2(planning, "unused", "key", tmp_path, lambda *a: None)
    calls.assert_not_called()
    costs = pricing.CostJournal(tmp_path).summary()
    assert costs["estimated_cny"] == 5.0616
    assert costs["actual_cny"] is None
    assert costs["reserved_cny"] == 0


def test_batch_estimate_uses_the_new_task_profile(monkeypatch):
    import pricing_config
    from ai_refine_v2.image_profile import DEFAULT_PROFILE
    fetch = Mock(return_value=quote())
    monkeypatch.setattr(pricing, "read_quote", fetch)
    assert pricing_config.compute_estimate(1)["ready"] is True
    fetch.assert_called_once_with(image_profile=DEFAULT_PROFILE)


def test_planner_timeout_cannot_be_reposted_after_restart(tmp_path, monkeypatch):
    remote = Mock(side_effect=TimeoutError())
    monkeypatch.setattr(refine_planner, "_http_post_deepseek", remote)
    payload = {"messages": [{"role": "user", "content": "清洁机"}], "max_tokens": 2000}
    for _ in range(2):
        with pytest.raises(pricing.RequestOutcomeUnknown):
            pricing.CostJournal(tmp_path).planner_call(quote(), payload, "never-log")
    assert remote.call_count == 1
    state = pricing.CostJournal(tmp_path).summary()
    assert state["reserved_cny"] > 0 and state["actual_cny"] is None
    assert "never-log" not in (tmp_path / "_costs.json").read_text()


def test_planner_usage_and_images_are_estimates_not_bills(tmp_path, monkeypatch):
    monkeypatch.setattr(refine_planner, "_http_post_deepseek", lambda *a: {
        "id": "req-1", "usage": {"prompt_tokens": 100, "completion_tokens": 500},
        "choices": [{"message": {"content": "{}"}}]})
    ledger = pricing.CostJournal(tmp_path)
    ledger.planner_call(quote(), {"messages": [], "max_tokens": 600}, "key")
    ledger.set_plan(quote(), 2)
    def submit(*args, **kwargs):
        assert ledger.load()["image_count"] == 2
        assert ledger.summary()["reserved_cny"] == quote()["image_unit_cny"]
        return "https://result.invalid/image"
    ledger.image_call(quote(), submit, "prompt")
    summary = ledger.summary()
    assert summary["pending_bill_cny"] > 1.6872
    assert summary["actual_cny"] is None and summary["reserved_cny"] == 0
    assert ledger.load()["operations"]["planner"]["usage"]["completion_tokens"] == 500


def test_planner_receipt_recovers_after_timeout_without_post(tmp_path, monkeypatch):
    monkeypatch.setattr(refine_planner, "_planner_receipt_origin", lambda: "https://gateway.invalid")
    journal = pricing.CostJournal(tmp_path)
    body = {"messages": [], "max_tokens": 100}
    def timeout(payload, key, operation_id):
        assert journal.load()["operations"]["planner"]["gateway_operation_id"] == operation_id
        assert json.loads((tmp_path / "_planner_request.json").read_text()) == body
        raise TimeoutError("never-log-secret")
    post = Mock(side_effect=timeout)
    monkeypatch.setattr(refine_planner, "_http_post_deepseek", post)
    with pytest.raises(pricing.RequestOutcomeUnknown):
        journal.planner_call(quote(), body, "never-log-secret")
    get = Mock(side_effect=[None, {"id": "original", "choices": [{"message": {"content": "{}"}}]}])
    monkeypatch.setattr(refine_planner, "_query_deepseek_receipt", get)
    assert pricing.CostJournal(tmp_path).query_planner_response("key") == "pending"
    assert pricing.CostJournal(tmp_path).query_planner_response("key") == "recovered"
    assert pricing.CostJournal(tmp_path).planner_call(None, body, "key")["id"] == "original"
    assert post.call_count == 1
    assert "never-log-secret" not in journal.path.read_text()


def test_receipt_http_error_is_redacted_and_cannot_repurchase(tmp_path, monkeypatch):
    import io
    import urllib.error
    monkeypatch.setattr(refine_planner, "_planner_receipt_origin", lambda: "https://gateway.invalid")
    error = lambda: urllib.error.HTTPError("https://secret.invalid/token", 503, "secret",
        {"X-Xiaoxi-Error-Origin": "gateway_transport"}, io.BytesIO(b'{"error":"provider_unavailable","message":"secret"}'))
    post = Mock(side_effect=error())
    monkeypatch.setattr(refine_planner, "_http_post_deepseek", post)
    journal = pricing.CostJournal(tmp_path)
    for _ in range(2):
        with pytest.raises(pricing.RequestOutcomeUnknown):
            journal.planner_call(quote(), {"messages": [], "max_tokens": 100}, "secret")
    monkeypatch.setattr(refine_planner, "_query_deepseek_receipt", Mock(side_effect=error()))
    assert journal.query_planner_response("secret") == "outcome_unknown"
    entry = journal.load()["operations"]["planner"]
    assert entry["request_error"]["http_status"] == 503
    assert entry["query_error"]["code"] == "provider_unavailable"
    assert "secret" not in journal.path.read_text()
    assert post.call_count == 1


def test_legacy_unknown_receipt_never_queries_or_posts(tmp_path, monkeypatch):
    journal = pricing.CostJournal(tmp_path)
    journal.begin("planner", quote(), .1)
    journal.finish("planner", "outcome_unknown")
    get = Mock(side_effect=AssertionError("legacy has no receipt ID"))
    monkeypatch.setattr(refine_planner, "_query_deepseek_receipt", get)
    assert journal.query_planner_response("key") == "receipt_unavailable"
    get.assert_not_called()


def test_query_route_recovers_text_without_entering_paid_workers(tmp_path, monkeypatch):
    from types import SimpleNamespace
    task = tmp_path / "text-query"
    task.mkdir()
    journal = pricing.CostJournal(task)
    journal.begin("planner", quote(), .1, gateway_operation_id="a" * 32, gateway_origin="https://gateway.invalid")
    journal.finish("planner", "outcome_unknown")
    monkeypatch.setattr(runner, "_OUTPUT_BASE", tmp_path)
    monkeypatch.setattr(runner, "_TASKS", {task.name: runner.TaskState(task.name, status="outcome_unknown")})
    monkeypatch.setattr(runner, "_RECOVERY_TASK_IDS", set())
    monkeypatch.setattr(refine_planner, "_planner_receipt_origin", lambda: "https://gateway.invalid")
    monkeypatch.setattr(refine_planner, "_query_deepseek_receipt", Mock(return_value={"id": "original", "choices": [{}]}))
    monkeypatch.setattr(runner, "_pricing_resume_worker", Mock(side_effect=AssertionError("no paid continuation")))
    monkeypatch.setattr(runner.threading, "Thread", lambda target, args, **kw: SimpleNamespace(start=lambda: target(*args)))
    runner.start_task_recovery(task.name, "image-key", "text-key", query_only=True)
    assert runner.get_task_status(task.name)["status"] == "recovery_required"
    assert journal.saved_planner_response()["id"] == "original"
    runner._pricing_resume_worker.assert_not_called()


@pytest.mark.parametrize("case,stage,http_status", [
    ("invalid_reference", "reference_prepare", None),
    ("upload_rejected", "reference_upload", 401),
    ("upload_unavailable", "reference_upload", 503),
    ("submit_rejected", "submit", 403),
    ("submit_unavailable", "submit", 503),
    ("submit_timeout", "submit", None),
    ("poll_timeout", "poll", None),
])
def test_image_journal_preserves_submission_boundary_and_safe_diagnostic(tmp_path, monkeypatch, case, stage, http_status):
    import ai_image_apimart as adapter
    secret = "never-log-this-key-or-response"
    with adapter._UPLOAD_CACHE_LOCK:
        adapter._UPLOAD_CACHE.clear()
    monkeypatch.setenv("REFINE_API_BASE_URL", "https://provider.invalid/v1")
    monkeypatch.setattr(adapter, "_MAX_CONSECUTIVE_POLL_ERRORS", 1)
    monkeypatch.setattr(adapter.time, "sleep", lambda _: None)
    monkeypatch.setattr(adapter, "_http_post_image_upload", lambda *a, **kw:
                        (401 if case == "upload_rejected" else 503, {"message": secret}) if case.startswith("upload_") else (200, {"url": "https://cdn.invalid/ref"}))
    def submit(*a, **kw):
        if case == "submit_timeout":
            raise TimeoutError(secret)
        if case == "submit_unavailable":
            return 503, {"message": secret}
        return (403, {"message": secret}) if case == "submit_rejected" else (200, {"data": [{"task_id": "original-task"}]})
    post = Mock(side_effect=submit)
    monkeypatch.setattr(adapter, "_http_post_json", post)
    monkeypatch.setattr(adapter, "_http_get_json", Mock(side_effect=TimeoutError(secret)))
    reference = "data:image/png;base64,YQ==" if case.startswith("upload_") else "https://cdn.invalid/ref"
    if case == "invalid_reference":
        reference = "data:image/png;base64,invalid!"
    ledger = pricing.CostJournal(tmp_path)
    ledger.set_plan(quote(), 2)
    with pytest.raises(Exception):
        ledger.image_call(quote(), adapter.default_api_call, "prompt", reference, secret, block_id="hero")
    operation = ledger.load()["operations"]["image:1"]
    known_unsubmitted = case in {"invalid_reference", "upload_rejected", "upload_unavailable", "submit_rejected"}
    assert operation["status"] == ("failed" if known_unsubmitted else "outcome_unknown")
    assert operation.get("not_submitted", False) is known_unsubmitted
    assert operation["diagnostic"]["stage"] == stage
    assert operation["diagnostic"].get("http_status") == http_status
    assert ledger.summary()["reserved_cny"] == (0 if known_unsubmitted else quote()["image_unit_cny"])
    assert ledger.summary()["pending_bill_cny"] == 0
    assert secret not in ledger.path.read_text(encoding="utf-8")
    assert "https://cdn.invalid" not in json.dumps(operation.get("diagnostic"))
    assert bool(operation.get("provider_task_id")) is (case == "poll_timeout")
    assert post.call_count == (0 if case in {"invalid_reference", "upload_rejected", "upload_unavailable"} else 1)
    # After an unknown outcome nothing more is bought. A request that plainly never
    # reached the provider stops nothing: the next screen goes ahead.
    again = Mock(return_value="https://cdn.invalid/next.png")
    if known_unsubmitted:
        assert pricing.CostJournal(tmp_path).image_call(quote(), again, "prompt", block_id="next") == "https://cdn.invalid/next.png"
        again.assert_called_once()
    else:
        with pytest.raises(Exception):
            pricing.CostJournal(tmp_path).image_call(quote(), again, "prompt")
        again.assert_not_called()


def test_a_plainly_failed_screen_gets_one_more_try_and_an_unknown_one_none(tmp_path):
    from ai_image_apimart import APIMartTaskFailed
    ledger = pricing.CostJournal(tmp_path)
    ledger.set_plan(quote(), 2)
    with pytest.raises(APIMartTaskFailed):
        ledger.image_call(quote(), Mock(side_effect=APIMartTaskFailed("provider failed")), "prompt", block_id="s2")
    # The retry does not use up the other planned screen.
    assert ledger.image_call(quote(), Mock(return_value="https://cdn.invalid/s2.png"), "prompt", block_id="s2")
    assert ledger.image_call(quote(), Mock(return_value="https://cdn.invalid/s1.png"), "prompt", block_id="s1")
    # Two plain failures are the limit for one run; continuing the task tries again.
    other = pricing.CostJournal(tmp_path / "other")
    other.set_plan(quote(), 1)
    for _ in range(2):
        with pytest.raises(APIMartTaskFailed):
            other.image_call(quote(), Mock(side_effect=APIMartTaskFailed("provider failed")), "prompt", block_id="s1")
    third = Mock()
    with pytest.raises(pricing.RequestOutcomeUnknown):
        other.image_call(quote(), third, "prompt", block_id="s1")
    third.assert_not_called()
    assert other.image_call(quote(), Mock(return_value="https://cdn.invalid/ok.png"), "prompt",
                            block_id="s1", retry_not_submitted=True)


def test_untyped_local_exception_is_not_assumed_free(tmp_path):
    ledger = pricing.CostJournal(tmp_path)
    ledger.set_plan(quote(), 1)
    with pytest.raises(pricing.RequestOutcomeUnknown):
        ledger.image_call(quote(), Mock(side_effect=TypeError("sensitive request content")))
    operation = ledger.load()["operations"]["image:1"]
    assert operation["status"] == "outcome_unknown"
    assert operation.get("not_submitted") is not True
    assert operation["diagnostic"] == {"error_type": "TypeError", "stage": "unknown"}
    assert "sensitive request content" not in ledger.path.read_text(encoding="utf-8")


def test_missing_quote_preserves_input_and_stops_planner(tmp_path, monkeypatch):
    monkeypatch.setattr(runner, "_OUTPUT_BASE", tmp_path)
    task = "noquote"
    runner._TASKS[task] = runner.TaskState(task_id=task, user_id=3)
    planner = Mock()
    monkeypatch.setattr(refine_planner, "plan_v2", planner)
    monkeypatch.setattr(pricing, "read_quote", Mock(side_effect=pricing.PricingRequired("报价不可用")))
    runner._worker_v2(task, "产品资料", "product.png", "产品", "key", "key")
    planner.assert_not_called()
    runner._TASKS.pop(task)
    state = runner.get_task_status(task)
    assert state["status"] == "pricing_required" and state["user_id"] == 3
    assert json.loads((tmp_path / task / "_input.json").read_text(encoding="utf-8"))["product_text"] == "产品资料"


def test_new_worker_selects_automatic_planning_without_paying(tmp_path, monkeypatch):
    monkeypatch.setattr(runner, '_OUTPUT_BASE', tmp_path)
    task = 'automatic-entry'
    runner._TASKS[task] = runner.TaskState(task_id=task, user_id=1)
    monkeypatch.setattr(pricing, 'read_quote', Mock(return_value=quote()))
    monkeypatch.setattr(runner, '_preflight_before_paid_planner', Mock())
    planner = Mock(side_effect=pricing.PricingRequired('offline stop before model transport'))
    monkeypatch.setattr(refine_planner, 'plan_v2', planner)
    images = Mock(side_effect=AssertionError('no image call'))
    monkeypatch.setattr(runner, '_run_real_generator_v2', images)
    runner._worker_v2(task, '设备原始资料', 'reference.png', '设备', 'offline', 'offline')
    assert json.loads((tmp_path / task / '_quality_policy.json').read_text())['version'] == 16
    assert planner.call_args.kwargs['require_automatic_visual'] is True
    assert planner.call_args.kwargs['require_copy_edit'] is False
    assert planner.call_args.kwargs['allow_visual_advisories'] is True
    assert planner.call_args.kwargs['repair_unsupported_captions'] is True
    assert planner.call_args.kwargs['max_retries'] == 0
    images.assert_not_called()
    runner._TASKS.pop(task, None)


def test_resuming_preserved_plan_does_not_pay_planner_again(tmp_path, monkeypatch):
    monkeypatch.setattr(runner, "_OUTPUT_BASE", tmp_path)
    task = "priced-plan"
    directory = tmp_path / task
    directory.mkdir()
    planning = {"planning_version": refine_planner.PLANNING_VERSION, "screens": [{"title": "卖点"}]}
    (directory / "_planning.json").write_text(json.dumps(planning))
    runner._TASKS[task] = runner.TaskState(task_id=task, user_id=1)
    planner = Mock()
    monkeypatch.setattr(refine_planner, "plan_v2", planner)
    images = Mock(side_effect=pricing.PricingRequired("still unavailable"))
    monkeypatch.setattr(runner, "_run_real_generator_v2", images)
    runner._worker_v2(task, "资料", "image.png", "产品", "key", "key")
    planner.assert_not_called()
    assert images.call_args.args[0] == planning


def test_supplier_balance_refusal_says_api_balance_and_allows_a_later_retry(tmp_path, monkeypatch):
    # 2026-11-16: DeepSeek answered 402 "Insufficient Balance"; customers saw "策划请求结果不明".
    import io
    import urllib.error
    body = b'{"error":{"message":"Insufficient Balance (request_id: x)","type":"insufficient_balance_error","code":"invalid_request_error"}}'
    refused = urllib.error.HTTPError("https://gateway.invalid/deepseek", 402, "Payment Required", {}, io.BytesIO(body))
    post = Mock(side_effect=[refused, {"id": "after-top-up", "choices": [], "usage": {}}])
    monkeypatch.setattr(refine_planner, "_http_post_deepseek", post)
    journal = pricing.CostJournal(tmp_path)
    with pytest.raises(pricing.ProviderBalanceInsufficient) as raised:
        journal.planner_call(quote(), {"messages": [], "max_tokens": 100}, "key")
    assert "API余额不足" in str(raised.value)
    entry = journal.load()["operations"]["planner"]
    assert entry["status"] == "failed" and entry["not_submitted"] is True
    assert "Insufficient" not in journal.path.read_text()
    # Nothing was bought, so once the account is topped up the same task can plan again.
    assert journal.planner_call(quote(), {"messages": [], "max_tokens": 100}, "key")["id"] == "after-top-up"
    assert post.call_count == 2


def test_customer_credit_and_other_rejections_keep_their_own_meaning():
    from provider_balance import balance_message, API_BALANCE_MESSAGE, CREDIT_MESSAGE

    assert balance_message(b'{"error":"credit_exhausted"}') == CREDIT_MESSAGE
    assert balance_message({"code": "Arrearage", "message": "Access denied"}) == API_BALANCE_MESSAGE
    assert balance_message("insufficient_user_quota") == API_BALANCE_MESSAGE
    assert balance_message('{"error":"rate_limit"}') == ""
    assert balance_message({"error": {"code": "invalid_api_key"}}) == ""


def test_customer_credit_refusal_has_its_own_code(tmp_path, monkeypatch):
    import io
    import urllib.error
    refused = urllib.error.HTTPError("https://gateway.invalid", 402, "x", {}, io.BytesIO(b'{"error":"credit_exhausted"}'))
    monkeypatch.setattr(refine_planner, "_http_post_deepseek", Mock(side_effect=refused))
    with pytest.raises(pricing.ProviderBalanceInsufficient) as raised:
        pricing.CostJournal(tmp_path).planner_call(quote(), {"messages": [], "max_tokens": 100}, "key")
    assert raised.value.code == "AI_REFINE_CREDIT_EXHAUSTED" and "算力" in str(raised.value)


def test_balance_text_on_a_5xx_stays_outcome_unknown(tmp_path, monkeypatch):
    import io
    import urllib.error
    refused = urllib.error.HTTPError("https://gateway.invalid", 502, "x", {}, io.BytesIO(b"Insufficient Balance"))
    monkeypatch.setattr(refine_planner, "_http_post_deepseek", Mock(side_effect=refused))
    with pytest.raises(pricing.RequestOutcomeUnknown):
        pricing.CostJournal(tmp_path).planner_call(quote(), {"messages": [], "max_tokens": 100}, "key")


def test_a_poll_timeout_keeps_its_task_and_is_marked_only_slow(tmp_path):
    # 2026-11-17: a submitted image still generating after the poll limit is only slow; the
    # generator lets the other screens continue and recovery polls the same task again.
    from ai_image_apimart import APIMartOutcomeUnknown
    ledger = pricing.CostJournal(tmp_path)
    ledger.set_plan(quote(), 2)
    timeout = APIMartOutcomeUnknown("task_slow", "APIMart 任务超时未完成", stage="poll")
    timeout.poll_reason = "timeout"
    with pytest.raises(pricing.RequestOutcomeUnknown) as raised:
        ledger.image_call(quote(), Mock(side_effect=timeout), "prompt", block_id="s2")
    assert raised.value.slow_submitted_task is True
    assert raised.value.provider_task_id == "task_slow"
    operation = next(op for op in ledger.load()["operations"].values() if op.get("block_id") == "s2")
    assert operation["status"] == "outcome_unknown" and operation["provider_task_id"] == "task_slow"
    unsent = pricing.CostJournal(tmp_path / "unsent")
    unsent.set_plan(quote(), 1)
    with pytest.raises(pricing.RequestOutcomeUnknown) as raised:
        unsent.image_call(quote(), Mock(side_effect=APIMartOutcomeUnknown("", "提交响应不明", stage="submit")), "prompt")
    assert raised.value.slow_submitted_task is False


def test_a_slow_screen_through_the_journal_lets_every_other_screen_be_generated(tmp_path):
    # Review 2026-11-17: the journal itself refused every later screen once any screen was
    # outcome_unknown, so a slow image still stopped the page. Run the generator through
    # CostJournal.image_call as the pipeline does.
    import threading
    from ai_image_apimart import APIMartOutcomeUnknown
    from ai_refine_v2.refine_generator import generate_v2
    from ai_refine_v2.tests.test_refine_generator_v2 import _v2_planning
    ledger = pricing.CostJournal(tmp_path)
    ledger.set_plan(quote(), 6)
    called, lock = [], threading.Lock()

    def provider(prompt, *args, lifecycle_callback=None, **kwargs):
        screen = next(i for i in range(1, 7) if f"「屏{i}」" in prompt)
        with lock:
            called.append(screen)
        if screen == 2:
            slow = APIMartOutcomeUnknown("task_slow", "APIMart 任务超时未完成", stage="poll")
            slow.poll_reason = "timeout"
            raise slow
        return f"https://cdn.invalid/{screen}.png"

    def wrapped(prompt, *args, lifecycle_callback=None, block_id="", **kwargs):
        return ledger.image_call(quote(), provider, prompt, block_id=block_id, lifecycle_callback=lifecycle_callback)

    with pytest.raises(pricing.RequestOutcomeUnknown) as raised:
        generate_v2(_v2_planning(n=6), api_key="test", api_call_fn=wrapped,
                    max_retries_hero=0, max_retries_sp=0, concurrency=1)
    assert raised.value.slow_submitted_task is True
    assert sorted(called) == [1, 2, 3, 4, 5, 6], "every other screen is still generated"
    operations = [op for name, op in ledger.load()["operations"].items() if name.startswith("image:")]
    assert sorted(op["status"] for op in operations) == ["completed"] * 5 + ["outcome_unknown"]
    assert runner._only_slow_screens_unknown(tmp_path, raised.value) is True

    # An uncertain purchase still stops the screens after it.
    other = pricing.CostJournal(tmp_path / "uncertain")
    other.set_plan(quote(), 6)
    called.clear()

    def uncertain(prompt, *args, **kwargs):
        screen = next(i for i in range(1, 7) if f"「屏{i}」" in prompt)
        called.append(screen)
        if screen == 2:
            raise APIMartOutcomeUnknown("", "提交响应不明", stage="submit")
        return f"https://cdn.invalid/{screen}.png"

    with pytest.raises(pricing.RequestOutcomeUnknown) as raised:
        generate_v2(_v2_planning(n=6), api_key="test", concurrency=1, max_retries_hero=0, max_retries_sp=0,
                    api_call_fn=lambda prompt, *a, lifecycle_callback=None, block_id="", **kw:
                        other.image_call(quote(), uncertain, prompt, block_id=block_id, lifecycle_callback=lifecycle_callback))
    assert raised.value.slow_submitted_task is False
    assert len(called) <= 3, "screens after an uncertain purchase are not bought"
    assert runner._only_slow_screens_unknown(tmp_path / "uncertain", raised.value) is False


def test_journal_write_waits_out_a_reader_holding_the_file(tmp_path, monkeypatch):
    # CI 2026-12-03: Windows refused the replace while the status poll read _costs.json,
    # and a paid screen became "outcome unknown". A brief hold is waited out; a lasting one still fails.
    import os
    real_replace = os.replace
    refusals = {"left": 2}

    def busy_replace(source, target):
        if refusals["left"] > 0:
            refusals["left"] -= 1
            raise PermissionError(5, "Access is denied")
        return real_replace(source, target)

    monkeypatch.setattr(pricing.os, "replace", busy_replace)
    monkeypatch.setattr(pricing.time, "sleep", lambda _seconds: None)
    target = tmp_path / "_costs.json"
    pricing._write(target, {"version": 1, "operations": {}})
    assert json.loads(target.read_text(encoding="utf-8")) == {"version": 1, "operations": {}}
    assert refusals["left"] == 0
    assert not list(tmp_path.glob(".*.tmp")), "no temporary file is left behind"

    refusals["left"] = 10_000
    with pytest.raises(PermissionError):
        pricing._write(target, {"version": 1, "operations": {"x": 1}})
    assert json.loads(target.read_text(encoding="utf-8")) == {"version": 1, "operations": {}}
    assert not list(tmp_path.glob(".*.tmp"))
