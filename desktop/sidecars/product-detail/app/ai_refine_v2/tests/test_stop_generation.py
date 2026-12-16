"""Stop closes admission, including retries, while keeping already paid work."""
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from PIL import Image

import ai_image_apimart as provider
from ai_refine_v2 import pipeline_runner as runner, pricing, refine_generator
from ai_refine_v2.tests.test_product_driven_planning import TEXT, sample


def test_stop_before_start_and_after_busy_refusal(tmp_path, monkeypatch):
    monkeypatch.setattr(runner, "_OUTPUT_BASE", tmp_path)
    monkeypatch.setattr(runner, "_TASKS", {})
    queued = []
    monkeypatch.setattr(runner, "threading", SimpleNamespace(Thread=lambda target, kwargs, **kw:
        SimpleNamespace(start=lambda: queued.append(lambda: target(**kwargs)))))
    monkeypatch.setattr(runner, "_apply_safety_valve", lambda *keys: keys)
    preflight = Mock(side_effect=AssertionError("stopped queue started"))
    monkeypatch.setattr(runner, "_preflight_before_paid_planner", preflight)
    tid = runner.start_task("耗材用途说明", "test.png", "过滤芯", "fake", "fake", mode="v2", user_id=4)
    assert runner.stop_task(tid)["status"] == "stopped"
    queued.pop()()
    preflight.assert_not_called()
    runner._TASKS.clear()
    assert runner.get_task_status(tid)["status"] == "stopped"
    assert runner._read_json(tmp_path / tid / "_input.json")["product_title"] == "过滤芯"
    assert not (tmp_path / tid / "_costs.json").exists()

    journal = pricing.CostJournal(tmp_path / "busy")
    quote = pricing.read_quote()
    journal.set_plan(quote, 1)
    refused = Mock(side_effect=provider.APIMartNotSubmitted("busy", stage="submit", http_status=429))
    monkeypatch.setattr(provider, "_post_image_submission", refused)
    monkeypatch.setattr(provider, "_prepare_image_submission", lambda *a, **kw: ({}, False))
    monkeypatch.setattr(provider, "time", SimpleNamespace(sleep=lambda delay: journal.stop(4, "real")))
    with pytest.raises(pricing.GenerationStopped):
        journal.image_call(quote, provider.default_api_call, "prompt", None, "fake",
                           block_id="hero", before_submit=journal.require_active)
    assert refused.call_count == 1
    assert journal.is_unsubmitted(journal.load()["operations"]["image:1"])


def test_stop_collects_late_image_and_edited_version_reuses_only_matching_art(tmp_path, monkeypatch):
    monkeypatch.setattr(runner, "_OUTPUT_BASE", tmp_path)
    monkeypatch.setattr(runner, "_TASKS", {})
    monkeypatch.setattr(runner, "IMAGE_CONCURRENCY", 1)
    reference = tmp_path / "product.png"
    Image.new("RGB", (80, 80), "#016456").save(reference)
    old = "v2_1730000000000_aabb"
    posts = []

    def generate(prompt, *args, lifecycle_callback, **kw):
        posts.append(prompt)
        receipt = {"provider_task_id": f"paid-{len(posts)}"}
        lifecycle_callback({"event": "submitted", **receipt})
        if len(posts) == 2:
            mid = runner.stop_task(old)
            assert mid["status"] == "stopped" and mid["unsubmitted_count"] == 2
            # The first download may still be finishing on its own thread.
            assert mid["pending_count"] >= 1 and mid["pending_count"] + mid["success_count"] == 2
            assert runner.stop_task(old)["status"] == "stopped"
        url = f"https://example.invalid/{len(posts)}.png"
        lifecycle_callback({"event": "completed", "raw_url": url, **receipt})
        return url

    def download(url, destination, **kw):
        Image.effect_noise((200, 300), 50).convert("RGB").save(destination)
        return "system"

    monkeypatch.setattr(refine_generator, "_default_api_call", generate)
    monkeypatch.setattr(runner, "_download_image", download)

    def run(tid, text, plan, **extra):
        directory = tmp_path / tid
        runner._TASKS[tid] = runner.TaskState(task_id=tid, user_id=7)
        runner._freeze_task_input(directory, {"user_id": 7, **extra})
        if plan:
            runner._atomic_write_json(directory / "_planning.json", plan)
        runner._worker_v2(tid, text, str(reference), "清洁机器人", "test", "test")
        return runner.get_task_status(tid)

    state = run(old, TEXT, sample())
    assert state["status"] == "stopped" and len(posts) == 2
    assert state["success_count"] == 2 and state["unsubmitted_count"] == 2
    original = [(tmp_path / old / b["file"]).read_bytes() for b in state["blocks"][:2]]
    runner._TASKS.clear()
    assert runner.get_task_status(old)["success_count"] == 2
    assert runner.list_task_history(7)[0]["stopped"] and not runner.list_task_history(8)
    with pytest.raises(runner.RecoveryConfirmationRequired):
        runner.start_task_recovery(old, "test")
    assert runner.start_task_recovery(old, "test", query_only=True)["status"] == "stopped"

    changed = sample()
    changed["screens"][1]["title"] = "低噪洗地"
    new = "v2_1730000000001_ccdd"
    result = run(new, TEXT.replace("自动洗地", "低噪洗地"), changed, stopped_task_id=old)
    assert result["status"] == "success", result.get("error")
    assert len(posts) == 5 and "低噪洗地" in posts[2]
    assert (tmp_path / new / result["blocks"][0]["file"]).read_bytes() == original[0]
    assert len(pricing.CostJournal(tmp_path / new).load()["operations"]) == 3
    assert runner.get_task_status(old)["status"] == "stopped"
    assert [(tmp_path / old / b["file"]).read_bytes() for b in state["blocks"][:2]] == original

    # Same draft after restart reuses the plan and both saved images.
    result = run("v2_1730000000002_eeee", TEXT, None, stopped_task_id=old)
    assert result["status"] == "success", result.get("error")
    assert len(posts) == 7


