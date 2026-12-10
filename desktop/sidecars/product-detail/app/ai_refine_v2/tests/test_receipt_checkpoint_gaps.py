"""Process exits between journal and pipeline writes must not lose paid work."""
from types import SimpleNamespace
from unittest.mock import Mock
import io
import json
import urllib.error

import pytest
from PIL import Image

from ai_refine_v2 import pipeline_runner as runner, pricing, refine_planner
from ai_refine_v2.tests.test_product_driven_planning import TEXT, sample, response
from ai_refine_v2.tests.test_pricing_boundary import quote


@pytest.fixture
def task(tmp_path, monkeypatch):
    monkeypatch.setattr(runner, "_OUTPUT_BASE", tmp_path)
    monkeypatch.setattr(runner, "_TASKS", {})
    monkeypatch.setattr(runner, "_RECOVERY_TASK_IDS", set())
    monkeypatch.setenv("V2_ALLOW_REAL_API", "true")
    directory = tmp_path / "interrupted"
    directory.mkdir()
    runner._atomic_write_json(directory / "_input.json", {
        "product_text": TEXT, "product_title": "清洁机器人", "product_image_url": "",
        "schema_mode": "v2", "user_id": 73,
    })
    return directory


def test_recovered_result_category_comes_from_original_task(task, monkeypatch):
    inputs = runner._read_json(task / "_input.json")
    runner._atomic_write_json(task / "_input.json", {**inputs, "product_category": "设备类"})
    state = runner._with_costs(task.name, {"status": "success", "user_id": 73, "assembled_url": "/saved.png"})
    import app as application
    monkeypatch.setattr(application, "current_user", SimpleNamespace(id=73, is_admin=False))
    monkeypatch.setattr(runner, "get_task_status", lambda _: state)
    save = Mock(return_value={})
    monkeypatch.setattr(application, "save_workspace_result", save)
    with application.app.test_request_context(method="POST", json={"product_category": "耗材类"}):
        application.workspace_result_save_ai_refine_v2.__wrapped__(task.name)
    assert save.call_args.args[2]["product_category"] == "设备类"


def test_automatic_recovery_cannot_buy_images_from_saved_planning(task, monkeypatch):
    ledger = pricing.CostJournal(task)
    ledger.begin("planner", quote(), .03)
    ledger.finish("planner", "completed")
    runner._atomic_write_json(task / "_planning.json", sample())
    start = Mock(side_effect=AssertionError("automatic recovery must never start paid planning"))
    monkeypatch.setattr(runner.threading, "Thread", start)
    with pytest.raises(ValueError, match="自动恢复"):
        runner.start_task_recovery(task.name, "image-key", query_only=True)
    import app as application
    monkeypatch.setattr(application, "current_user", SimpleNamespace(id=73, is_admin=False))
    monkeypatch.setattr(application, "_get_gpt_image_key", lambda user: ("image-key", "fixture"))
    with application.app.test_request_context(method="POST", json={"query_only": True}):
        response, status = application.ai_refine_v2_recover.__wrapped__(task.name)
    assert status == 409
    assert response.json["code"] == "AI_REFINE_CONFIRM_CONTINUATION_REQUIRED"
    start.assert_not_called()


@pytest.mark.parametrize("saved", ["response", "response_before_finish", "plan"])
def test_resume_paid_planner_without_rebuying_or_losing_owner(task, monkeypatch, saved):
    import ai_image_apimart as adapter
    upload = Mock(side_effect=AssertionError("existing paid task must not preflight/upload again"))
    monkeypatch.setattr(adapter, "upload_data_url", upload)
    monkeypatch.setattr(runner.threading, "Thread", lambda *, target, args, **kw:
                        SimpleNamespace(start=lambda: target(*args)))
    ledger = pricing.CostJournal(task)
    ledger.begin("planner", quote(), .03)
    runner._atomic_write_json(task / ("_planning.json" if saved == "plan" else "_planner_response.json"),
                              sample() if saved == "plan" else response(sample()))
    if saved != "response_before_finish":
        ledger.finish("planner", "completed")
    remote = Mock(side_effect=AssertionError("must not purchase planner again"))
    monkeypatch.setattr(refine_planner, "_http_post_deepseek", remote)
    images = Mock(side_effect=pricing.PricingRequired("image quote unavailable"))
    monkeypatch.setattr(runner, "_run_real_generator_v2", images)
    assert runner.get_task_status(task.name)["user_id"] == 73
    # Exercise the actual endpoint: outcome_unknown supplies no planner key.
    import app as application
    monkeypatch.setattr(application, "current_user", SimpleNamespace(id=73, is_admin=False))
    monkeypatch.setattr(application, "_get_gpt_image_key", lambda user: ("image-key", "fixture"))
    planner_key = Mock(side_effect=AssertionError("saved response needs no planner credentials"))
    monkeypatch.setattr(application, "_get_deepseek_key", planner_key)
    with application.app.test_request_context(method="POST"):
        _, status = application.ai_refine_v2_recover.__wrapped__(task.name)
    assert status == 202
    planner_key.assert_not_called()
    state = runner.get_task_status(task.name)
    assert state["status"] == "pricing_required"
    assert state["mode"] == "real"
    assert state["user_id"] == 73
    assert images.call_count == 1
    assert images.call_args.args[0]["screens"] == sample()["screens"]
    remote.assert_not_called()
    assert list(ledger.load()["operations"]) == ["planner"]
    upload.assert_not_called()


@pytest.mark.parametrize("schema", ["v1", "v2"])
@pytest.mark.parametrize("paid", [True, False])
def test_saved_plan_mode_tracks_receipt_not_current_planner_key(task, monkeypatch, schema, paid):
    plan = sample() if schema == "v2" else {"product_meta": {"name": "产品"}, "planning": {"block_order": ["hero"]}}
    runner._atomic_write_json(task / "_planning.json", plan)
    if paid:
        ledger = pricing.CostJournal(task)
        ledger.begin("planner", quote(), .03)
        ledger.finish("planner", "completed")
    runner._TASKS[task.name] = runner.TaskState(task_id=task.name, user_id=73)
    remote = Mock(side_effect=AssertionError("saved plan must not repurchase planner"))
    monkeypatch.setattr(refine_planner, "_http_post_deepseek", remote)
    count = len(plan.get("screens") or ["hero"])
    blocks = [{"block_id": str(i), "success": True, "raw_url": "https://example.invalid/image.jpg"} for i in range(count)]
    def assemble(directory, *_):
        Image.effect_noise((600, 800), 40).convert("RGB").save(directory / "assembled.png")
        return "/static/ai_refine_v2/interrupted/assembled.png"
    monkeypatch.setattr(runner, "_run_real_generator_v2" if schema == "v2" else "_run_real_generator", lambda *_: (blocks, .3))
    monkeypatch.setattr(runner, "_run_assembler_v2" if schema == "v2" else "_run_assembler", assemble)
    # A cached mock plan remains mock even if a planner key becomes available later.
    runner._worker(task.name, TEXT, "", "产品", "" if paid else "planner-key", "image-key", mode=schema)
    state = runner.get_task_status(task.name)
    assert state["status"] == "success", state.get("error")
    assert state["mode"] == ("real" if paid else "partial-mock")
    assert runner._read_json(task / "_summary.json")["mode"] == state["mode"]
    remote.assert_not_called()


def test_recover_endpoint_still_rejects_another_owner(task, monkeypatch):
    import app as application
    from werkzeug.exceptions import Forbidden
    pricing.CostJournal(task).begin("planner", quote(), .03)
    runner._atomic_write_json(task / "_planner_response.json", response(sample()))
    monkeypatch.setattr(application, "current_user", SimpleNamespace(id=74, is_admin=False))
    recover = Mock()
    monkeypatch.setattr(runner, "start_task_recovery", recover)
    with application.app.test_request_context(method="POST"), pytest.raises(Forbidden):
        application.ai_refine_v2_recover.__wrapped__(task.name)
    recover.assert_not_called()


def test_reference_upload_503_stays_known_unsubmitted_after_restart(task, monkeypatch):
    import ai_image_apimart as adapter
    monkeypatch.setenv("XIAOXI_PROVIDER_GATEWAY_ORIGIN", "https://gateway.invalid")
    monkeypatch.setenv("REFINE_API_BASE_URL", "https://gateway.invalid/v1/provider-gateway/apimart")
    monkeypatch.setattr("pricing_config.MAX_REFINE_COST_PER_RUN", 30)
    monkeypatch.setattr(pricing, "read_quote", lambda **kw: quote())
    monkeypatch.setattr(adapter.time, "sleep", lambda _: None)
    monkeypatch.setattr(adapter, "_http_post_image_upload", lambda *a, **kw: (503, {"error": "provider_unavailable"}))
    post = Mock(side_effect=AssertionError("upload failed: generation must never be submitted"))
    monkeypatch.setattr(adapter, "_http_post_json", post)
    with adapter._UPLOAD_CACHE_LOCK:
        adapter._UPLOAD_CACHE.clear()
    runner._atomic_write_json(task / "_planning.json", sample())
    ledger = pricing.CostJournal(task)
    ledger.begin("planner", quote(), .03)
    ledger.finish("planner", "completed")
    reference = task / "reference.png"
    Image.new("RGB", (80, 80), "#78ab12").save(reference)
    runner._TASKS[task.name] = runner.TaskState(task_id=task.name, user_id=73)
    runner._worker_v2(task.name, TEXT, str(reference), "产品", "", "image-key")
    assert runner.get_task_status(task.name)["status"] == "recovery_required"
    runner._TASKS.clear()
    assert runner.get_task_status(task.name)["status"] == "recovery_required"
    assert runner._recover_task(task.name, "image-key")["status"] == "recovery_required"
    post.assert_not_called()
    assert ledger.load()["operations"]["image:1"]["not_submitted"] is True
    assert ledger.load()["operations"]["image:1"]["gateway_operation_id"]
    assert ledger.summary()["reserved_cny"] == 0
    assert ledger.summary()["pending_bill_cny"] == .03
    from ai_refine_v2 import refine_generator
    inputs = runner._read_json(task / "_input.json")
    runner._atomic_write_json(task / "_input.json", {**inputs, "product_image_url": str(reference)})
    submitted = []
    def generated(*args, lifecycle_callback, **kwargs):
        submitted.append(1)
        lifecycle_callback({"event": "submitted", "provider_task_id": f"paid-{len(submitted)}"})
        return f"https://example.invalid/{len(submitted)}.png"
    def download(url, destination, **kw):
        Image.effect_noise((120, 160), 40).convert("RGB").save(destination, format="PNG")
        return "system"
    monkeypatch.setattr(refine_generator, "_default_api_call", generated)
    monkeypatch.setattr(runner, "_download_image", download)
    result = runner._recover_task(task.name, "image-key", continue_missing=True)
    assert result["status"] == "success", result.get("error")
    assert len(submitted) == len(sample()["screens"])
    retried = ledger.load()["operations"]["image:1"]
    assert retried["previous_attempts"][0]["not_submitted"] is True
    assert retried["provider_task_id"] == "paid-1"


def checkpoint(task):
    runner._TASKS[task.name] = runner.TaskState(task_id=task.name, user_id=73, mode="real")
    runner._make_provider_checkpoint(task, [{"block_id": "hero", "is_hero": True}], 1, schema_mode="v2")
    runner._TASKS.clear()