def test_restart_must_resolve_previous_purchase_before_identical_revision(tmp_path, monkeypatch):
    monkeypatch.setattr(runner, "_OUTPUT_BASE", tmp_path)
    monkeypatch.setattr(runner, "_TASKS", {})
    old, new = (tmp_path / name for name in ("v2_1730000000000_abcd", "v2_1730000000010_cdef"))
    plan = sample()
    requested = refine_generator._build_blocks_v2(plan)
    first = requested[0]["block_id"]
    runner._freeze_task_input(old, {"user_id": 5})
    runner._atomic_write_json(old / "_planning.json", plan)
    runner._freeze_task_input(new, {"user_id": 5, "stopped_task_id": old.name})
    runner._TASKS[old.name] = runner.TaskState(task_id=old.name, user_id=5)
    runner._make_provider_checkpoint(old, requested, len(requested), schema_mode="v2")
    journal = pricing.CostJournal(old)
    quote = pricing.read_quote()
    journal.begin("image:1", quote, quote["image_unit_cny"], block_id=first, gateway_operation_id="order")
    journal.stop(5, "real")
    runner._TASKS.clear()
    assert runner.get_task_status(old.name)["uncertain_count"] == 1
    with pytest.raises(runner.PreviousResultPending):
        runner._retained_screens(new, requested)
    assert not pricing.CostJournal(new).path.exists()

    lookup = Mock(return_value="paid-task")
    poll = Mock(return_value="https://example.invalid/paid.png")
    monkeypatch.setattr(provider, "recover_gateway_task_id", lookup)
    monkeypatch.setattr(provider, "poll_image_task", poll)
    monkeypatch.setattr(runner, "_download_image", lambda url, dst, **kw:
                        Image.effect_noise((160, 200), 50).convert("RGB").save(dst))
    status = runner._recover_task(old.name, "key", continue_missing=False)
    assert status["status"] == "stopped" and status["success_count"] == 1
    assert status["unsubmitted_count"] == len(requested) - 1
    lookup.assert_called_once_with("order", "key")
    assert poll.call_count == 1 and poll.call_args.args[0] == "paid-task"
    reused = runner._retained_screens(new, requested)
    assert len(reused) == 1 and reused[0]["success"] and reused[0]["block_id"] == first
    assert not pricing.CostJournal(new).path.exists()
    assert list(journal.load()["operations"]) == ["image:1"]


def test_two_stops_during_planning_do_not_rebuy_draft_or_review(tmp_path, monkeypatch):
    from ai_refine_v2 import refine_planner
    from ai_refine_v2.tests.test_product_driven_planning import response
    from ai_refine_v2.tests.test_visual_merchandising import FAN_DRYER, fan_dryer_draft

    monkeypatch.setattr(runner, "_OUTPUT_BASE", tmp_path)
    monkeypatch.setattr(runner, "_TASKS", {})
    monkeypatch.setattr(runner, "_preflight_before_paid_planner", lambda *a, **kw: None)
    images = Mock(side_effect=pricing.PricingRequired("end of offline sample"))
    monkeypatch.setattr(runner, "_run_real_generator_v2", images)

    def submit(*args):
        assert runner.stop_task(tid)["planning_pending"] is True
        return response(fan_dryer_draft())

    paid = Mock(side_effect=submit)
    monkeypatch.setattr(refine_planner, "_http_post_deepseek", paid)
    previous = ""
    for idx in range(3):
        tid = f"v2_173000000000{idx}_fabc"
        runner._TASKS[tid] = runner.TaskState(task_id=tid, user_id=7)
        runner._freeze_task_input(tmp_path / tid, {"user_id": 7, "stopped_task_id": previous})
        runner._worker_v2(tid, FAN_DRYER, "", "坦虎商用风干机H533B", "test", "test", product_category="设备类")
        if idx < 2:
            assert runner.get_task_status(tid)["status"] == "stopped"
            images.assert_not_called()
        runner._TASKS.clear()
        previous = tid
    assert paid.call_count == 2
    images.assert_called_once()