@pytest.mark.parametrize("legacy_partial", [False, True, "without_journal"])
def test_resume_incomplete_plan_preserves_cover_and_buys_only_missing_screens(task, monkeypatch, legacy_partial):
    from ai_refine_v2 import refine_generator as generator
    import ai_image_apimart as adapter
    plan = sample()
    reference = task / "reference.png"
    Image.new("RGB", (120, 160), "green").save(reference)
    inputs = runner._read_json(task / "_input.json")
    runner._atomic_write_json(task / "_input.json", {**inputs, "product_image_url": str(reference)})
    runner._atomic_write_json(task / "_planning.json", plan)
    runner._TASKS[task.name] = runner.TaskState(task_id=task.name, user_id=73, mode="real")
    checkpoint_fn = runner._make_provider_checkpoint(task, generator._build_blocks_v2(plan), 4, schema_mode="v2")
    cover_id = generator._build_blocks_v2(plan)[0]["block_id"]
    journal = pricing.CostJournal(task)
    journal.set_plan(quote(), 4)
    journal.begin("image:1", quote(), .1, block_id=cover_id)
    journal.finish("image:1", "outcome_unknown", provider_task_id="paid-cover")
    checkpoint_fn(cover_id, {"event": "outcome_unknown", "provider_task_id": "paid-cover"})
    # A worker already dequeued when another screen times out is blocked before
    # begin()/POST. Its checkpoint must not invent an unknown paid request.
    blocked = generator._build_blocks_v2(plan)[1]
    purchase = Mock(side_effect=AssertionError("the unknown receipt must stop new purchases"))
    def guarded(*args, **kwargs):
        return journal.image_call(quote(), purchase, *args, **kwargs)
    with pytest.raises(pricing.RequestOutcomeUnknown):
        generator._generate_one_block_v2(blocked, generator._to_data_url(str(reference)), "key", guarded, 0, "medium", "3:4",
                                         lifecycle_callback=checkpoint_fn)
    purchase.assert_not_called()
    assert list(journal.load()["operations"]) == ["image:1"]
    assert runner._read_json(task / "_recovery.json")["blocks"][1]["provider_status"] == "cancelled"
    runner._TASKS.clear()
    monkeypatch.setattr(adapter, "poll_image_task", lambda *a, **kw: "https://example.invalid/cover.png")
    def download(url, destination, **kw):
        Image.effect_noise((120, 160), 40).convert("RGB").save(destination, format="PNG")
        return "system"
    monkeypatch.setattr(runner, "_download_image", download)
    posts = []
    def post(prompt, image, key, *, lifecycle_callback, **kw):
        posts.append(prompt)
        lifecycle_callback({"event": "submitted", "provider_task_id": f"new-{len(posts)}"})
        return f"https://example.invalid/{len(posts)}.png"
    monkeypatch.setattr(generator, "_default_api_call", post)
    def still_unknown(*args, **kwargs):
        raise adapter.APIMartOutcomeUnknown("paid-cover", "still running")
    monkeypatch.setattr(adapter, "poll_image_task", still_unknown)
    assert runner._recover_task(task.name, "key", continue_missing=True)["status"] == "outcome_unknown"
    assert posts == []
    monkeypatch.setattr(adapter, "poll_image_task", lambda *a, **kw: "https://example.invalid/cover.png")
    # Query-only recovery must preserve the cover without buying the other screens.
    result = runner._recover_task(task.name, "key")
    assert result["status"] == "recovery_required"
    assert result["success_count"] == 1
    assert result["progress_pct"] < 100
    assert posts == []
    cover = task / result["blocks"][0]["file"]
    original = cover.read_bytes()
    if legacy_partial:
        download("", task / "assembled.png")
        runner._atomic_write_json(task / "_summary.json", {
            **runner._read_json(task / "_recovery.json"), "terminal_status": "partial_success",
        })
    if legacy_partial == "without_journal":
        journal.path.unlink()
    runner._TASKS.clear()
    assert runner.get_task_status(task.name)["status"] == "recovery_required"
    monkeypatch.setattr(runner, "threading", SimpleNamespace(Lock=runner.threading.Lock,
        Thread=lambda *, target, args, **kw: SimpleNamespace(start=lambda: target(*args))))
    runner.start_task_recovery(task.name, "key")
    result = runner.get_task_status(task.name)
    assert result["status"] == "success", result.get("error")
    assert result["success_count"] == 4
    assert len(posts) == 3
    assert cover.read_bytes() == original
    assert runner._read_json(task / "_planning.json") == plan
    assert len(journal.load()["operations"]) == (3 if legacy_partial == "without_journal" else 4)
    # Reloading/repeating recovery of a completed task cannot buy again.
    runner._TASKS.clear()
    assert runner.get_task_status(task.name)["status"] == "success"
    with pytest.raises(ValueError):
        runner.start_task_recovery(task.name, "key")
    assert len(posts) == 3


def test_image_receipt_survives_exit_before_pipeline_checkpoint(task, monkeypatch):
    import ai_image_apimart
    checkpoint(task)
    ledger = pricing.CostJournal(task)
    ledger.set_plan(quote(), 1)
    class ProcessExit(BaseException):
        pass
    def post(*args, lifecycle_callback, **kwargs):
        lifecycle_callback({"event": "submitted", "provider_task_id": "paid-original"})
        pytest.fail("simulated process must have exited")
    def crash(event):
        raise ProcessExit()
    with pytest.raises(ProcessExit):
        ledger.image_call(quote(), post, block_id="hero", lifecycle_callback=crash)
    assert runner._read_json(task / "_recovery.json")["blocks"][0]["provider_task_id"] == ""
    poll = Mock(return_value={"data": {
        "status": "completed", "cost": .014, "credits_cost": .14,
        "usage": {"output_tokens": 123},
        "result": {"images": [{"url": ["https://example.invalid/paid-image.jpg"]}]},
    }})
    monkeypatch.setattr(ai_image_apimart, "_http_get_json", poll)
    def download(url, destination, **kwargs):
        Image.effect_noise((600, 800), 40).convert("RGB").save(destination)
        return "system"
    monkeypatch.setattr(runner, "_download_image", download)
    def assemble(directory, blocks):
        download("", directory / "assembled.png")
        return "/static/ai_refine_v2/interrupted/assembled.png"
    monkeypatch.setattr(runner, "_run_assembler_v2", assemble)
    state = runner._recover_task(task.name, "image-key")
    assert state["status"] == "success", state.get("error")
    assert state["user_id"] == 73
    assert "/tasks/paid-original?" in poll.call_args.args[0] and poll.call_count == 1
    operation = ledger.load()["operations"]["image:1"]
    assert operation["status"] == "completed"
    assert operation["provider_receipt"]["cost"] == .014
    assert operation["provider_receipt"]["credits_cost"] == .14
    assert operation["provider_receipt"]["usage"]["output_tokens"] == 123
    assert ledger.summary()["actual_cny"] is None


@pytest.mark.parametrize("block_id,provider_id", [("hero", ""), ("", "unmatched-paid-id"), ("wrong-block", "paid-id")])
def test_unmatched_or_missing_receipt_never_becomes_terminal(task, monkeypatch, block_id, provider_id):
    import ai_image_apimart
    checkpoint(task)
    ledger = pricing.CostJournal(task)
    ledger.set_plan(quote(), 1)
    ledger.begin("image:1", quote(), quote()["image_unit_cny"])
    ledger.finish("image:1", "submitting", block_id=block_id, provider_task_id=provider_id)
    poll = Mock(side_effect=AssertionError("no reliable receipt mapping"))
    monkeypatch.setattr(ai_image_apimart, "poll_image_task", poll)
    lookup = Mock(side_effect=AssertionError("legacy receipts have no gateway operation ID"))
    monkeypatch.setattr(ai_image_apimart, "recover_gateway_task_id", lookup)
    state = runner._recover_task(task.name, "image-key")
    assert state["status"] == "outcome_unknown"
    assert state["user_id"] == 73
    poll.assert_not_called()
    lookup.assert_not_called()
    assert "gateway_operation_id" not in ledger.load()["operations"]["image:1"]


def test_legacy_receipt_matches_provider_id_without_guessing_order(task):
    ledger = pricing.CostJournal(task)
    ledger.set_plan(quote(), 1)
    ledger.begin("image:1", quote(), quote()["image_unit_cny"])
    ledger.finish("image:1", "submitting", provider_task_id="old-task", raw_url="https://example.invalid/old.jpg")
    blocks = [{"block_id": "hero", "provider_task_id": "old-task"}]
    assert ledger.restore_receipts(blocks) == []
    assert blocks[0]["raw_url"].endswith("/old.jpg")


def test_generator_journals_stable_block_identity_before_post(task, monkeypatch):
    from ai_refine_v2 import refine_generator
    reference = task / "product.jpg"
    Image.new("RGB", (100, 100), "#55ad81").save(reference)
    runner._TASKS[task.name] = runner.TaskState(task_id=task.name, user_id=73)
    def post(*args, lifecycle_callback, **kwargs):
        operations = pricing.CostJournal(task).load()["operations"]
        assert all(op.get("block_id") for op in operations.values())
        lifecycle_callback({"event": "submitted", "provider_task_id": str(len(operations))})
        return "https://example.invalid/image.jpg"
    monkeypatch.setattr(refine_generator, "_default_api_call", post)
    monkeypatch.setattr(runner, "_download_generation_results", lambda blocks, *a, **kw: list(blocks))
    runner._run_real_generator_v2(sample(), str(reference), "fake", task, lambda *a: None)
    operations = pricing.CostJournal(task).load()["operations"]
    assert {op["block_id"] for op in operations.values()} == {
        block["block_id"] for block in refine_generator._build_blocks_v2(sample())
    }


@pytest.mark.parametrize("receipt_status", [200, 202, 404, 409, 503, "missing", "missing-old"])
def test_restart_finds_gateway_receipt_without_reupload_or_resubmit(task, monkeypatch, receipt_status):
    import ai_image_apimart as adapter
    monkeypatch.setattr(adapter.time, "sleep", lambda _: None)
    monkeypatch.setenv("XIAOXI_PROVIDER_GATEWAY_ORIGIN", "https://gateway.invalid")
    monkeypatch.setenv("REFINE_API_BASE_URL", "https://gateway.invalid/v1/provider-gateway/apimart")
    checkpoint(task)
    ledger = pricing.CostJournal(task)
    ledger.set_plan(quote(), 1)
    requests = []
    class ProcessExit(BaseException):
        pass
    def crash_after_submit(request, **kwargs):
        requests.append(request)
        assert request.method == "POST"
        operation = pricing.CostJournal(task).load()["operations"]["image:1"]
        assert request.get_header("X-xiaoxi-operation-id") == operation["gateway_operation_id"]
        raise ProcessExit()
    monkeypatch.setattr(adapter, "_open_apimart", crash_after_submit)
    upload = Mock(return_value=("https://example.invalid/reference.png", False))
    monkeypatch.setattr(adapter, "_upload_data_url_for_route", upload)
    with pytest.raises(ProcessExit):
        ledger.image_call(quote(), adapter.default_api_call, "prompt", "data:image/png;base64,YQ==", "secret", block_id="hero")
    original_id = ledger.load()["operations"]["image:1"]["gateway_operation_id"]
    runner._TASKS.clear()
    if receipt_status == "missing-old":
        ledger.finish("image:1", "submitting", started_at=0)  # a receipt this old may just have expired
    def receipt(request, **kwargs):
        requests.append(request)
        assert request.method == "GET"
        assert request.full_url == f"https://gateway.invalid/v1/provider-gateway/operations/{original_id}"
        if str(receipt_status).startswith("missing"):
            raise urllib.error.HTTPError(request.full_url, 404, "fixture", {}, io.BytesIO(b'{"error": "receipt_not_found"}'))
        if receipt_status >= 400:
            raise urllib.error.HTTPError(request.full_url, receipt_status, "fixture", {}, io.BytesIO(b'{}'))
        body = {"data": [{"task_id": "paid-original"}]} if receipt_status == 200 else {"status": "pending"}
        result = io.BytesIO(json.dumps(body).encode())
        result.status = receipt_status
        return result
    monkeypatch.setattr(adapter, "_open_apimart", receipt)
    poll = Mock(return_value="https://example.invalid/paid.jpg")
    monkeypatch.setattr(adapter, "poll_image_task", poll)
    downloads = []
    def download(url, destination, **kwargs):
        if url:
            downloads.append(url)
            if len(downloads) == 1:
                raise OSError("fixture: first download disconnected")
        Image.effect_noise((600, 800), 40).convert("RGB").save(destination)
        return "system"
    monkeypatch.setattr(runner, "_download_image", download)
    def assemble(directory, blocks):
        download("", directory / "assembled.png")
        return "/static/assembled.png"
    monkeypatch.setattr(runner, "_run_assembler_v2", assemble)
    state = runner._recover_task(task.name, "secret")
    if receipt_status == 200:
        assert state["status"] == "recovery_required"
        runner._TASKS.clear()
        state = runner._recover_task(task.name, "secret")
        assert downloads == ["https://example.invalid/paid.jpg"] * 2
    if receipt_status == "missing":
        # The gateway never had it: nothing was bought, no new purchase happens by itself, and the screen can be made again.
        operation = ledger.load()["operations"]["image:1"]
        assert operation["status"] == "failed" and operation["not_submitted"] is True
        assert [request.method for request in requests] == ["POST"] + ["GET"] * 4
        assert ledger.summary()["reserved_cny"] == 0
        assert state["status"] != "outcome_unknown", state
        return
    assert state["status"] == ("success" if receipt_status == 200 else "outcome_unknown")
    assert [request.method for request in requests] == ["POST"] + ["GET"] * (1 if receipt_status in (200, 409) else 4)
    if receipt_status == "missing-old":
        assert ledger.load()["operations"]["image:1"]["status"] != "failed"
    assert upload.call_count == 1
    operation = ledger.load()["operations"]["image:1"]
    assert operation["gateway_operation_id"] == original_id
    assert poll.call_count == (1 if receipt_status == 200 else 0)
    assert ledger.summary()["reserved_cny"] == (0 if receipt_status == 200 else quote()["image_unit_cny"])


@pytest.mark.parametrize("gateway", [False, True])
def test_submit_disconnect_looks_up_only_its_durable_gateway_operation(task, monkeypatch, gateway):
    import ai_image_apimart as adapter
    monkeypatch.setenv("XIAOXI_PROVIDER_GATEWAY_ORIGIN", "https://gateway.invalid")
    monkeypatch.setenv("REFINE_API_BASE_URL", "https://gateway.invalid/v1/provider-gateway/apimart" if gateway else "https://api.apimart.ai/v1")
    ledger = pricing.CostJournal(task)
    ledger.set_plan(quote(), 1)
    requests = []
    def transport(request, **kwargs):
        requests.append(request)
        operation = ledger.load()["operations"]["image:1"]
        if request.method == "POST":
            assert bool(request.get_header("X-xiaoxi-operation-id")) is gateway
            assert bool(operation.get("gateway_operation_id")) is gateway
            raise TimeoutError("response lost")
        result = io.BytesIO(b'{"data":[{"task_id":"paid-original"}]}')
        result.status = 200
        return result
    monkeypatch.setattr(adapter, "_open_apimart", transport)
    monkeypatch.setattr(adapter, "poll_image_task", lambda task_id, *_a, **_k: "https://example.invalid/paid.jpg")
    if gateway:
        assert ledger.image_call(quote(), adapter.default_api_call, "prompt", None, "secret", block_id="hero").endswith("paid.jpg")
    else:
        with pytest.raises(pricing.RequestOutcomeUnknown):
            ledger.image_call(quote(), adapter.default_api_call, "prompt", None, "secret", block_id="hero")
    assert [request.method for request in requests] == (["POST", "GET"] if gateway else ["POST"])


def test_bad_system_proxy_cannot_strand_original_gateway_receipt_and_poll(task, monkeypatch):
    import ai_image_apimart as adapter
    monkeypatch.setenv("XIAOXI_PROVIDER_GATEWAY_ORIGIN", "https://gateway.invalid")
    monkeypatch.setenv("REFINE_API_BASE_URL", "https://gateway.invalid/v1/provider-gateway/apimart")
    monkeypatch.setattr(adapter, "_APIMART_PROXY_SETTINGS", {"https": "http://broken.invalid:7890"})
    monkeypatch.setattr(adapter, "_MAX_CONSECUTIVE_POLL_ERRORS", 1)
    upload = Mock(return_value=("https://example.invalid/reference.png", True))
    monkeypatch.setattr(adapter, "_upload_data_url_for_route", upload)
    requests = []
    def transport(request, *, timeout, direct=False):
        requests.append((request.method, request.full_url, direct))
        if request.method == "POST":
            assert direct is True
            raise TimeoutError("original POST response lost")
        if not direct:
            raise urllib.error.URLError("system proxy unavailable")
        body = ({"data": [{"task_id": "paid-original"}]} if "/operations/" in request.full_url
                else {"data": {"status": "completed", "result": {"images": [{"url": "https://example.invalid/paid.jpg"}]}}})
        result = io.BytesIO(json.dumps(body).encode())
        result.status = 200
        return result
    monkeypatch.setattr(adapter, "_open_apimart", transport)
    ledger = pricing.CostJournal(task)
    ledger.set_plan(quote(), 1)
    assert ledger.image_call(quote(), adapter.default_api_call, "prompt", "data:image/png;base64,YQ==", "secret", block_id="hero").endswith("paid.jpg")
    assert sum(method == "POST" for method, _, _ in requests) == 1
    assert upload.call_count == 1
    for route in ("/operations/", "/tasks/paid-original"):
        assert [direct for method, url, direct in requests if route in url] == [False, True]
    assert ledger.load()["operations"]["image:1"]["status"] == "completed"


@pytest.mark.parametrize("schema", ["v1", "v2"])
@pytest.mark.parametrize("connected", [False, True])
def test_new_paid_planner_requires_fresh_reference_upload_first(task, monkeypatch, schema, connected):
    import ai_image_apimart as adapter
    # start_task creates only in-memory state; worker owns the first saved input.
    (task / "_input.json").unlink()
    reference = task / "reference.png"
    Image.new("RGB", (80, 80), "#7bad12").save(reference)
    journal_dir = task.parent / f"{task.name}-data"
    monkeypatch.setenv("XIAOXI_PRODUCT_DETAIL_DATA_DIR", str(journal_dir))
    events = []
    def read_quote(**kwargs):
        events.append("quote")
        return quote()
    monkeypatch.setattr(pricing, "read_quote", read_quote)
    def upload(data_url, key, *, force_refresh=False):
        assert data_url.startswith("data:image/png;base64,")
        assert force_refresh is True
        events.append("upload")
        if not connected:
            raise adapter.APIMartNotSubmitted("secret upstream body", stage="reference_upload", http_status=503)
        return "https://example.invalid/reference.png"
    monkeypatch.setattr(runner.time, "sleep", lambda _: None)
    monkeypatch.setattr(adapter, "upload_data_url", upload)
    def planner(*args, **kwargs):
        events.append("planner")
        raise pricing.PricingRequired("fixture stops before any real purchase")
    monkeypatch.setattr(refine_planner, "plan" if schema == "v1" else "plan_v2", planner)
    runner._TASKS[task.name] = runner.TaskState(task_id=task.name, user_id=73)
    runner._worker(task.name, TEXT, str(reference), "产品", "planner-key", "image-key", mode=schema)
    assert events == (["quote", "upload", "planner"] if connected else ["quote", "upload", "upload", "upload"])
    assert pricing.CostJournal(task).load()["operations"] == {}
    runner._TASKS.clear()
    state = runner.get_task_status(task.name)
    assert state["user_id"] == 73
    if not connected:
        assert state["status"] == "failed"
        assert "生图通道未连通，未购买策划" in state["error"]
        saved = (task / "_recovery.json").read_text(encoding="utf-8")
        assert "secret upstream body" not in saved
        assert json.loads(saved)["diagnostic"]["http_status"] == 503
        # The failure journal (the capsule source) carries the same bounded
        # diagnostic; a 2026-11-04 customer capsule had none.
        journal = (journal_dir / "logs" / "failures.jsonl").read_text(encoding="utf-8")
        assert "secret upstream body" not in journal
        entries = [json.loads(line) for line in journal.splitlines() if line.strip()]
        assert any(entry["details"].get("http_status") == 503 and entry["details"].get("stage") == "reference_upload" for entry in entries)


def test_repricing_new_task_still_uploads_reference_before_buying_planner(task, monkeypatch):
    import ai_image_apimart as adapter
    (task / "_input.json").unlink()
    reference = task / "reference.png"
    Image.new("RGB", (80, 80), "#7bad12").save(reference)
    events = []
    def read_quote(**kwargs):
        events.append("quote")
        if len(events) == 1:
            raise pricing.PricingRequired("temporary quote failure")
        return quote()
    def upload(*args, force_refresh=False):
        assert force_refresh is True
        events.append("upload")
        return "https://example.invalid/reference.png"
    def planner(*args, **kwargs):
        events.append("planner")
        raise pricing.PricingRequired("fixture stops before purchase")
    monkeypatch.setattr(pricing, "read_quote", read_quote)
    monkeypatch.setattr(adapter, "upload_data_url", upload)
    monkeypatch.setattr(refine_planner, "plan_v2", planner)
    runner._TASKS[task.name] = runner.TaskState(task_id=task.name, user_id=73)
    runner._worker(task.name, TEXT, str(reference), "产品", "planner-key", "image-key", mode="v2")
    assert runner.get_task_status(task.name)["status"] == "pricing_required"
    runner._TASKS.clear()
    monkeypatch.setattr(runner.threading, "Thread", lambda *, target, args, **kwargs:
                        SimpleNamespace(start=lambda: target(*args)))
    runner.start_task_recovery(task.name, "image-key", "planner-key")
    assert events == ["quote", "quote", "upload", "planner"]
    assert not runner._read_json(task / "_input.json").get("reference_preflight_required")
    assert pricing.CostJournal(task).load()["operations"] == {}


@pytest.mark.parametrize("legacy_restart", [False, True])
def test_planner_validation_failure_remains_failed_after_restart_without_rebuying(task, monkeypatch, legacy_restart):
    rejected = response({"planning_version": refine_planner.PLANNING_VERSION,
                         "capacity_exceeded": True, "required_screen_count": 18})
    remote = Mock(return_value=rejected)
    monkeypatch.setattr(refine_planner, "_http_post_deepseek", remote)
    images = Mock(side_effect=AssertionError("planner rejected: no image purchase allowed"))
    monkeypatch.setattr(runner, "_run_real_generator_v2", images)
    ledger = pricing.CostJournal(task)
    if legacy_restart:
        # Historical software saved the paid response but lost its schema error
        # on restart. The supported recovery action replays that response only.
        ledger.begin("planner", quote(), .03)
        ledger.finish("planner", "completed")
        runner._atomic_write_json(task / "_planner_response.json", rejected)
        assert runner.get_task_status(task.name)["status"] == "outcome_unknown"
        monkeypatch.setattr(runner.threading, "Thread", lambda *, target, args, **kw:
                            SimpleNamespace(start=lambda: target(*args)))
        runner.start_task_recovery(task.name, "image-key")
    else:
        runner._TASKS[task.name] = runner.TaskState(task_id=task.name, user_id=73)
        runner._worker_v2(task.name, TEXT, "", "产品", "planner-key", "image-key")
    state = runner.get_task_status(task.name)
    assert state["status"] == "failed", state
    assert state["code"] == "AI_REFINE_TOO_MANY_SCREENS"
    assert remote.call_count == (0 if legacy_restart else 1)
    assert ledger.load()["operations"]["planner"]["status"] == "completed"
    assert list(ledger.load()["operations"]) == ["planner"]
    runner._TASKS.clear()
    restarted = runner.get_task_status(task.name)
    assert restarted["status"] == "failed"
    assert restarted["code"] == "AI_REFINE_TOO_MANY_SCREENS"
    assert restarted["user_id"] == 73
    assert "超过15张" in restarted["error"]
    assert restarted["costs"]["reserved_cny"] == 0
    assert restarted["costs"]["actual_cny"] is None
    with pytest.raises(ValueError, match="不可恢复"):
        runner.start_task_recovery(task.name, "image-key")
    images.assert_not_called()


def test_local_validation_error_cannot_clear_an_uncertain_paid_request(task):
    ledger = pricing.CostJournal(task)
    ledger.begin("planner", quote(), .03)
    runner._TASKS[task.name] = runner.TaskState(task_id=task.name, user_id=73)
    runner._record_worker_exception(task.name, task,
        refine_planner.ProductInputError("AI_REFINE_TOO_MANY_SCREENS", "资料需要精简"),
        log_prefix="test")
    runner._TASKS.clear()
    state = runner.get_task_status(task.name)
    assert state["status"] == "outcome_unknown"
    assert state["costs"]["reserved_cny"] == .03
    assert ledger.load()["operations"]["planner"]["status"] == "submitting"


def test_repeated_recovery_without_checkpoint_never_downgrades_paid_image(task, monkeypatch):
    import ai_image_apimart as adapter
    ledger = pricing.CostJournal(task)
    ledger.set_plan(quote(), 1)
    ledger.begin("image:1", quote(), quote()["image_unit_cny"], block_id="hero")
    ledger.finish("image:1", "completed", provider_task_id="original-paid",
                  raw_url="https://example.invalid/paid.png")
    before = ledger.path.read_bytes()
    submit = Mock(side_effect=AssertionError("must never buy another image"))
    monkeypatch.setattr(adapter, "_http_post_json", submit)
    monkeypatch.setattr(runner.threading, "Thread", lambda *, target, args, **kw:
                        SimpleNamespace(start=lambda: target(*args)))
    for _ in range(2):
        assert runner.get_task_status(task.name)["status"] == "outcome_unknown"
        runner.start_task_recovery(task.name, "image-key")
        runner._TASKS.clear()
        assert runner.get_task_status(task.name)["status"] == "outcome_unknown"
        assert ledger.path.read_bytes() == before
    assert runner._read_json(task / "_recovery.json")["blocks"] == []
    submit.assert_not_called()


def test_plainly_failed_square_image_does_not_hold_recovery(task, monkeypatch):
    """A 1:1 e-commerce image the provider failed is just missing, as in normal generation."""
    def noise(destination):
        Image.effect_noise((600, 800), 40).convert("RGB").save(destination)
    noise(task / "block_01_hero.jpg")
    blocks = [
        {"block_id": "hero", "is_hero": True, "file": "block_01_hero.jpg", "success": True,
         "raw_url": "https://example.invalid/hero.jpg", "image_url": "/static/ai_refine_v2/interrupted/block_01_hero.jpg"},
        {"block_id": "screen_02_square_main", "file": "block_02_screen_02_square_main.jpg", "success": False,
         "raw_url": "", "provider_status": "failed", "error": "provider failed"},
    ]
    runner._TASKS[task.name] = runner.TaskState(task_id=task.name, user_id=73, mode="real")
    runner._persist_recovery(task, blocks, 0.0, 2, status="recovery_required", schema_mode="v2")
    runner._TASKS.clear()

    def assemble(directory, blocks):
        noise(directory / "assembled.png")
        return "/static/ai_refine_v2/interrupted/assembled.png"
    monkeypatch.setattr(runner, "_run_assembler_v2", assemble)
    state = runner._recover_task(task.name, "image-key")
    assert state["status"] == "partial_success", state.get("error")


@pytest.mark.parametrize("failures", [2, 3])
def test_transient_reference_upload_drop_is_retried_before_planning(task, monkeypatch, failures):
    # 2026-11-06 (1.2.66): one dropped upload connection stopped the order with
    # "生图通道未连通" and the capsule carried no underlying cause.
    import ai_image_apimart as adapter
    (task / "_input.json").unlink()
    reference = task / "reference.png"
    Image.new("RGB", (80, 80), "#7bad12").save(reference)
    monkeypatch.setenv("XIAOXI_PRODUCT_DETAIL_DATA_DIR", str(task.parent / f"{task.name}-data"))
    monkeypatch.setattr(pricing, "read_quote", lambda **kwargs: quote())
    waits, events = [], []
    monkeypatch.setattr(runner.time, "sleep", waits.append)
    def upload(data_url, key, *, force_refresh=False):
        events.append("upload")
        if events.count("upload") <= failures:
            try:
                raise TimeoutError("timed out")
            except TimeoutError as socket_error:
                raise adapter.APIMartReferenceUploadTransportError("upload failed") from socket_error
        return "https://example.invalid/reference.png"
    monkeypatch.setattr(adapter, "upload_data_url", upload)
    def planner(*args, **kwargs):
        events.append("planner")
        raise pricing.PricingRequired("fixture stops before any real purchase")
    monkeypatch.setattr(refine_planner, "plan_v2", planner)
    runner._TASKS[task.name] = runner.TaskState(task_id=task.name, user_id=73)
    runner._worker(task.name, TEXT, str(reference), "产品", "planner-key", "image-key", mode="v2")
    assert waits == [3, 8][:min(failures, 2)]
    assert pricing.CostJournal(task).load()["operations"] == {}
    if failures == 2:
        assert events == ["upload"] * 3 + ["planner"]
    else:
        assert events == ["upload"] * 3  # Never buys planning without a working channel.
        diagnostic = json.loads((task / "_recovery.json").read_text(encoding="utf-8"))["diagnostic"]
        assert diagnostic == {"error_type": "APIMartReferenceUploadTransportError",
                              "stage": "reference_upload", "cause_type": "TimeoutError"}


def test_finished_screens_are_on_screen_while_a_slow_one_is_still_drawing(task, monkeypatch):
    # 2026-11-17 (user): show the screens already drawn; one image could take 10 minutes and
    # the page showed nothing until every screen was done.
    import threading
    from ai_refine_v2 import refine_generator
    reference = task / "product.jpg"
    Image.new("RGB", (100, 100), "#55ad81").save(reference)
    runner._TASKS[task.name] = runner.TaskState(task_id=task.name, user_id=73)
    total = len(refine_generator._build_blocks_v2(sample()))
    lock = threading.Lock()
    calls = {"n": 0}
    others_visible = threading.Event()
    seen_while_slow = []

    def fake_download(url, destination, retries=2, timeout=30, preferred_route="unknown"):
        Image.effect_noise((320, 480), 60).convert("RGB").save(destination, "JPEG")  # a real-sized picture
        return "direct"

    monkeypatch.setattr(runner, "_download_image", fake_download)

    def ready():
        state = runner.get_task_status(task.name) or {}
        return [bool(block.get("success")) for block in state.get("blocks") or []]

    def post(prompt, *args, lifecycle_callback, **kwargs):
        with lock:
            calls["n"] += 1
            number = calls["n"]
        if number == 2:
            # This screen is the slow one: it finishes only after every other screen is visible.
            assert others_visible.wait(10), "finished screens were not shown while one was still drawing"
            seen_while_slow.extend(ready())
        url = f"https://example.invalid/{number}.jpg"
        lifecycle_callback({"event": "completed", "provider_task_id": f"task-{number}", "raw_url": url, "route": "direct"})
        return url

    monkeypatch.setattr(refine_generator, "_default_api_call", post)

    def watch():
        while not others_visible.is_set():
            if ready().count(True) == total - 1:
                others_visible.set()
            threading.Event().wait(0.02)

    threading.Thread(target=watch, daemon=True).start()
    result, _ = runner._run_real_generator_v2(sample(), str(reference), "fake", task, lambda *a: None)
    others_visible.set()
    assert seen_while_slow.count(False) == 1, "only the slow screen was missing while it drew"
    assert seen_while_slow[0] is True, "the first screen was already visible"
    assert all(block["success"] for block in result), "the final step keeps every screen"


@pytest.mark.parametrize("status_code", [429, 502, 503, 504])
def test_preflight_retries_transient_http_status_then_succeeds(task, monkeypatch, status_code):
    import ai_image_apimart as adapter

    reference = task / "reference.png"
    Image.new("RGB", (60, 60), "#11aa44").save(reference)
    runner._atomic_write_json(task / "_input.json", {
        "product_text": TEXT,
        "product_title": "产品",
        "product_image_url": str(reference),
        "schema_mode": "v2",
        "user_id": 73,
        "reference_preflight_required": True,
    })
    runner._TASKS[task.name] = runner.TaskState(task_id=task.name, user_id=73)
    waits = []
    attempts = []
    monkeypatch.setattr(runner.time, "sleep", waits.append)

    def fake_upload(data_url, key, *, force_refresh=False):
        attempts.append(len(attempts) + 1)
        if len(attempts) < 3:
            raise adapter.APIMartNotSubmitted("transient", stage="reference_upload", http_status=status_code)
        return "https://cdn.invalid/reference.png"

    monkeypatch.setattr(adapter, "upload_data_url", fake_upload)
    journal = pricing.CostJournal(task)
    runner._preflight_before_paid_planner(task, str(reference), "image-key", saved_response=None, journal=journal)
    assert len(attempts) == 3
    assert waits == [3, 8]
    assert "reference_preflight_required" not in runner._read_json(task / "_input.json")


def test_preflight_fast_fails_on_401_without_retrying(task, monkeypatch):
    import ai_image_apimart as adapter

    reference = task / "reference.png"
    Image.new("RGB", (60, 60), "#11aa44").save(reference)
    runner._atomic_write_json(task / "_input.json", {
        "product_text": TEXT,
        "product_title": "产品",
        "product_image_url": str(reference),
        "schema_mode": "v2",
        "user_id": 73,
        "reference_preflight_required": True,
    })
    runner._TASKS[task.name] = runner.TaskState(task_id=task.name, user_id=73)
    waits = []
    attempts = []
    monkeypatch.setattr(runner.time, "sleep", waits.append)

    def fake_upload(data_url, key, *, force_refresh=False):
        attempts.append(len(attempts) + 1)
        raise adapter.APIMartNotSubmitted("unauthorized", stage="reference_upload", http_status=401)

    monkeypatch.setattr(adapter, "upload_data_url", fake_upload)
    journal = pricing.CostJournal(task)
    with pytest.raises(adapter.APIMartNotSubmitted) as caught:
        runner._preflight_before_paid_planner(task, str(reference), "image-key", saved_response=None, journal=journal)
    assert caught.value.details["http_status"] == 401
    assert len(attempts) == 1
    assert waits == []
