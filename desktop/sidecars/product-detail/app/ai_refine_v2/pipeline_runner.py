"""AI 精修 v2 · 端到端管线 runner · 供 /api/ai-refine-v2/execute 调用.

职责:
  Planner (DeepSeek)  →  动态多屏 planning
  Generator (APIMart) →  对应 AI 精修图
  Assembler (Jinja + Playwright) → assembled.png

特性:
  - 后台线程执行 (3-5 分钟), POST /execute 立即返回 task_id
  - 任务状态/进度/结果存在模块级 dict
  - GET /status/<task_id> 轮询进度
  - **Key 缺失自动降级 mock**: 返回 4/23 那批现成的 6 张占位图,让 UI 能走通
    - DEEPSEEK_API_KEY 缺 → 用 smoke_output_v2/_planning.json (预置)
    - REFINE_API_KEY 缺 → 跳过真 API 调用, 复用 static/smoke_output_v2/block_*.jpg

任务状态机:
  pending → running_planner → running_generator → running_assembler
                                                   ↳ success | partial_success
                                                   ↳ recovery_required | failed

Why not Celery/RQ:
  单机 Flask 项目, 无需消息队列. 内存 dict 够用, 重启全清.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import concurrent.futures
import contextlib
import threading
import threading as _heartbeat_threading  # never a test's synchronous stand-in
import time
import traceback
import uuid
from dataclasses import dataclass, field, asdict
from pathlib import Path
from typing import Any

from browser_runtime import launch_chromium
from ai_refine_v2.image_profile import DEFAULT_PROFILE, normalize_profile
from ai_refine_v2.pricing import CostJournal, GenerationStopped, PricingRequired

# absolute(), not resolve(): keep the short route the runtime was started by (desktop_entry.py
# RESOURCE_DIR); the deep update folder is past Windows' path limit on long user names.
_RESOURCE_ROOT = Path(
    os.environ.get(
        "XIAOXI_PRODUCT_DETAIL_RESOURCE_DIR",
        Path(__file__).absolute().parents[1],
    )
).absolute()
_DATA_ROOT = Path(
    os.environ.get("XIAOXI_PRODUCT_DETAIL_DATA_DIR", _RESOURCE_ROOT)
).resolve()
_REPO_ROOT = _DATA_ROOT
_OUTPUT_BASE = _DATA_ROOT / "static" / "ai_refine_v2"
# Screens generated, polled on recovery and downloaded at the same time. 3 left a 12-screen
# page four rounds long; the gateway saw no APIMart 429 in four days (643 images, 2026-11-13..17).
IMAGE_CONCURRENCY = 5
_MOCK_IMAGES_DIR = _RESOURCE_ROOT / "static" / "smoke_output_v2"  # 4/23 占位图来源
_MOCK_PLANNING = _RESOURCE_ROOT / "smoke_output_v2" / "_planning.json"


# ─────────────────────────────────────────────────────────────
# 任务状态
# ─────────────────────────────────────────────────────────────
@dataclass
class TaskState:
    task_id: str
    # P4 §A.6: owner 标记防 IDOR. None = 历史任务 (无 owner) → 仅 admin 可读.
    user_id: int | None = None
    status: str = "pending"  # running_* | success | partial_success | recovery_required | failed | outcome_unknown
    mode: str = "unknown"     # real | mock | partial-mock
    progress_pct: int = 0     # 0-100
    progress_msg: str = "排队中..."
    started_at: float = field(default_factory=time.time)
    # Last time the worker reported anything; a long silence means it is stuck.
    updated_at: float = field(default_factory=time.time)
    elapsed_s: float = 0.0
    cost_rmb: float = 0.0
    # 结果
    planning: dict | None = None
    blocks: list[dict] = field(default_factory=list)
    # 保留 APIMart CDN 的原始 URL (与 blocks 同序). 本机下载挂掉时用来救图 —
    # 不然 blocks[i].image_url 会被 pipeline 覆盖成本地 /static/... 路径, 原 URL 丢失.
    raw_urls: list[str] = field(default_factory=list)
    assembled_url: str = ""
    planned_count: int = 0
    success_count: int = 0
    failed_count: int = 0
    # 错误
    error: str = ""
    code: str = ""
    error_trace: str = ""
    # 单屏重做时被重做的是第几屏（0 起），页面工作台据此只让那一屏在画；整页生成时为 None。
    reroll_index: int | None = None

    def to_dict(self) -> dict:
        result = asdict(self)
        return _with_costs(self.task_id, result)


_TASKS: dict[str, TaskState] = {}
_TASKS_LOCK = threading.Lock()
_RECOVERY_TASK_IDS: set[str] = set()
_ACTIVE_GENERATIONS: set[str] = set()


def _run_generation(target):
    """Keep read-only recovery from racing the original worker's final receipts."""
    def run(*args, **kwargs):
        task_id = args[0] if args else kwargs["task_id"]
        with _TASKS_LOCK:
            _ACTIVE_GENERATIONS.add(task_id)
        try:
            target(*args, **kwargs)
        finally:
            with _TASKS_LOCK:
                _ACTIVE_GENERATIONS.discard(task_id)
    return run


def _stopped_status(task_id, result, journal):
    # The stop marker is independent of progress. Late downloads may improve
    # the original task but cannot turn it back into an active order.
    directory = journal.path.parent
    record = _read_json(directory / "_recovery.json") or {}
    blocks = record.get("blocks") or result.get("blocks") or []
    plan = result.get("planning") or _read_json(directory / "_planning.json") or {}
    planned = len(blocks) or len(plan.get("screens") or [])
    ready = {b["block_id"] for b in blocks if b.get("success") and b.get("image_url")}
    submitted = {b["block_id"] for b in blocks if b.get("provider_task_id") or b.get("raw_url")}
    try:
        operations = journal.load()["operations"]
        images = [op for key, op in operations.items()
                  if key.startswith("image:") and not journal.is_unsubmitted(op)]
        # A retry can be waiting even if an earlier attempt failed.
        active = {op.get("block_id") for op in images if op["status"] != "failed"}
        submitted.update(op.get("block_id") for op in images if op.get("provider_task_id") or op.get("raw_url"))
        failed = {op.get("block_id") for op in images if op["status"] == "failed"} - ready - active
        waiting = submitted - ready - failed
        uncertain = {op.get("block_id") for op in images} - submitted - ready - failed
        counts = {"pending_count": len(waiting), "failed_count": len(failed), "uncertain_count": len(uncertain),
                  "unsubmitted_count": max(0, planned - len(ready | submitted | failed | uncertain)),
                  "planning_pending": any(op["status"] in {"submitting", "outcome_unknown"}
                                          for key, op in operations.items() if not key.startswith("image:"))}
    except RuntimeError:
        counts = {"pending_count": None, "unsubmitted_count": None, "failed_count": None}
    result.update(status="stopped", progress_msg="已停止生成", error="", code="",
                  blocks=blocks, planned_count=planned, success_count=len(ready),
                  collecting=task_id in _ACTIVE_GENERATIONS or task_id in _RECOVERY_TASK_IDS, **counts)


def stop_task(task_id, snapshot=None):
    """Close paid work immediately. The original worker may still collect results."""
    with _TASKS_LOCK:
        state = _TASKS.get(task_id)
        if state:
            if state.status == "pending" or state.status.startswith("running_") or state.status in {
                "recovery_required", "outcome_unknown", "pricing_required",
            }:
                CostJournal(_OUTPUT_BASE / task_id).stop(state.user_id, state.mode)
        elif snapshot and snapshot.get("status") in {"recovery_required", "outcome_unknown", "pricing_required"}:
            # After restart the page may be checking a disk-only checkpoint.
            CostJournal(_OUTPUT_BASE / task_id).stop(snapshot["user_id"], snapshot.get("mode"))
    return get_task_status(task_id)


def collecting_stopped_results():
    with _TASKS_LOCK:
        return any(CostJournal(_OUTPUT_BASE / tid).stop_path.exists()
                   for tid in _ACTIVE_GENERATIONS | _RECOVERY_TASK_IDS)


def _with_costs(task_id: str, result: dict) -> dict:
    journal = CostJournal(_OUTPUT_BASE / task_id)
    if journal.path.exists():
        try:
            result["costs"] = journal.summary()
        except RuntimeError:
            result.update(status="outcome_unknown", error="费用记录无法读取，请先核对原任务。")
            result["costs"] = {"version": 1, "actual_cny": None, "bill_status": "unknown"}
    else:
        result["costs"] = {"version": 0, "actual_cny": None,
                           "historical_estimate_cny": result.get("cost_rmb", 0),
                           "note": "历史记录中的费用为旧估算，非供应商实际账单"}
    if journal.stop_path.exists():
        _stopped_status(task_id, result, journal)
    if result.get("status") == "failed" and _read_json(_OUTPUT_BASE / task_id / "_planning.json"):
        if any(CostJournal.is_unsubmitted(op) for op in journal.load()["operations"].values()):
            result.update(status="recovery_required", progress_pct=20,
                          progress_msg="原方案已保存，存在明确未提交的图片，可确认后继续。")
    result["can_replay_planner"] = (
        result.get("status") == "failed" and _can_replay_failed_planner(_OUTPUT_BASE / task_id, result)
    )
    # Older partial results were unfinished; one finished with plainly failed
    # screens carries finished_with_missing_screens and stays finished.
    if (result.get("status") == "partial_success"
            and (_read_json(_OUTPUT_BASE / task_id / "_summary.json") or {}).get("finished_with_missing_screens") is not True):
        result.update(status="recovery_required", progress_pct=90,
                      progress_msg=f"尚未完成，已保存 {result.get('success_count', 0)}/{result.get('planned_count', 0)} 屏")
    if result.get("status") in {"success", "recovery_required", "pricing_required", "stopped"}:
        inputs = _read_json(_OUTPUT_BASE / task_id / "_input.json") or {}
        result["product_category"] = inputs.get("product_category") or ""
        result["product_title"] = inputs.get("product_title") or ""
        result["product_style"] = inputs.get("product_style") or ""
        if result.get("code") == PreviousResultPending.code:
            saved = _read_json(_OUTPUT_BASE / task_id / "_pricing_required.json") or {}
            result["previous_task_id"] = saved.get("previous_task_id") or ""
        from ai_refine_v2.style_presets import label_of
        result["style_label"] = label_of(inputs.get("product_style"))
    return result


def _can_replay_failed_planner(task_dir: Path, state: dict) -> bool:
    """Offer the existing recovery action only for a locally repairable paid reply."""
    if state.get("status") != "failed":
        return False
    policy = (_read_json(task_dir / "_quality_policy.json") or {}).get("version")
    if policy in (14, 15, 16):
        # Both paid replies are saved: a retry replays them under the current
        # local rules (a page with an unnamed part is now redrawn, not fatal).
        # Nothing is bought again; a missing reply means no replay at all.
        try:
            operations = CostJournal(task_dir).load()["operations"]
        except RuntimeError:
            return False
        return (set(operations) == {"planner", "semantic_review"}
                and all(op["status"] == "completed" for op in operations.values())
                and (task_dir / "_planner_response.json").is_file()
                and (task_dir / "_semantic_review_response.json").is_file())
    if policy == 13:
        # No implicit extra editorial purchase after a failed copy-edit run.
        return False
    if (_read_json(task_dir / "_quality_policy.json") or {}).get("version") in (10, 11, 12):
        # The independent editor has not run yet. It can read the saved raw
        # draft; recovery must never purchase the first planning call again.
        from ai_refine_v2 import refine_planner
        try:
            operations = CostJournal(task_dir).load()["operations"]
            if set(operations) != {"planner"} or operations["planner"]["status"] != "completed":
                return False
            response_path = task_dir / "_planner_response.json"
            if response_path.stat().st_size > 1_000_000:
                return False
            choice = (_read_json(response_path) or {})["choices"][0]
            if choice.get("finish_reason") != "stop":
                return False
            try:
                refine_planner._extract_json(choice["message"]["content"])
            except json.JSONDecodeError as exc:
                return str(state.get("error") or "") == str(exc)
            return False
        except (OSError, RuntimeError, ValueError, KeyError, IndexError, TypeError):
            return False
    format_error = state.get("code") == "AI_REFINE_PLANNER_FORMAT_ERROR" or re.match(
        r"^v2 API/解析失败 \(重试 \d+ 次后\): JSONDecodeError:", str(state.get("error") or ""),
    )
    schema_error = str(state.get("error") or "").startswith("v2 schema 不合规: [")
    if not (format_error or schema_error):
        return False
    from ai_refine_v2 import refine_planner
    try:
        operations = CostJournal(task_dir).load()["operations"]
        if set(operations) != {"planner"} or operations["planner"]["status"] != "completed":
            return False
        response_path = task_dir / "_planner_response.json"
        if response_path.stat().st_size > 1_000_000:
            return False
        response = _read_json(response_path) or {}
        choice = response["choices"][0]
        if choice.get("finish_reason") != "stop":
            return False
        planning = refine_planner._extract_json(choice["message"]["content"])
        refine_planner._restore_specification_qualifiers(planning)
        inputs = _read_json(task_dir / "_input.json") or {}
        if isinstance(inputs.get("product_text"), str):
            refine_planner._normalize_plan_structure(planning, inputs["product_text"])
        return (planning.get("planning_version") == refine_planner.PLANNING_VERSION
                and isinstance(inputs.get("product_text"), str)
                and not refine_planner._validate_schema_v2(
                    planning, inputs["product_text"], inputs.get("product_title"),
                    require_visual_strategy=planning.get("visual_strategy_version") is not None))
    except (OSError, RuntimeError, ValueError, KeyError, IndexError, TypeError, AttributeError):
        return False


class PaidResultRecoveryRequired(RuntimeError):
    """Paid provider results exist and must be recovered, never resubmitted."""

    do_not_retry = True
    outcome_unknown = False
    recovery_required = True


# Last real progress of each task (a heartbeat only proves the worker is alive), its last
# real message, and how many waits are open (one heartbeat per task even when nested).
_LAST_PROGRESS: dict[str, float] = {}
_LAST_MESSAGE: dict[str, str] = {}
_KEEP_ALIVE_DEPTH: dict[str, int] = {}
# A worker waiting on the image service reports itself alive this often. The desktop
# treats a task with no update for 5 minutes as stuck and let a new click buy the
# whole page again while the old one was still drawing (2026-11-17: APIMart took up to
# 13.5 minutes for one image; customers paid again and got no page).
HEARTBEAT_SECONDS = 20
SLOW_NOTICE_SECONDS = 90


def _set(task_id: str, _heartbeat: bool = False, **fields):
    with _TASKS_LOCK:
        st = _TASKS.get(task_id)
        if st is None:
            return
        for k, v in fields.items():
            setattr(st, k, v)
        st.updated_at = time.time()
        st.elapsed_s = round(time.time() - st.started_at, 1)
        if not _heartbeat and task_id in _KEEP_ALIVE_DEPTH:
            _LAST_PROGRESS[task_id] = st.updated_at
            if "progress_msg" in fields:
                _LAST_MESSAGE[task_id] = str(fields["progress_msg"] or "")


@contextlib.contextmanager
def _keep_alive(task_id: str):
    """While the body waits on the image service, keep the task visibly alive and say how
    long the wait has been, so nobody starts the page again."""
    with _TASKS_LOCK:
        depth = _KEEP_ALIVE_DEPTH.get(task_id, 0)
        _KEEP_ALIVE_DEPTH[task_id] = depth + 1
        if depth == 0:
            # Every wait is timed from its own start, never from an earlier run of the task.
            _LAST_PROGRESS[task_id] = time.time()
    if depth:
        try:
            yield
        finally:
            with _TASKS_LOCK:
                _KEEP_ALIVE_DEPTH[task_id] -= 1
        return
    stop = _heartbeat_threading.Event()

    def beat():
        notice = False
        while not stop.wait(HEARTBEAT_SECONDS):
            idle = time.time() - _LAST_PROGRESS.get(task_id, time.time())
            if stop.is_set():
                return
            if idle >= SLOW_NOTICE_SECONDS:
                minutes, seconds = divmod(int(idle), 60)
                notice = True
                _set(task_id, _heartbeat=True, progress_msg=(
                    f"生图服务较忙，图片还在生成（已等 {minutes} 分 {seconds} 秒），"
                    "请不要重新点生成；完成后自动继续，不会重复扣费"))
            elif notice and task_id in _LAST_MESSAGE:
                # Work moved again: show its own message instead of a frozen wait.
                notice = False
                _set(task_id, _heartbeat=True, progress_msg=_LAST_MESSAGE[task_id])
            else:
                _set(task_id, _heartbeat=True)

    worker = _heartbeat_threading.Thread(target=beat, name=f"refine-heartbeat-{task_id}", daemon=True)
    worker.start()
    try:
        yield
    finally:
        stop.set()
        # No beat may land after the wait (it would cover "完成" with the slow notice).
        worker.join(timeout=5)
        with _TASKS_LOCK:
            _KEEP_ALIVE_DEPTH.pop(task_id, None)
            _LAST_PROGRESS.pop(task_id, None)
            _LAST_MESSAGE.pop(task_id, None)


def _atomic_write_json(path: Path, payload: dict) -> None:
    """Write JSON through a same-directory temporary file and atomic replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temp_path = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        with temp_path.open("w", encoding="utf-8", newline="\n") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_path, path)
    finally:
        try:
            temp_path.unlink(missing_ok=True)
        except OSError:
            pass


def _result_counts(blocks: list[dict], planned_count: int) -> tuple[int, int, int]:
    planned = max(int(planned_count or 0), len(blocks))
    success = sum(1 for block in blocks if bool(block.get("success")))
    failed = max(planned - success, 0)
    return planned, success, failed


def _task_identity(task_id: str) -> tuple[int | None, str]:
    with _TASKS_LOCK:
        state = _TASKS.get(task_id)
        if state is None:
            return None, "unknown"
        return state.user_id, state.mode


def _persist_recovery(
    task_dir: Path,
    blocks: list[dict],
    total_cost_rmb: float,
    planned_count: int,
    *,
    status: str,
    error: str = "",
    schema_mode: str = "",
    code: str = "",
) -> dict:
    """Persist provider URLs and local download state before terminal assembly."""
    planned, success, failed = _result_counts(blocks, planned_count)
    user_id, mode = _task_identity(task_dir.name)
    payload = {
        "schema_version": 1,
        "task_id": task_dir.name,
        "user_id": user_id,
        "mode": mode,
        "schema_mode": schema_mode,
        "status": status,
        "planned_count": planned,
        "success_count": success,
        "failed_count": failed,
        "total_cost_rmb": float(total_cost_rmb or 0.0),
        "raw_urls": [str(block.get("raw_url") or "") for block in blocks],
        "blocks": blocks,
        "error": str(error or ""),
        "code": str(code or ""),
        "updated_at": time.time(),
    }
    _atomic_write_json(task_dir / "_recovery.json", payload)
    return payload


def _read_json(path: Path) -> dict | None:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return None
    return value if isinstance(value, dict) else None


def _status_from_record(task_id: str, data: dict, *, terminal: bool) -> dict:
    blocks = data.get("blocks", []) or []
    raw_urls = data.get("raw_urls", []) or []
    inferred_planned, inferred_success, inferred_failed = _result_counts(
        blocks, int(data.get("planned_count", 0) or len(raw_urls) or len(blocks)),
    )
    planned = int(data.get("planned_count", inferred_planned) or inferred_planned)
    success = int(data.get("success_count", inferred_success) or 0)
    failed = int(data.get("failed_count", inferred_failed) or 0)
    planned = max(planned, len(blocks), success + failed)
    failed = max(failed, planned - success)
    if terminal:
        status = str(data.get("terminal_status") or "").strip()
        if status not in {"success", "partial_success"}:
            status = "success" if failed == 0 else "partial_success"
        if status == "success" and failed:
            status = "partial_success"
        progress_pct = 100
        progress_msg = (
            "已完成 (从磁盘恢复)"
            if status == "success"
            else f"部分完成 {success}/{planned} (从磁盘恢复)"
        )
    else:
        recorded_status = str(data.get("status") or "").strip()
        # A persisted recovery worker disappears when the process exits.  Do not
        # expose that stale disk marker as a live worker after restart; make the
        # original task recoverable again instead.
        if recorded_status == "running_recovery":
            recorded_status = "recovery_required"
        status = (
            recorded_status
            if recorded_status in {
                "outcome_unknown", "recovery_required", "failed",
            }
            else "recovery_required"
        )
        progress_pct = 100 if status == "failed" else 90
        progress_msg = (
            "原付费任务结果仍不确定，已停止自动重提"
            if status == "outcome_unknown"
            else (
                "原任务已明确失败，未自动重提"
                if status == "failed"
                else "已保留付费结果，等待恢复下载/拼装"
            )
        )
    return {
        "task_id": task_id,
        "user_id": data.get("user_id"),
        "status": status,
        "mode": data.get("mode", "unknown"),
        "progress_pct": progress_pct,
        "progress_msg": progress_msg,
        "started_at": 0.0,
        "elapsed_s": 0.0,
        "cost_rmb": float(data.get("total_cost_rmb", 0.0) or 0.0),
        "planning": None,
        "blocks": blocks,
        "raw_urls": raw_urls,
        "assembled_url": "",
        "planned_count": planned,
        "success_count": success,
        "failed_count": failed,
        "error": str(data.get("error") or ""),
        "code": str(data.get("code") or ""),
        "error_trace": "",
    }


def list_task_history(user_id, *, is_admin: bool = False, limit: int = 100) -> list[dict]:
    """This user's detail-image tasks that have images on disk, newest first, for re-downloading.

    User 2026-11-16: after several products the earlier results could not be found
    again (the page only remembers the last task). Each task keeps its images and
    _summary.json; this reads only small JSON files, newest first, and stops at
    `limit`. A task replaced by a later "重做这张" of it is left out (the redo holds
    the full set). A damaged task record is skipped, never failing the list.
    """
    items: list[dict] = []
    if not _OUTPUT_BASE.is_dir():
        return items
    pattern = re.compile(r"v2_(\d{10,16})_[0-9a-f]{4,16}")
    folders = sorted(((int(m.group(1)), d) for d in _OUTPUT_BASE.iterdir()
                      if d.is_dir() and (m := pattern.fullmatch(d.name))), key=lambda pair: pair[0], reverse=True)
    replaced: set[str] = set()
    for created_ms, task_dir in folders:
        if len(items) >= max(1, int(limit)):
            break
        try:
            stopped = _read_json(task_dir / "_stopped.json")
            summary = (_read_json(task_dir / "_recovery.json") or stopped) if stopped else _read_json(task_dir / "_summary.json")
            if not summary or task_dir.name in replaced:
                continue
            if summary.get("user_id") != user_id and not is_admin:
                continue
            blocks = [b for b in (summary.get("blocks") or []) if isinstance(b, dict)]
            detail = [b for b in blocks if b.get("success") and b.get("image_url")
                      and "_square_" not in str(b.get("block_id") or "")]
            if not detail and not stopped:
                continue
            failed = int(summary.get("failed_count") or 0)
            finished = (not stopped and summary.get("terminal_status") in {"success", "partial_success"}
                        and (failed == 0 or summary.get("finished_with_missing_screens") is True)
                        and bool(summary.get("assembled_url")))
            reroll = _read_json(task_dir / "_reroll.json")
            if reroll and finished and isinstance(reroll.get("source_task_id"), str):
                replaced.add(reroll["source_task_id"])
            inputs = _read_json(task_dir / "_input.json") or {}
            name = str(inputs.get("product_title") or "").strip() or str(summary.get("product") or "").strip()
            items.append({
                "task_id": task_dir.name,
                "product_name": name[:60],
                "created_at_ms": created_ms,
                "screen_count": int(summary.get("success_count") or 0) if stopped else len(detail),
                **({"stopped": True} if stopped else {}),
                "finished": finished,
                "has_long_image": finished,
                "thumbnail_url": f"/api/ai-refine-v2/thumb/{task_dir.name}" if detail else "",
            })
        except Exception:
            continue
    return items


def task_thumbnail(task_id: str, user_id, *, is_admin: bool = False) -> Path | None:
    """A small cached preview (first detail screen) for the history list; None if not allowed."""
    if not re.fullmatch(r"v2_\d{10,16}_[0-9a-f]{4,16}", task_id or ""):
        return None
    task_dir = _OUTPUT_BASE / task_id
    summary = _read_json(task_dir / "_summary.json")
    if not summary and (task_dir / "_stopped.json").is_file():
        summary = _read_json(task_dir / "_recovery.json")
    if not summary or (summary.get("user_id") != user_id and not is_admin):
        return None
    thumb = task_dir / "_thumb.jpg"
    if thumb.is_file():
        return thumb
    for block in summary.get("blocks") or []:
        if not isinstance(block, dict) or not block.get("success") or "_square_" in str(block.get("block_id") or ""):
            continue
        source = task_dir / Path(str(block.get("file") or "")).name
        if not source.is_file():
            continue
        try:
            from PIL import Image
            with Image.open(source) as image:
                image = image.convert("RGB")
                image.thumbnail((160, 160))
                image.save(thumb, "JPEG", quality=80)
            return thumb
        except Exception:
            return None
    return None


def get_task_status(task_id: str) -> dict | None:
    """读 task 状态. 优先 in-memory, 缺失时从磁盘 _summary.json 重建.

    Why fallback: in-memory _TASKS 在 worker 重启 / 内存清理后会丢失,
    但磁盘 _summary.json + 8 屏图 + assembled.png 仍保留. 不 fallback 的话
    端点返 404 → 前端误报"AI精修失败" (实际任务已成功). 真实事故见
    2026-05-07 v2_1778126382035_b3cca1: 8 屏 success + assembled.png 13MB
    在磁盘但 _TASKS 内存丢, 用户被迫重跑浪费 ¥5.6.

    桌面任务把 user_id 持久化到 _summary.json，重启后仍可执行 owner 校验。
    早期没有 user_id 的历史任务继续只允许 admin 读取。
    """
    with _TASKS_LOCK:
        st = _TASKS.get(task_id)
        if st:
            return st.to_dict()

    # Fallback: only a decodable assembled image plus terminal summary is success.
    task_dir = _OUTPUT_BASE / task_id
    stopped = _read_json(task_dir / "_stopped.json")
    if stopped:
        return _with_costs(task_id, {**stopped, "task_id": task_id})
    summary_data = _read_json(task_dir / "_summary.json")
    if summary_data is not None:
        result = _status_from_record(task_id, summary_data, terminal=True)
        # A finished task that simply lacks a failed screen stays finished.
        if result["failed_count"] and summary_data.get("finished_with_missing_screens") is not True:
            # Old partial summaries are previews, never a completion marker.
            # Prefer newer continuation checkpoints over that stale preview.
            recovery = _read_json(task_dir / "_recovery.json")
            if recovery:
                result = _status_from_record(task_id, recovery, terminal=False)
            else:
                result.update(status="recovery_required", progress_pct=90)
            result["planning"] = _read_json(task_dir / "_planning.json")
            return _with_costs(task_id, result)
        result["planning"] = _read_json(task_dir / "_planning.json")
        try:
            _validate_assembled_png(task_dir / "assembled.png")
        except Exception as exc:
            result["status"] = (
                "recovery_required" if any(result["raw_urls"]) else "failed"
            )
            result["progress_pct"] = 90
            result["progress_msg"] = "成品校验失败，已保留原始结果"
            result["error"] = f"assembled.png 校验失败: {exc}"
            return result
        result["assembled_url"] = f"/static/ai_refine_v2/{task_id}/assembled.png"
        return _with_costs(task_id, result)

    recovery_data = _read_json(task_dir / "_recovery.json")
    if recovery_data is not None and (
        recovery_data.get("status") in {
            "outcome_unknown", "recovery_required", "running_recovery", "failed",
        }
        or any(recovery_data.get("raw_urls", []) or [])
        or any(
            str(block.get("provider_task_id") or "")
            for block in (recovery_data.get("blocks", []) or [])
            if isinstance(block, dict)
        )
    ):
        return _with_costs(task_id, _status_from_record(task_id, recovery_data, terminal=False))
    pricing_state = _read_json(task_dir / "_pricing_required.json")
    if pricing_state:
        return _with_costs(task_id, {**pricing_state, "task_id": task_id,
            "status": "pricing_required", "planning": _read_json(task_dir / "_planning.json"),
            "progress_msg": pricing_state.get("error", "报价待核实，资料已保留"), "progress_pct": 20})
    costs = _read_json(task_dir / "_costs.json")
    if costs and costs.get("operations"):
        # A process died after recording a POST but before its normal checkpoint.
        saved_input = _read_json(task_dir / "_input.json") or {}
        return _with_costs(task_id, {"task_id": task_id, "user_id": saved_input.get("user_id"),
            "status": "outcome_unknown", "planning": _read_json(task_dir / "_planning.json"),
            "progress_msg": "原付费请求结果待核对，禁止重提", "progress_pct": 20})
    return None


# ─────────────────────────────────────────────────────────────
# Key 探测 + 模式决定 + 临时安全阀 (PRD §阶段五真测前)
# ─────────────────────────────────────────────────────────────
def _is_real_api_allowed() -> bool:
    """开发环境临时安全阀: 防止本机/UI 误点烧钱.

    仅 FLASK_ENV=development 时生效; 生产环境配了真 key 就应按真实模式运行.
    开发环境可用 V2_ALLOW_REAL_API=true 临时解锁真 API.
    """
    if os.environ.get("FLASK_ENV", "").strip().lower() != "development":
        return True
    return os.environ.get("V2_ALLOW_REAL_API", "").strip().lower() == "true"


def _apply_safety_valve(deepseek_key: str, gpt_image_key: str) -> tuple[str, str]:
    """安全阀闸门: 关时清空 keys, 让下游一律走 mock 路径.

    返回过滤后的 (deepseek_key, gpt_image_key). 安全阀开则透传.
    """
    if _is_real_api_allowed():
        return deepseek_key, gpt_image_key
    return "", ""


def _detect_mode(deepseek_key: str, gpt_image_key: str, *, planner_is_real: bool | None = None) -> str:
    # 安全阀关 + 任意真 key 在 → 强制 mock + 打提示日志, 防 UI 误点烧钱
    if not _is_real_api_allowed():
        if deepseek_key or gpt_image_key:
            print(
                "[v2-safety] real_api_allowed=False, forcing mock mode "
                "(set V2_ALLOW_REAL_API=true to unlock for stage-5 real test)"
            )
        return "mock"
    planner_available = bool(deepseek_key) if planner_is_real is None else planner_is_real
    if planner_available and gpt_image_key:
        return "real"
    if gpt_image_key:
        return "partial-mock"  # 真实生图可用，但未确认真实策划来源
    return "mock"  # planner 和 generator 全占位


# ─────────────────────────────────────────────────────────────
# Mock planning (无 DEEPSEEK_API_KEY 时用)
# ─────────────────────────────────────────────────────────────
def _load_mock_planning(product_text: str, product_title: str) -> dict:
    """回落到 4/23 demo 的 planning, 但把 product name 替换为当前输入."""
    if _MOCK_PLANNING.is_file():
        data = json.loads(_MOCK_PLANNING.read_text(encoding="utf-8"))
    else:
        data = {
            "product_meta": {
                "name": product_title or "产品",
                "category": "device",
                "primary_color": "orange and black",
                "key_visual_parts": ["主体", "操作面板"],
                "proportions": "compact unit",
            },
            "planning": {
                "total_blocks": 6,
                "block_order": [1, 2, 3, 4, 5, 6],
                "hero_scene_hint": "工业场景",
            },
            "selling_points": [
                {"idx": i, "text": f"卖点 {i}"} for i in range(1, 6)
            ],
        }
    # 用前端输入覆盖 name (让 UI 看起来"是我的产品")
    if product_title:
        data.setdefault("product_meta", {})["name"] = product_title
    return data


# ─────────────────────────────────────────────────────────────
# Mock images (无 REFINE_API_KEY 时用)
# ─────────────────────────────────────────────────────────────
def _copy_mock_images(task_dir: Path) -> list[dict]:
    """把 4/23 demo 的 6 张占位图复制到 task_dir.

    返回 blocks 列表 (含 block_id / visual_type / is_hero / file / image_url).
    """
    task_dir.mkdir(parents=True, exist_ok=True)
    mock_files = sorted(_MOCK_IMAGES_DIR.glob("block_*.jpg"))
    if len(mock_files) < 6:
        raise RuntimeError(
            f"Mock images 不足 6 张, 只找到 {len(mock_files)}. "
            f"请先跑过 4/23 的 demo 生成 {_MOCK_IMAGES_DIR}/block_*.jpg"
        )

    # 解析视觉类型 (从文件名: block_01_product_in_scene.jpg → product_in_scene)
    blocks = []
    for i, src in enumerate(mock_files[:6], start=1):
        stem_parts = src.stem.split("_", 2)
        visual_type = stem_parts[2] if len(stem_parts) >= 3 else "product_in_scene"
        dst_name = f"block_{i:02d}.jpg"
        dst = task_dir / dst_name
        shutil.copy2(src, dst)
        blocks.append({
            "block_id": i,
            "visual_type": visual_type,
            "is_hero": (i == 1),
            "file": dst_name,
            "image_url": f"/static/ai_refine_v2/{task_dir.name}/{dst_name}",
            "success": True,
            "placeholder": True,  # 标记是占位图, UI 可以显示 badge
        })
    return blocks


# ─────────────────────────────────────────────────────────────
# v2 mock helpers (PRD §阶段二·任务 2.2): 缺 key 时走 v2 mock 路径
# ─────────────────────────────────────────────────────────────
def _load_mock_planning_v2(product_text: str, product_title: str) -> dict:
    """v3 schema mock planning (PRD AI_refine_v3.1). 8 屏最小合规 dict.

    v3: 6 → 8 屏, 含必出 3 屏 (hero/brand_quality/spec_table),
    spec_table 屏走 SCOTT_OVERRIDE 模式 (deliberate_dna_divergence=True).
    unified_visual_treatment 含 v3 关键词 (warm golden-hour + industrial cool tones).

    每屏 prompt ≥200 字符, 让 generate_v2 不会因空 prompt 跳过.
    第一版用硬编码 fallback; 未来可选从 stage1_eval_output/ 加载真样本.
    """
    from ai_refine_v2.refine_planner import (
        _LAYOUT_HINTS_V2,
        _NEGATIVE_GUARD_PARTS_V2,
    )

    name = product_title or "MockProduct 测试产品"
    base_prompt = (
        "Mock planning v2 screen prompt with cinematic low-angle shot, "
        "industrial yellow body anchored at center-right, bold white display "
        "headline reading 「" + name + "」 at upper-left with generous negative "
        "space, cool steel-blue rim light, magazine-cover composition. "
        "All Chinese characters render sharp, accurate, no typos."
    )
    # v3.2 精修: 8 屏 (必出 4 屏 hero/brand_quality/spec_table/lifestyle_demo + 4 高优)
    roles = ["hero", "feature_wall", "scenario", "vs_compare",
             "detail_zoom", "lifestyle_demo", "brand_quality", "spec_table"]
    screens = []
    negative_guard = ". ".join(_NEGATIVE_GUARD_PARTS_V2) + "."
    for i, role in enumerate(roles, start=1):
        layout_hint = (_LAYOUT_HINTS_V2.get(role) or ("editorial layout",))[0]
        screen = {
            "idx": i,
            "role": role,
            "title": f"屏 {i} · {role}",
            "prompt": (
                f"Screen {i} ({role}): {base_prompt} "
                f"Layout contract: {layout_hint}. {negative_guard}"
            ),
        }
        # v3: SCOTT_OVERRIDE 屏 (spec_table / FAQ) 必须设 deliberate_dna_divergence=True
        if role in ("spec_table", "FAQ"):
            screen["deliberate_dna_divergence"] = True
        screens.append(screen)
    return {
        "product_meta": {
            "name": name,
            "category": "设备类",
            "primary_color": "industrial yellow",
            "key_visual_parts": ["body", "wheels", "sensor"],
        },
        "style_dna": {
            "color_palette": "mock palette with multiple tones for dev testing",
            "lighting": "mock lighting from upper-left with cool fill",
            "composition_style": "mock asymmetric editorial layout dev",
            "mood": "mock dev confident",
            "typography_hint": "mock sans-serif",
            # v3: unified_visual_treatment 改用 v3 关键词 (warm golden-hour + industrial cool tones)
            "unified_visual_treatment": (
                "mock cinematic photography with warm golden-hour atmosphere "
                "and industrial cool tones for technical screens, dev testing"
            ),
        },
        "screen_count": 8,
        "screens": screens,
    }


def _copy_mock_images_v2(task_dir: Path, n: int) -> list[dict]:
    """复制 N 张 4/23 占位图到 task_dir, 返回 v2 风格 blocks.

    n 屏 (6-10), 4/23 demo 只有 6 张, 不够时循环复用.
    block_id 用 'screen_<NN>_<role>' 格式 (跟 generate_v2 一致).
    """
    task_dir.mkdir(parents=True, exist_ok=True)
    mock_files = sorted(_MOCK_IMAGES_DIR.glob("block_*.jpg"))
    if not mock_files:
        raise RuntimeError(
            f"Mock images 一张都没找到. 请先跑过 4/23 demo 生成 "
            f"{_MOCK_IMAGES_DIR}/block_*.jpg"
        )
    roles = ["hero", "feature_wall", "scenario", "vs_compare",
             "spec_table", "brand_quality", "value_story", "detail_zoom",
             "feature_wall", "scenario"][:n]
    blocks: list[dict] = []
    for i, role in enumerate(roles, start=1):
        src = mock_files[(i - 1) % len(mock_files)]
        bid = f"screen_{i:02d}_{role}"
        dst_name = f"block_{i:02d}_{bid}.jpg"
        dst = task_dir / dst_name
        shutil.copy2(src, dst)
        blocks.append({
            "block_id": bid,
            "visual_type": role,
            "is_hero": (i == 1),
            "file": dst_name,
            "image_url": f"/static/ai_refine_v2/{task_dir.name}/{dst_name}",
            "raw_url": "",  # mock 没有 APIMart 原始 URL
            "success": True,
            "placeholder": True,  # 占位图 badge
        })
    return blocks


# ─────────────────────────────────────────────────────────────
# 真 Generator (REFINE_API_KEY 已配时)
# ─────────────────────────────────────────────────────────────
def _download_image(url: str, dst: Path, retries: int = 2,
                    timeout: int = 30,
                    preferred_route: str = "unknown") -> str:
    """沿用 APIMart 已验证路由下载结果；该路径绝不提交新生图任务。"""
    import ai_image_apimart

    return ai_image_apimart.download_result_image(
        url,
        dst,
        preferred_route=preferred_route,
        timeout=timeout,
        retries=retries,
    )


def _block_file(index: int, block_id: str) -> str:
    safe_id = block_id.replace("/", "_").replace("\\", "_")
    return f"block_{index:02d}_{safe_id}.jpg"


def _make_provider_checkpoint(
    task_dir: Path,
    provider_blocks: list[dict],
    planned_count: int,
    *,
    schema_mode: str,
    existing_blocks: list[dict] | None = None,
):
    """Return a block-bound callback that durably records every provider event."""
    checkpoint_lock = threading.Lock()
    blocks: list[dict] = []
    for idx, source in enumerate(provider_blocks):
        block_id = str(source.get("block_id") or f"block_{idx + 1}")
        filename = _block_file(idx + 1, block_id)
        blocks.append({
            "block_id": block_id,
            "visual_type": str(source.get("visual_type") or "screen"),
            "is_hero": bool(source.get("is_hero") or idx == 0),
            "file": filename,
            "image_url": f"/static/ai_refine_v2/{task_dir.name}/{filename}",
            "raw_url": "",
            "provider_task_id": "",
            "download_route": "unknown",
            "success": False,
            "placeholder": False,
            "error": "",
        })
    existing = {b["block_id"]: b for b in (existing_blocks or [])}
    blocks = [{**b, **existing.get(b["block_id"], {})} for b in blocks]
    by_id = {block["block_id"]: block for block in blocks}
    _persist_recovery(
        task_dir,
        blocks,
        0.0,
        planned_count,
        status="submitting",
        schema_mode=schema_mode,
    )

    def checkpoint(block_id: str, event: dict) -> None:
        with checkpoint_lock:
            block = by_id.get(str(block_id))
            if block is None:
                raise RuntimeError(f"未知 provider block_id: {block_id}")
            provider_task_id = str(event.get("provider_task_id") or "").strip()
            if provider_task_id:
                block["provider_task_id"] = provider_task_id
            route = str(event.get("route") or "").strip()
            if route in {"system", "direct"}:
                block["download_route"] = route
            raw_url = str(event.get("raw_url") or "").strip()
            if raw_url:
                block["raw_url"] = raw_url
            block["provider_status"] = str(event.get("event") or "")
            if event.get("error"):
                block["error"] = str(event["error"])
            _persist_recovery(
                task_dir,
                blocks,
                0.0,
                planned_count,
                status="generating",
                schema_mode=schema_mode,
            )
            _set(
                task_dir.name,
                blocks=blocks,
                raw_urls=[str(item.get("raw_url") or "") for item in blocks],
                planned_count=planned_count,
            )

    def downloaded(block_id: str, route: str = "") -> None:
        """A finished screen is on disk: show it now, before the rest of the page is done."""
        with checkpoint_lock:
            block = by_id.get(str(block_id))
            if block is None:
                return
            block["success"] = True
            if route in {"system", "direct"}:
                block["download_route"] = route
            _persist_recovery(task_dir, blocks, 0.0, planned_count, status="generating", schema_mode=schema_mode)
            _set(task_dir.name, blocks=blocks, planned_count=planned_count)

    checkpoint.downloaded = downloaded
    checkpoint.files = {block["block_id"]: block["file"] for block in blocks}
    return checkpoint


def _download_generation_results(
    result_blocks,
    task_dir: Path,
    total_cost_rmb: float,
    planned_count: int,
    *,
    schema_mode: str,
    is_v2: bool,
    progress_cb=None,
) -> list[dict]:
    """Checkpoint every provider URL, then download without any resubmission."""
    import ai_image_apimart

    checkpoint = _read_json(task_dir / "_recovery.json") or {}
    checkpoint_by_id = {
        str(block.get("block_id") or ""): block
        for block in (checkpoint.get("blocks", []) or [])
        if isinstance(block, dict)
    }
    blocks: list[dict] = []
    for idx, provider_block in enumerate(result_blocks):
        filename = _block_file(idx + 1, str(provider_block.block_id))
        raw_url = str(provider_block.image_url or "")
        provider_failed = bool(provider_block.placeholder or not raw_url)
        prior = checkpoint_by_id.get(str(provider_block.block_id), {})
        blocks.append({
            **({"reused": True} if prior.get("reused") else {}),
            "block_id": provider_block.block_id,
            "visual_type": provider_block.visual_type,
            "is_hero": (idx == 0) if is_v2 else (provider_block.block_id == "hero"),
            "file": filename,
            "image_url": f"/static/ai_refine_v2/{task_dir.name}/{filename}",
            "raw_url": raw_url,
            "provider_task_id": str(prior.get("provider_task_id") or ""),
            "download_route": str(
                prior.get("download_route")
                or ai_image_apimart.get_result_route(raw_url)
            ),
            "success": bool(prior.get("success") and raw_url and raw_url == prior.get("raw_url")
                            and prior.get("file") == filename and (task_dir / filename).is_file()),
            "placeholder": provider_failed,
            "error": str(provider_block.error or ""),
        })

    # This write is deliberately before the first network GET. A crash or CDN
    # outage can no longer erase URLs for already-billed provider results.
    _persist_recovery(
        task_dir,
        blocks,
        total_cost_rmb,
        planned_count,
        status="results_ready",
        schema_mode=schema_mode,
    )

    download_errors: list[str] = []

    # Each screen (3-4 MB) was fetched one after another, about 20 s for a 12-screen page after
    # the last image was ready. They are fetched together now; the record is still written by
    # this thread only, after each screen, so a crash keeps every finished screen.
    def fetch(block):
        destination = task_dir / block["file"]
        selected_route = block["download_route"] if _valid_local_image(destination) else _download_image(
            block["raw_url"],
            destination,
            retries=2,
            preferred_route=block["download_route"],
        )
        if not _valid_local_image(destination):
            raise PaidResultRecoveryRequired(
                f"下载后的图片无法解码: {block['block_id']}"
            )
        return selected_route

    to_fetch = [block for block in blocks if block["raw_url"] and not block["placeholder"]]
    fetched = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=IMAGE_CONCURRENCY) as pool:
        futures = {pool.submit(fetch, block): block for block in to_fetch}
        for future in concurrent.futures.as_completed(futures):
            block = futures[future]
            fetched += 1
            try:
                selected_route = future.result()
                block["download_route"] = selected_route or block["download_route"]
                block["success"] = True
            except Exception as exc:
                block["placeholder"] = True
                block["error"] = str(exc)
                download_errors.append(f"{block['block_id']}: {exc}")
            _persist_recovery(
                task_dir,
                blocks,
                total_cost_rmb,
                planned_count,
                status="downloading",
                schema_mode=schema_mode,
            )
            # After the screen is recorded: a display update never loses a downloaded screen.
            if progress_cb:
                try:
                    progress_cb(80 + int(fetched / max(len(to_fetch), 1) * 4),
                                f"生图已完成，正在下载图片 {fetched}/{len(to_fetch)}…")
                except Exception:
                    pass
    if download_errors:
        message = (
            f"本地下载 {len(download_errors)}/{len(blocks)} 张付费结果失败: "
            f"{download_errors}. 原始 URL 已原子保存，禁止重新提交生图任务."
        )
        _persist_recovery(
            task_dir,
            blocks,
            total_cost_rmb,
            planned_count,
            status="recovery_required",
            error=message,
            schema_mode=schema_mode,
        )
        raise PaidResultRecoveryRequired(message)

    _persist_recovery(
        task_dir,
        blocks,
        total_cost_rmb,
        planned_count,
        status="ready_for_assembly",
        schema_mode=schema_mode,
    )
    return blocks


def _run_real_generator(planning: dict, product_image_url: str,
                        gpt_image_key: str, task_dir: Path,
                        progress_cb) -> tuple[list[dict], float]:
    """调 refine_generator.generate() 真调 APIMart, 下载图到 task_dir.

    progress_cb(pct, msg): 回调给 task state 更新进度. 分母按实际 block_order 算
    (planner 可能输出 ≠6 个 block, 比如 force_vs/force_scenes 会多加屏).

    BlockResult 的 schema: block_id(str) / visual_type(str) / prompt(str) /
    image_url(Optional[str]) / error(Optional[str]) / placeholder(bool).
    **没有 is_hero / success** — 这些要在本函数里推导.

    下载失败策略 (2026-04-24 后): 不再 placeholder 静默. 任何 block 下载失败
    重试耗尽后, 汇总错误并 raise RuntimeError, 让 _worker 走 failed 分支.
    每个 block 输出 dict 里保留 `raw_url` 字段 — 原始 APIMart CDN URL, 供救图.
    """
    from ai_refine_v2 import refine_generator
    from ai_refine_v2.pricing import read_quote

    task_dir.mkdir(parents=True, exist_ok=True)

    # 真实 block 总数以 planning.block_order 为准, 不硬编码 6
    plan_section = planning.get("planning") or {}
    total = len(plan_section.get("block_order") or []) or 6
    image_profile = _task_image_profile(task_dir)
    journal = CostJournal(task_dir)
    journal.require_active()
    quote = read_quote(include_planner=False, image_profile=image_profile)
    journal.set_plan(quote, total)
    provider_checkpoint = _make_provider_checkpoint(
        task_dir,
        refine_generator._build_blocks(planning),
        total,
        schema_mode="v1",
    )

    completed = {"count": 0}

    def wrapped_api_call(
        prompt, image_data_url, api_key, thinking, size, *, lifecycle_callback=None, block_id="",
    ):
        url = journal.image_call(
            quote, refine_generator._default_api_call,
            prompt,
            image_data_url,
            api_key,
            thinking=thinking,
            size=size,
            image_profile=image_profile,
            before_submit=journal.require_active,
            lifecycle_callback=lifecycle_callback,
            block_id=block_id,
        )
        completed["count"] += 1
        # 进度窗口 20-80 (前 20 给 planner, 后 20 给 assembler), 均摊到 total 张
        pct = 20 + int(completed["count"] / max(total, 1) * 60)
        progress_cb(min(pct, 80),
                    f"AI 精修中 {completed['count']}/{total}")
        return url

    result = refine_generator.generate(
        planning=planning,
        product_cutout_url=product_image_url,
        api_key=gpt_image_key,
        api_call_fn=wrapped_api_call,
        concurrency=IMAGE_CONCURRENCY,
        max_retries_hero=1,
        max_retries_sp=1,
        cost_per_call_rmb=quote["image_unit_cny"],
        lifecycle_callback=provider_checkpoint,
    )

    blocks = _download_generation_results(
        result.blocks,
        task_dir,
        result.total_cost_rmb,
        total,
        schema_mode="v1",
        is_v2=False,
        progress_cb=progress_cb,
    )
    return blocks, result.total_cost_rmb


# ─────────────────────────────────────────────────────────────
# v2 真 Generator (PRD §阶段二·任务 2.2): 4 刀 A/B/D guard 复用
# ─────────────────────────────────────────────────────────────
def _run_real_generator_v2(planning_v2: dict, product_image_url: str,
                            gpt_image_key: str, task_dir: Path,
                            progress_cb, *, resume_blocks: list[dict] | None = None) -> tuple[list[dict], float]:
    with _keep_alive(task_dir.name):
        return _generate_and_download_v2(planning_v2, product_image_url, gpt_image_key, task_dir,
                                         progress_cb, resume_blocks=resume_blocks)


class PreviousResultPending(PricingRequired):
    """Resume from the new plan once the earlier purchase can be confirmed."""
    code = "AI_REFINE_PREVIOUS_RESULT_PENDING"

    def __init__(self, message, source=None):
        super().__init__(message)
        self.source_id = source.name if source else ""


def _stopped_sources(task_dir, *, same_draft=False):
    """Walk consecutive revisions of this owner's upload, including repeated stops."""
    if (task_dir / "_reroll.json").exists():
        return  # An explicit single-screen redo always asks for a new picture.
    fields = ("image_profile", "product_category")
    if same_draft:
        fields += ("product_text", "product_title", "product_style")
    inputs = _read_json(task_dir / "_input.json") or {}
    seen = {task_dir.name}
    source_id = inputs.get("stopped_task_id")
    while source_id:
        if not isinstance(source_id, str) or source_id in seen or not re.fullmatch(r"v2_\d{10,16}_[0-9a-f]{4,16}", source_id):
            raise PreviousResultPending("无法核对原任务编号，未提交新请求。")
        seen.add(source_id)
        source = _OUTPUT_BASE / source_id
        old = _read_json(source / "_input.json")
        if not old or not CostJournal(source).stop_path.exists() or old.get("user_id") != inputs.get("user_id"):
            raise PreviousResultPending("无法核对原任务资料，未提交新请求。")
        if inputs.get("product_image_url") != old.get("product_image_url"):
            break
        if all(inputs.get(k) == old.get(k) for k in fields):
            yield source
        source_id = old.get("stopped_task_id")


def _retained_screens(task_dir, requested):
    """Only reuse an identical drawing for the same uploaded product, never by position alone."""
    from ai_refine_v2.refine_generator import _build_blocks_v2
    retained = {}
    for source in _stopped_sources(task_dir):
        plan = _read_json(source / "_planning.json") or {}
        previous = {b["block_id"]: b for b in _build_blocks_v2(plan)}
        reroll = _read_json(source / "_reroll.json") or {}
        saved = {b["block_id"]: b for b in reroll.get("base_blocks", []) if b.get("success")}
        saved.update({b["block_id"]: b for b in (_read_json(source / "_recovery.json") or {}).get("blocks", [])})
        operations = CostJournal(source).load()["operations"]
        purchased = {op.get("block_id"): op for key, op in operations.items()
                     if key.startswith("image:") and op["status"] != "failed"}
        if not previous and (purchased or saved):
            raise PreviousResultPending("无法核对原生图方案，未重复提交。")
        for index, block in enumerate(requested, 1):
            bid = block["block_id"]
            if bid in retained or previous.get(bid) != block:
                continue
            item = saved.get(bid, {})
            receipt = purchased.get(bid, {})
            url = item.get("raw_url") or receipt.get("raw_url")
            if not url:
                if receipt or item.get("success") or (item.get("provider_task_id") and not any(
                        op.get("block_id") == bid and op["status"] == "failed" for op in operations.values())):
                    raise PreviousResultPending("有相同图片仍待取回，未重复提交。", source)
                continue
            filename = _block_file(index, bid)
            original = source / Path(str(item.get("file") or "")).name
            if _valid_local_image(original):
                shutil.copyfile(original, task_dir / filename)
            # The source owns the charge. The new task inherits only the asset
            # and its download fallback, never the old operation or its price.
            retained[bid] = {"block_id": bid, "raw_url": url, "reused": True,
                             "success": _valid_local_image(task_dir / filename)}
        if len(retained) == len(requested):
            break
    return list(retained.values())


def _generate_and_download_v2(planning_v2: dict, product_image_url: str,
                              gpt_image_key: str, task_dir: Path,
                              progress_cb, *, resume_blocks: list[dict] | None = None) -> tuple[list[dict], float]:
    """调 refine_generator.generate_v2() 真调 APIMart, 下载图到 task_dir.

    跟 _run_real_generator (v1) 完全等价的 4 刀 guard 模式, 只是调 generate_v2:
      A 刀: _build_noproxy_opener + _download_image (下载绕代理, 共享 v1 实现)
      B 刀: dl_errors 汇总 raise (下载失败 raise, 不静默 placeholder)
      D 刀: blocks[i].raw_url 保留 APIMart CDN URL (下载挂掉时救图用)

    E 刀 (assembled.png 太小) 在 _run_assembler_v2 里独立守门.
    """
    from ai_refine_v2 import refine_generator
    from ai_refine_v2.pricing import read_quote

    task_dir.mkdir(parents=True, exist_ok=True)

    # v2 总屏数从 screens 数组算 (跟 _run_real_generator 用 block_order 等价)
    screens = planning_v2.get("screens") or []
    total = len(screens)
    policy_version = (_read_json(task_dir / "_quality_policy.json") or {}).get("version")
    if policy_version in (10, 11, 12, 13, 14, 15, 16):
        from ai_refine_v2.visual_merchandising import validate
        if policy_version in (11, 12, 13, 14, 15, 16):
            from ai_refine_v2.visual_merchandising import BUYER_VERSION
            if planning_v2.get("buyer_value_version") != BUYER_VERSION:
                raise ValueError("缺少买方收益策划版本，尚未提交生图")
        if policy_version == 12:
            from ai_refine_v2.visual_merchandising import OUTLINE_VERSION
            if planning_v2.get("buyer_outline_version") != OUTLINE_VERSION:
                raise ValueError("缺少买方实际作用编排版本，尚未提交生图")
        if policy_version == 13:
            from ai_refine_v2.visual_merchandising import COPY_VERSION
            if planning_v2.get("copy_edit_version") != COPY_VERSION:
                raise ValueError("缺少保留画面的文案编辑版本，尚未提交生图")
        if policy_version in (14, 15, 16):
            from ai_refine_v2.visual_merchandising import AUTO_VERSION
            if planning_v2.get("automatic_planning_version") != AUTO_VERSION:
                raise ValueError("缺少自动用途与画面策划版本，尚未提交生图")
        if policy_version in (15, 16):
            from ai_refine_v2.visual_merchandising import DELIVERY_VERSION
            if planning_v2.get('visual_delivery_version') != DELIVERY_VERSION:
                raise ValueError('缺少分级校验版本，尚未提交生图')
        if policy_version == 16:
            from ai_refine_v2.visual_merchandising import CAPTION_REPAIR_VERSION
            if planning_v2.get('caption_repair_version') != CAPTION_REPAIR_VERSION:
                raise ValueError('Missing automatic caption repair policy; images not submitted')
        evidence = planning_v2.get("input_evidence") or {}
        validate(planning_v2, evidence.get("product_text", ""),
                 evidence.get("product_title", ""), evidence.get("product_category"))
    if policy_version in (7, 8, 9):
        from collections import Counter
        from ai_refine_v2.buyer_copy import validate_quantity, copy_fields
        source = (planning_v2.get("input_evidence") or {}).get("product_text", "")
        if not source:
            raise ValueError("缺少买点原文，尚未提交生图")
        validate_quantity(planning_v2, source)
        if total > 15 or total != planning_v2.get("screen_count"):
            raise ValueError("买点图片队列数量异常，尚未提交生图")
        if Counter(s.get("selling_point_id") for s in screens if s.get("selling_point_id")) != Counter(
            p["id"] for p in planning_v2["selling_points"]
        ):
            raise ValueError("买点与实际图片队列不一致，尚未提交生图")
        for screen in screens:
            if screen.get("selling_point_id"):
                copy_fields(screen, screen.get("evidence") or [])
        if policy_version in (8, 9):
            from ai_refine_v2.planning_quality import check_plan_quality
            if check_plan_quality(planning_v2, source, grounded_copy=True):
                raise ValueError("买点仍含无依据承诺或画面问题，尚未提交生图")
    image_profile = _task_image_profile(task_dir)
    journal = CostJournal(task_dir)
    journal.require_active()
    quote = read_quote(include_planner=False, image_profile=image_profile)
    requested = refine_generator._build_blocks_v2(planning_v2)
    existing = resume_blocks if resume_blocks is not None else _retained_screens(task_dir, requested)
    completed = {b["block_id"]: b["raw_url"] for b in existing
                 if (b.get("success") or b.get("reused")) and b.get("raw_url")}
    journal.set_plan(quote, total, completed_blocks=completed if existing else None)
    provider_checkpoint = _make_provider_checkpoint(
        task_dir,
        requested,
        total,
        schema_mode="v2",
        existing_blocks=existing,
    )

    completed_count = len(completed)

    def wrapped_api_call(
        prompt, image_data_url, api_key, thinking, size, *, lifecycle_callback=None, block_id="",
    ):
        nonlocal completed_count
        url = journal.image_call(
            quote, refine_generator._default_api_call,
            prompt,
            image_data_url,
            api_key,
            thinking=thinking,
            size=size,
            image_profile=image_profile,
            before_submit=journal.require_active,
            lifecycle_callback=lifecycle_callback,
            block_id=block_id,
            retry_not_submitted=resume_blocks is not None,
        )
        completed_count += 1
        # 进度窗口 20-80 (前 20 给 planner, 后 20 给 assembler)
        pct = 20 + int(completed_count / max(total, 1) * 60)
        progress_cb(min(pct, 80),
                    f"AI 精修 v2 中 {completed_count}/{total}")
        return url

    # Each finished screen is downloaded at once so the customer sees it while the slower ones
    # are still drawing (2026-11-17: one image could take 10 minutes and the page showed nothing
    # until all were done). The final download step skips screens already on disk.
    early_downloads = concurrent.futures.ThreadPoolExecutor(max_workers=IMAGE_CONCURRENCY)

    def fetch_early(block_id: str, raw_url: str, route: str) -> None:
        try:
            destination = task_dir / provider_checkpoint.files[block_id]
            if not _valid_local_image(destination):
                route = _download_image(raw_url, destination, retries=1, preferred_route=route or "unknown") or route
            if _valid_local_image(destination):
                provider_checkpoint.downloaded(block_id, route)
        except Exception:
            pass  # The final download step tries again; a screen is never lost here.

    def lifecycle(block_id, event):
        provider_checkpoint(block_id, event)
        raw_url = str((event or {}).get("raw_url") or "").strip()
        if raw_url and block_id in provider_checkpoint.files:
            early_downloads.submit(fetch_early, block_id, raw_url, str(event.get("route") or ""))

    try:
        result = refine_generator.generate_v2(
            planning_v2=planning_v2,
            product_cutout_url=product_image_url,
            api_key=gpt_image_key,
            api_call_fn=wrapped_api_call,
            concurrency=IMAGE_CONCURRENCY,
            max_retries_hero=1,
            max_retries_sp=1,
            cost_per_call_rmb=quote["image_unit_cny"],
            lifecycle_callback=lifecycle,
            completed_blocks=completed,
        )
    finally:
        early_downloads.shutdown(wait=True)

    blocks = _download_generation_results(
        result.blocks,
        task_dir,
        result.total_cost_rmb,
        total,
        schema_mode="v2",
        is_v2=True,
        progress_cb=progress_cb,
    )
    return blocks, result.total_cost_rmb


# ─────────────────────────────────────────────────────────────
# Assembler (Jinja + Playwright 截图)
# ─────────────────────────────────────────────────────────────
def _validate_assembled_png(
    path: Path,
    min_bytes: int = 100_000,
    min_width: int = 100,
    min_height: int = 100,
) -> tuple[int, int]:
    """检查 assembled.png 可完整解码、尺寸合理且不是微小空壳.

    2026-04-24 案例: 5 张 block 图下载失败 → Playwright 截 HTML 时 <img> 全 broken
    → 截出 1500×1800 纯白 PNG, 仅 11841 字节. 正常成品应 > 1MB.
    这是整条管线最后一道资产完整性 guard — 即便前面所有检查都漏了, 这里也能挡下.
    """
    if not path.is_file():
        raise RuntimeError(f"assembled.png 不存在: {path}")
    size = path.stat().st_size
    if size < 100:
        raise RuntimeError(
            f"assembled.png 太小 ({size} 字节 < {min_bytes}), "
            f"疑源图缺失导致纯白 PNG. 请查上游 block 下载."
        )
    try:
        from PIL import Image

        with Image.open(path) as image:
            if image.format != "PNG":
                raise RuntimeError(f"格式不是 PNG: {image.format!r}")
            image.load()
            width, height = image.size
            # A single valid cover can compress below the old eight-screen
            # byte threshold. Reject blank images, not low-entropy designs.
            if size < min_bytes and all(lo == hi for lo, hi in image.convert("RGB").getextrema()):
                raise RuntimeError(f"assembled.png 太小且为纯色空图 ({size} 字节)")
    except Exception as exc:
        raise RuntimeError(f"assembled.png 无法完整解码: {exc}") from exc
    if width < min_width or height < min_height:
        raise RuntimeError(
            f"assembled.png 尺寸太小 ({width}x{height}), "
            f"至少需要 {min_width}x{min_height}"
        )
    return width, height


def _write_terminal_summary(
    task_id: str,
    task_dir: Path,
    planning: dict,
    mode: str,
    blocks: list[dict],
    total_cost_rmb: float,
    planned_count: int,
    assembled_url: str,
    *,
    schema_mode: str,
) -> tuple[str, int, int, int]:
    """Validate the assembled asset, then atomically publish its terminal marker."""
    width, height = _validate_assembled_png(task_dir / "assembled.png")
    planned, success, failed = _result_counts(blocks, planned_count)
    if failed:
        operations = CostJournal(task_dir).load()["operations"].values()
        # Only a paid result that may still be fetched needs the recovery flow: an
        # unknown request, or a generated picture that did not download. A screen
        # the provider plainly failed is simply missing; the customer gets the
        # finished pictures and can redo that one screen.
        paid_result_pending = (any(op.get("status") == "outcome_unknown" for op in operations)
                               or any(b.get("raw_url") and not b.get("success") for b in blocks))
        if paid_result_pending:
            _persist_recovery(task_dir, blocks, total_cost_rmb, planned, status="recovery_required",
                              error=f"尚未完成，已保存 {success}/{planned} 屏，请继续原方案。", schema_mode=schema_mode)
            raise PaidResultRecoveryRequired(f"尚未完成，已保存 {success}/{planned} 屏，请继续原方案。")
        import failure_journal
        failure_journal.record(None, where="refine:partial", code="screen_generation_failed",
                               message="; ".join(str(b.get("error") or "")[:200] for b in blocks if not b.get("success")),
                               task_id=task_id, context={"planned": planned, "success": success})
    terminal_status = "partial_success" if failed else "success"
    payload = {
        "schema_version": 2,
        "user_id": _task_identity(task_id)[0],
        "product": planning.get("product_meta", {}).get("name", ""),
        "mode": mode,
        "schema_mode": schema_mode,
        "terminal_status": terminal_status,
        "total_cost_rmb": float(total_cost_rmb or 0.0),
        "planned_count": planned,
        "success_count": success,
        "failed_count": failed,
        "raw_urls": [str(block.get("raw_url") or "") for block in blocks],
        "blocks": blocks,
        "assembled_url": assembled_url,
        "finished_with_missing_screens": bool(failed),
        "assembled_width": width,
        "assembled_height": height,
        "assembled_bytes": (task_dir / "assembled.png").stat().st_size,
        "completed_at": time.time(),
    }
    # _summary.json is the terminal marker and therefore must be written last.
    _atomic_write_json(task_dir / "_summary.json", payload)
    return terminal_status, planned, success, failed


def _record_worker_exception(
    task_id: str,
    task_dir: Path,
    exc: Exception,
    *,
    log_prefix: str,
) -> None:
    if isinstance(exc, GenerationStopped) or CostJournal(task_dir).stop_path.exists():
        return
    if isinstance(exc, PricingRequired):
        state = {"user_id": _task_identity(task_id)[0], "mode": _task_identity(task_id)[1],
                 "error": str(exc), "code": exc.code}
        if isinstance(exc, PreviousResultPending):
            state["previous_task_id"] = exc.source_id
        _atomic_write_json(task_dir / "_pricing_required.json", state)
        _set(task_id, status="pricing_required", progress_msg=str(exc), error=str(exc), code=exc.code)
        return
    tb = traceback.format_exc()
    outcome_unknown = bool(getattr(exc, "outcome_unknown", False))
    operations = {}
    try:
        operations = CostJournal(task_dir).load()["operations"]
        outcome_unknown = outcome_unknown or any(
            operation["status"] in {"submitting", "outcome_unknown"}
            for operation in operations.values()
        )
    except RuntimeError:
        outcome_unknown = True
    recovery = _read_json(task_dir / "_recovery.json")
    provider_evidence = bool(
        recovery
        and any(
            str(block.get("raw_url") or block.get("provider_task_id") or "")
            for block in (recovery.get("blocks", []) or [])
            if isinstance(block, dict)
        )
    )
    # A missing/empty checkpoint cannot turn a paid image receipt into a known
    # failure. This includes repeated recovery after the first attempt persisted
    # an empty unknown record; retain the original journal for investigation.
    if not provider_evidence and any(
        name.startswith("image:") and not operation.get("not_submitted")
        and operation["status"] in {"completed", "submitting", "outcome_unknown"}
        for name, operation in operations.items()
    ):
        outcome_unknown = True
    recoverable = bool(recovery and (provider_evidence or any(
        CostJournal.is_unsubmitted(op) for op in operations.values())))
    if outcome_unknown:
        terminal_status = "outcome_unknown"
        progress_msg = f"结果不明，已停止自动重提: {exc}"
    elif recoverable:
        terminal_status = "recovery_required"
        progress_msg = f"付费结果已保存，禁止重新生图，等待恢复: {exc}"
    else:
        terminal_status = "failed"
        progress_msg = f"失败: {exc}"
    error_code = str(getattr(exc, "code", ""))
    if error_code in {"AI_REFINE_API_BALANCE_INSUFFICIENT", "AI_REFINE_CREDIT_EXHAUSTED"}:
        # The supplier refused for balance: nothing was bought, say so plainly.
        progress_msg = str(exc)
    if recovery is not None:
        recovery.update(
            status=terminal_status,
            error=str(exc),
            code=error_code,
            updated_at=time.time(),
        )
        _atomic_write_json(task_dir / "_recovery.json", recovery)
        _set(
            task_id,
            blocks=recovery.get("blocks", []) or [],
            raw_urls=recovery.get("raw_urls", []) or [],
            cost_rmb=float(recovery.get("total_cost_rmb", 0.0) or 0.0),
            planned_count=int(recovery.get("planned_count", 0) or 0),
            success_count=int(recovery.get("success_count", 0) or 0),
            failed_count=int(recovery.get("failed_count", 0) or 0),
        )
    else:
        # Planner/schema failures precede the first image checkpoint. Persist
        # their known outcome too, so a restart cannot mistake the completed
        # planner receipt for an uncertain POST and block every new task.
        inputs = _read_json(task_dir / "_input.json") or {}
        _persist_recovery(task_dir, [], 0.0, 0, status=terminal_status,
                          error=str(exc), code=error_code,
                          schema_mode=str(inputs.get("schema_mode") or ""))
    print(f"[{log_prefix}] task {task_id} {terminal_status}:\n{tb}")
    _set(
        task_id,
        status=terminal_status,
        error=str(exc),
        code=error_code,
        error_trace=tb,
        progress_msg=progress_msg,
    )
    # The desktop turns this into a failure report; the page alone tells no one.
    import failure_journal
    failure_journal.record(exc, where=f"refine:{log_prefix}", code=error_code or type(exc).__name__,
                           task_id=task_id, context={"status": terminal_status,
                                                     "stage": str(getattr(exc, "stage", "") or "")[:60]})


def _run_assembler(task_dir: Path, blocks: list[dict],
                   product_meta: dict) -> str:
    """渲染 assembled.html + 截图 assembled.png. 返回 assembled_url.

    Why 独立 Flask app: 后台线程拿不到主 app 的 context, 且模板里
    有 url_for/csrf_token 等 Flask global, Jinja2 裸跑会 NameError.
    做法与 scripts/assemble_smoke_v2.py 一致 — 起一个只做渲染的最小 app.
    """
    from flask import Flask, render_template

    hero_url = blocks[0]["image_url"]
    fixed_images = [b["image_url"] for b in blocks[1:]]

    data = {
        "product_type": "设备类",
        "block_a": {
            "brand_text": "",
            "model_name": product_meta.get("name", ""),
            "category_line": product_meta.get("name", ""),
            "main_title": "",
            "cover_image": hero_url,
            "show_hero_params": False,
            "params": [],
        },
        "block_b2": {}, "block_b3": {}, "block_f": {}, "block_e": {},
        "fixed_selling_images": fixed_images,
        "effect_image": "",
        "export_mode": True,
        "hero_block_template": "blocks/block_a_hero_robot_cover.html",
        "spec_block_template": "blocks/block_e_glass_dimension.html",
    }

    render_app = Flask(
        __name__,
        template_folder=str(_RESOURCE_ROOT / "templates"),
        static_folder=str(_DATA_ROOT / "static"),
    )
    render_app.config["SECRET_KEY"] = "refine-v2-pipeline-stub"
    render_app.jinja_env.globals.setdefault("csrf_token", lambda: "stub-csrf")

    with render_app.app_context(), render_app.test_request_context():
        html = render_template("设备类/assembled.html", **data)
    # /static/... → file:///.../static/... (供 Playwright 离线加载)
    base_url = str(_DATA_ROOT).replace("\\", "/")
    html = html.replace('src="/static/', f'src="file:///{base_url}/static/')
    html = html.replace("src='/static/", f"src='file:///{base_url}/static/")

    out_html = task_dir / "assembled.html"
    out_html.write_text(html, encoding="utf-8")

    # Playwright 截图
    out_png = task_dir / "assembled.png"
    from playwright.sync_api import sync_playwright
    with sync_playwright() as pw:
        browser = launch_chromium(pw, args=[
            "--allow-file-access-from-files",
        ])
        ctx = browser.new_context(
            viewport={"width": 750, "height": 900},
            device_scale_factor=2,
        )
        page = ctx.new_page()
        page.goto(out_html.as_uri(), wait_until="networkidle", timeout=30000)
        page.wait_for_timeout(2000)
        page.screenshot(path=str(out_png), full_page=True)
        browser.close()

    # E: 资产完整性 guard — 截出纯白 PNG 的兜底检测
    _validate_assembled_png(out_png)

    return f"/static/ai_refine_v2/{task_dir.name}/assembled.png"


# ─────────────────────────────────────────────────────────────
# v2 Assembler (PRD §阶段二·任务 2.2 stub, PRD §阶段三正式实现 PIL 拼接)
# ─────────────────────────────────────────────────────────────
DISCLAIMER_TEXT = "产品效果仅供参考"


def _disclaimer_band(width: int):
    """Drawn by the program, never by the image model, so the wording is always exact."""
    from PIL import Image, ImageDraw
    from image_composer import _load_chinese_font
    height = max(72, round(width * 0.07))
    band = Image.new("RGB", (width, height), (244, 244, 246))
    draw = ImageDraw.Draw(band)
    draw.line([(0, 0), (width, 0)], fill=(222, 222, 226), width=max(1, round(width / 800)))
    try:
        draw.text((width / 2, height / 2), DISCLAIMER_TEXT, font=_load_chinese_font(max(18, round(width * 0.024))), fill=(120, 120, 128), anchor="mm")
    except Exception as exc:  # The images are already paid for; a font problem must not lose them.
        print(f"[ai_refine_v2] disclaimer text not drawn: {type(exc).__name__}", flush=True)
    return band


def _run_assembler_v2(task_dir: Path, blocks: list[dict]) -> str:
    """v2 临时 assembler: PIL 纵向拼接成功的 N 张图为 1 张长 PNG.

    跟 v1 _run_assembler 的区别:
      - 不起 Flask app, 不渲染 Jinja 模板, 不调 Playwright 截图
      - 纯 PIL 操作, 几百毫秒级 (vs v1 60-90s 启动 Chromium)
    4 刀 E (_validate_assembled_png) 同样守门, 太小 PNG 会 raise.

    PRD §阶段三正式实现完整 PIL 拼接 (含 1536 宽度校准 / 间隙 / 元数据 / etc).
    """
    from PIL import Image

    # The 1:1 e-commerce images are separate pictures, never part of the long detail image.
    blocks = [b for b in blocks if "_square_" not in str(b.get("block_id") or "")]
    if any(not b.get("success") for b in blocks):
        raise PaidResultRecoveryRequired("无可用 block 图或详情图尚未生成完整，已保存的图片保留，请继续原方案。")

    def _flatten_to_rgb(im: Image.Image) -> Image.Image:
        if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
            rgba = im.convert("RGBA")
            bg = Image.new("RGB", rgba.size, (255, 255, 255))
            bg.paste(rgba, mask=rgba.getchannel("A"))
            return bg
        return im.convert("RGB") if im.mode != "RGB" else im.copy()

    images = []
    for b in blocks:
        path = task_dir / b["file"]
        try:
            with Image.open(path) as opened:
                images.append(_flatten_to_rgb(opened))
        except Image.DecompressionBombError as exc:
            raise RuntimeError(f"v2 assembler: 图片分辨率过高，超出安全限制 ({b['file']})") from exc

    if not images:
        # 0 张能拼 → 直接 raise (反向 E 刀: 没图也算 fail)
        raise RuntimeError("v2 assembler: 无可用 block 图, 无法拼接")

    total_h = sum(im.height for im in images)
    max_w = max(im.width for im in images)

    band = _disclaimer_band(max_w)
    canvas = Image.new("RGB", (max_w, total_h + band.height), (255, 255, 255))
    y = 0
    for im in images:
        canvas.paste(im, (0, y))
        y += im.height
    canvas.paste(band, (0, y))

    out_png = task_dir / "assembled.png"
    canvas.save(out_png, "PNG")

    # E 刀: 资产完整性 guard, < 100KB 视作纯白 PNG fail (跟 v1 共用阈值)
    _validate_assembled_png(out_png)

    return f"/static/ai_refine_v2/{task_dir.name}/assembled.png"


# ─────────────────────────────────────────────────────────────
# 后台线程 worker
# ─────────────────────────────────────────────────────────────
def _worker(task_id: str, product_text: str, product_image_url: str,
            product_title: str, deepseek_key: str, gpt_image_key: str,
            mode: str = "v1", product_category: str | None = None,
            product_style: str | None = None):
    """Dispatcher: 按 mode 分发到 _worker_v1 / _worker_v2.

    mode='v1' (默认, 兼容直调 _worker 的 4 个老单测): plan + generate + Jinja+Playwright
    mode='v2' (PRD §阶段二·任务 2.2): plan_v2 + generate_v2 + PIL stub assembler

    product_category: PR A (2026-05-07) 透传给 _worker_v2 用于 post-planning reorder.
                      v1 路径不需要 (老单测向后兼容).
    """
    if mode == "v2":
        _worker_v2(task_id, product_text, product_image_url,
                   product_title, deepseek_key, gpt_image_key,
                   product_category=product_category, product_style=product_style)
        return
    if mode != "v1":
        _set(task_id, status="failed",
             error=f"无效 mode={mode!r}, 必须 'v1' 或 'v2'")
        return
    _worker_v1(task_id, product_text, product_image_url,
               product_title, deepseek_key, gpt_image_key)


def _task_image_profile(task_dir: Path) -> dict:
    return normalize_profile((_read_json(task_dir / "_input.json") or {}).get("image_profile"))


def _freeze_task_input(task_dir: Path, inputs: dict) -> dict:
    path = task_dir / "_input.json"
    previous = _read_json(path) or {}
    # A task with any prior persisted work predates the new default if no profile
    # was saved. Never upgrade its model simply because the application updated.
    existing = any((task_dir / name).exists() for name in ("_input.json", "_planning.json", "_costs.json"))
    selected = normalize_profile(previous.get("image_profile") if existing else DEFAULT_PROFILE)
    _atomic_write_json(path, {**previous, **inputs, "image_profile": selected})
    return selected


# Seconds to wait before each reference-upload retry; None ends the attempts.
_REFERENCE_UPLOAD_RETRY_WAITS = (3, 8, None)


def _preflight_before_paid_planner(task_dir: Path, product_image_url: str, image_key: str,
                                   *, saved_response, journal) -> None:
    """Exercise a new task's upload route before buying planning; never touch recovery."""
    inputs = _read_json(task_dir / "_input.json") or {}
    if (inputs.get("reference_preflight_required") is not True or not image_key
            or saved_response is not None or journal.load()["operations"]):
        return
    import ai_image_apimart
    from ai_refine_v2.refine_generator import _to_data_url
    from ai_refine_v2.pricing import _image_failure_diagnostic
    _set(task_dir.name, progress_msg="正在检查产品参考图上传通道...")
    try:
        reference = _to_data_url(product_image_url)
        if not reference.startswith("data:image/"):
            raise ai_image_apimart.APIMartNotSubmitted("预检需要已保存的原产品图")
        # A 71-hour cached URL cannot prove today's network; refresh only this image.
        # Uploading creates no billable task, so a dropped connection is retried
        # briefly before telling the customer the channel is down (2026-11-06:
        # one transient failure stopped an order before planning).
        for wait in _REFERENCE_UPLOAD_RETRY_WAITS:
            journal.require_active()
            try:
                ai_image_apimart.upload_data_url(reference, image_key, force_refresh=True)
                break
            except (
                ai_image_apimart.APIMartReferenceUploadTransportError,
                ai_image_apimart.APIMartNotSubmitted,
            ) as exc:
                is_transient = (
                    isinstance(exc, ai_image_apimart.APIMartReferenceUploadTransportError)
                    or getattr(exc, "http_status", None) in {429, 502, 503, 504}
                )
                if not is_transient or wait is None:
                    raise
                _set(task_dir.name, progress_msg="网络不稳，正在重试上传产品参考图...")
                time.sleep(wait)
        inputs.pop("reference_preflight_required", None)
        _atomic_write_json(task_dir / "_input.json", inputs)
    except GenerationStopped:
        raise
    except Exception as exc:
        message = "生图通道未连通，未购买策划。产品资料已保留，请恢复通道后再生成。"
        record = _persist_recovery(task_dir, [], 0.0, 0, status="failed", error=message)
        record["diagnostic"] = _image_failure_diagnostic(exc)
        _atomic_write_json(task_dir / "_recovery.json", record)
        failure = ai_image_apimart.APIMartNotSubmitted(message, stage="reference_upload")
        # The failure journal and capsule read .details; without it a customer
        # capsule (2026-11-04) said only "通道未连通" with no type or HTTP status.
        failure.details = dict(record["diagnostic"])
        raise failure from None


def _worker_v1(task_id: str, product_text: str, product_image_url: str,
               product_title: str, deepseek_key: str, gpt_image_key: str):
    """v1 路径 (一字不动的老逻辑, 60 单测保护)."""
    mode = _detect_mode(deepseek_key, gpt_image_key)
    _set(task_id, mode=mode, status="running_planner",
         progress_pct=5, progress_msg="准备输入...")

    task_dir = _OUTPUT_BASE / task_id
    task_dir.mkdir(parents=True, exist_ok=True)
    preflight_required = (
        not (task_dir / "_input.json").exists() and bool(deepseek_key and gpt_image_key)
    ) or (_read_json(task_dir / "_input.json") or {}).get("reference_preflight_required") is True

    try:
        # ── Stage 1: Planner ──
        image_profile = _freeze_task_input(task_dir, {
            "product_text": product_text, "product_title": product_title,
            "product_image_url": product_image_url, "schema_mode": "v1",
            "user_id": _task_identity(task_id)[0],
            **({"reference_preflight_required": True} if preflight_required else {}),
        })
        existing_planning = _read_json(task_dir / "_planning.json")
        from ai_refine_v2.pricing import read_quote
        journal = CostJournal(task_dir)
        journal.require_active()
        saved_response = journal.saved_planner_response()
        if existing_planning:
            planning = existing_planning
        elif deepseek_key or saved_response is not None:
            _set(task_id, progress_msg="AI 分析产品文案...", progress_pct=10)
            from ai_refine_v2 import refine_planner
            quote = read_quote(image_profile=image_profile) if saved_response is None else None
            _preflight_before_paid_planner(task_dir, product_image_url, gpt_image_key,
                                          saved_response=saved_response, journal=journal)
            # plan() 签名不含 product_name_hint (它从 product_text 自己抽 name).
            # 若用户另外在表单填了"产品标题",按下面 _load_mock_planning 的同款模式
            # 后置覆盖 product_meta.name,让 UI 显示用户写的标题,不动 planner 内部逻辑.
            planning = refine_planner.plan(
                product_text=product_text,
                product_image_url=product_image_url,
                api_key=deepseek_key or "saved-response-local-replay",
                max_retries=0,
                http_fn=lambda body, key: saved_response if saved_response is not None else journal.planner_call(quote, body, key),
            )
            if product_title:
                planning.setdefault("product_meta", {})["name"] = product_title
        else:
            _set(task_id, progress_msg="[mock] 加载预置 planning", progress_pct=10)
            planning = _load_mock_planning(product_text, product_title)
            time.sleep(0.5)

        # A cached plan's paid receipt, not today's credentials, identifies its source.
        mode = _detect_mode(deepseek_key, gpt_image_key, planner_is_real=(
            journal.load()["operations"].get("planner", {}).get("status") == "completed"
            if existing_planning else bool(deepseek_key or saved_response is not None)
        ))
        _set(task_id, mode=mode, planning=planning, progress_pct=20, progress_msg="planning 已生成")
        _atomic_write_json(task_dir / "_planning.json", planning)
        (task_dir / "_pricing_required.json").unlink(missing_ok=True)
        journal.require_active()

        # ── Stage 2: Generator ──
        _set(task_id, status="running_generator", progress_pct=25,
             progress_msg="开始生成 6 张 AI 精修图...")

        if gpt_image_key:
            def prog(pct, msg):
                _set(task_id, progress_pct=pct, progress_msg=msg)
            blocks, cost = _run_real_generator(
                planning, product_image_url, gpt_image_key, task_dir, prog
            )
        else:
            _set(task_id, progress_msg="[mock] 使用 4/23 demo 占位图", progress_pct=70)
            blocks = _copy_mock_images(task_dir)
            cost = 0.0
            time.sleep(1.0)

        planned_count = (
            len((planning.get("planning") or {}).get("block_order") or [])
            or len(blocks)
        )
        planned_count, success_count, failed_count = _result_counts(
            blocks, planned_count,
        )
        # D: 抽一份原始 APIMart URL 存到 TaskState — 代理炸了还能从这救图.
        raw_urls = [b.get("raw_url", "") for b in blocks]
        _set(task_id, blocks=blocks, cost_rmb=cost, raw_urls=raw_urls,
             planned_count=planned_count, success_count=success_count,
             failed_count=failed_count,
             progress_pct=80,
             progress_msg=f"已就绪 {success_count}/{planned_count} 张, 开始拼装长图...")

        # ── Stage 3: Assembler ──
        _set(task_id, status="running_assembler", progress_pct=85,
             progress_msg="Playwright 截图中...")
        assembled_url = _run_assembler(task_dir, blocks,
                                        planning.get("product_meta", {}))
        terminal_status, planned_count, success_count, failed_count = (
            _write_terminal_summary(
                task_id,
                task_dir,
                planning,
                mode,
                blocks,
                cost,
                planned_count,
                assembled_url,
                schema_mode="v1",
            )
        )

        _set(
            task_id,
            status=terminal_status,
            progress_pct=100,
            progress_msg=(
                "完成"
                if terminal_status == "success"
                else f"部分完成 {success_count}/{planned_count}"
            ),
            assembled_url=assembled_url,
            planned_count=planned_count,
            success_count=success_count,
            failed_count=failed_count,
        )

    except Exception as e:
        _record_worker_exception(
            task_id,
            task_dir,
            e,
            log_prefix="pipeline",
        )


def _previous_planner(task_dir):
    for source in _stopped_sources(task_dir, same_draft=True):
        prior = CostJournal(source)
        plan = _read_json(source / "_planning.json")
        if plan or prior.load()["operations"].get("planner"):
            policy = _read_json(source / "_quality_policy.json")
            if policy:
                _atomic_write_json(task_dir / "_quality_policy.json", policy)
            return plan, prior
    return None, None


def _worker_v2(task_id: str, product_text: str, product_image_url: str,
               product_title: str, deepseek_key: str, gpt_image_key: str,
               product_category: str | None = None, product_style: str | None = None):
    """v2 路径: plan_v2 + generate_v2 + PIL stub assembler.

    跟 _worker_v1 镜像结构, 调 v2 函数. 4 刀 guard 复用:
      A 绕代理 / B 失败 raise / D raw_url   → _run_real_generator_v2 内部
      E assembled.png 太小 raise            → _run_assembler_v2 内部

    Args:
        product_category: PR A (2026-05-07): 4 大品类之一 (设备类/耗材类/配件类/工具类),
                          用于 post-planning reorder (耗材/配件类 lifestyle_demo 提到 idx=2).
                          None=向后兼容老调用, 不重排.
    """
    actual_mode = _detect_mode(deepseek_key, gpt_image_key)
    _set(task_id, mode=actual_mode, status="running_planner",
         progress_pct=5, progress_msg="准备输入...")

    task_dir = _OUTPUT_BASE / task_id
    task_dir.mkdir(parents=True, exist_ok=True)
    preflight_required = (
        not (task_dir / "_input.json").exists() and bool(deepseek_key and gpt_image_key)
    ) or (_read_json(task_dir / "_input.json") or {}).get("reference_preflight_required") is True

    try:
        # ── Stage 1: Planner (plan_v2) ──
        image_profile = _freeze_task_input(task_dir, {
            "product_text": product_text, "product_title": product_title,
            "product_image_url": product_image_url,
            "product_category": product_category,
            "schema_mode": "v2",
            "user_id": _task_identity(task_id)[0],
            **({"reference_preflight_required": True} if preflight_required else {}),
            **({"product_style": product_style} if product_style else {}),
        })
        existing_planning = _read_json(task_dir / "_planning.json")
        from ai_refine_v2.pricing import read_quote
        journal = CostJournal(task_dir)
        journal.require_active()
        prior = None
        if not existing_planning:
            existing_planning, prior = _previous_planner(task_dir)
        saved_response = journal.saved_planner_response()
        if prior and not existing_planning and saved_response is None:
            saved_response = prior.saved_planner_response()
            entry = prior.load()["operations"].get("planner", {})
            if saved_response is None and not prior.is_unsubmitted(entry):
                raise PreviousResultPending("原策划结果待核对，未重新提交。", prior.path.parent)
        if existing_planning:
            planning = existing_planning
        elif deepseek_key or saved_response is not None:
            _set(task_id, progress_msg="AI 分析产品文案...", progress_pct=10)
            from ai_refine_v2 import refine_planner
            quote = read_quote(image_profile=image_profile) if saved_response is None else None
            _preflight_before_paid_planner(task_dir, product_image_url, gpt_image_key,
                                          saved_response=saved_response, journal=journal)
            # Persist before the paid request, so recovery cannot treat a new
            # rejected reply as a pre-policy historical plan.
            if saved_response is None and not journal.load()["operations"]:
                _atomic_write_json(task_dir / "_quality_policy.json", {"version": 16})
            policy_version = (_read_json(task_dir / "_quality_policy.json") or {}).get("version")
            def semantic_http(body, key):
                if journal.saved_planner_response("semantic_review") is not None:
                    return journal.planner_call(None, body, key, operation="semantic_review")
                # A second stop may leave the review in a newer task than the draft.
                for source in _stopped_sources(task_dir, same_draft=True):
                    previous = CostJournal(source)
                    review = previous.load()["operations"].get("semantic_review")
                    if review and not previous.is_unsubmitted(review):
                        if previous.saved_planner_response("semantic_review") is None:
                            raise PreviousResultPending("原文案审核结果待核对，未重新提交。", source)
                        return previous.planner_call(None, body, key, operation="semantic_review")
                if not deepseek_key:
                    raise PricingRequired("语义评审尚未提交，需要恢复有效的策划服务凭据；原回执已保留。")
                return journal.planner_call(
                    quote or read_quote(image_profile=image_profile), body, deepseek_key,
                    operation="semantic_review")
            planning = refine_planner.plan_v2(
                product_text=product_text,
                product_image_url=product_image_url,
                product_title=product_title,
                api_key=deepseek_key or "saved-response-local-replay",
                max_retries=0,
                http_fn=lambda body, key: saved_response if saved_response is not None else journal.planner_call(quote, body, key),
                require_visual_strategy=saved_response is None,
                product_category=product_category,
                enforce_quality=(task_dir / "_quality_policy.json").is_file(),
                require_demand_analysis=policy_version in (2, 3, 4, 5, 6, 7, 8, 9),
                require_strategy=policy_version in (3, 4, 5, 6, 7, 8, 9),
                require_semantic_review=policy_version in (4, 5, 6, 7, 8, 9),
                require_semantic_final_set=policy_version in (5, 6, 7, 8, 9),
                require_demand_first=policy_version in (6, 7, 8, 9),
                require_buyer_copy=policy_version in (7, 8, 9),
                require_grounded_copy=policy_version in (8, 9),
                require_customer_work=policy_version == 9,
                require_visual_merchandising=policy_version == 10,
                require_buyer_value=policy_version in (11, 12, 13, 14, 15, 16),
                require_copy_edit=policy_version == 13,
                require_automatic_visual=policy_version in (14, 15, 16),
                allow_visual_advisories=policy_version in (15, 16),
                repair_unsupported_captions=policy_version == 16,
                require_buyer_outline=policy_version == 12,
                semantic_http_fn=semantic_http if policy_version in (4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16) else None,
            )
        else:
            _set(task_id, progress_msg="[v2 mock] 加载预置 planning_v2", progress_pct=10)
            planning = _load_mock_planning_v2(product_text, product_title)
            time.sleep(0.5)

        # PR A (2026-05-07): 耗材类/配件类 lifestyle_demo 强制提到 idx=2
        from ai_refine_v2 import refine_planner
        if planning.get("planning_version") != refine_planner.PLANNING_VERSION:
            planning = refine_planner._reorder_lifestyle_to_second(planning, product_category)
        # PR B (2026-05-07): 耗材类/配件类 + DeepSeek 输出 materials 时注入 material_origin 屏
            planning = refine_planner._inject_material_origin(planning, product_category)

        if not existing_planning:
            # Frozen with the task, so recovery and single-screen redo keep the style that was drawn.
            from ai_refine_v2.style_presets import apply as apply_style
            planning = apply_style(planning, (_read_json(task_dir / "_input.json") or {}).get("product_style"))

        actual_mode = _detect_mode(deepseek_key, gpt_image_key, planner_is_real=(
            (prior or journal).load()["operations"].get("planner", {}).get("status") == "completed"
            if existing_planning else bool(deepseek_key or saved_response is not None)
        ))
        _set(task_id, mode=actual_mode, planning=planning, progress_pct=20,
            progress_msg="客户买点已精选，分图方案已生成")
        _atomic_write_json(task_dir / "_planning.json", planning)
        (task_dir / "_pricing_required.json").unlink(missing_ok=True)

        journal.require_active()
        # ── Stage 2: Generator (generate_v2) ──
        n_screens = len(planning.get("screens") or [])
        if not 1 <= n_screens <= refine_planner._MAX_PLANNED_IMAGES_V2:
            raise ValueError("生图前张数检查失败：详情图最多15张，另加最多3张1:1电商图")
        _set(task_id, status="running_generator", progress_pct=25,
             progress_msg=f"开始生成 {n_screens} 张 v2 AI 精修图...")

        if gpt_image_key:
            def prog(pct, msg):
                _set(task_id, progress_pct=pct, progress_msg=msg)
            blocks, cost = _run_real_generator_v2(
                planning, product_image_url, gpt_image_key, task_dir, prog,
            )
        else:
            _set(task_id, progress_msg="[v2 mock] 复用 4/23 demo 占位图", progress_pct=70)
            blocks = _copy_mock_images_v2(task_dir, n=n_screens or 6)
            cost = 0.0
            time.sleep(1.0)

        planned_count, success_count, failed_count = _result_counts(
            blocks, n_screens or len(blocks),
        )
        # D 刀: raw_url 存 TaskState (v1/v2 共用机制)
        raw_urls = [b.get("raw_url", "") for b in blocks]
        _set(task_id, blocks=blocks, cost_rmb=cost, raw_urls=raw_urls,
             planned_count=planned_count, success_count=success_count,
             failed_count=failed_count,
             progress_pct=80,
             progress_msg=f"已就绪 {success_count}/{planned_count} 张, 开始 PIL 拼接...")

        # ── Stage 3: Assembler (PIL stub, PRD §阶段三正式) ──
        journal.require_active()
        _set(task_id, status="running_assembler", progress_pct=85,
             progress_msg="PIL 拼接长图中...")
        assembled_url = _run_assembler_v2(task_dir, blocks)
        terminal_status, planned_count, success_count, failed_count = (
            _write_terminal_summary(
                task_id,
                task_dir,
                planning,
                actual_mode,
                blocks,
                cost,
                planned_count,
                assembled_url,
                schema_mode="v2",
            )
        )

        _set(
            task_id,
            status=terminal_status,
            progress_pct=100,
            progress_msg=(
                "完成"
                if terminal_status == "success"
                else f"部分完成 {success_count}/{planned_count}"
            ),
            assembled_url=assembled_url,
            planned_count=planned_count,
            success_count=success_count,
            failed_count=failed_count,
        )

    except Exception as e:
        _record_worker_exception(
            task_id,
            task_dir,
            e,
            log_prefix="pipeline_v2",
        )
        if gpt_image_key and not CostJournal(task_dir).stop_path.exists() and _only_slow_screens_unknown(task_dir, e):
            _continue_after_slow_screens(task_id, task_dir, gpt_image_key)


def _only_slow_screens_unknown(task_dir: Path, exc: Exception) -> bool:
    """True when every uncertain image was submitted and only polled past the limit."""
    if not getattr(exc, "slow_submitted_task", False):
        return False
    try:
        operations = CostJournal(task_dir).load()["operations"]
    except Exception:
        return False
    unknown = [op for name, op in operations.items() if name.startswith("image:") and op.get("status") in {"outcome_unknown", "submitting"}]
    return bool(unknown) and all(op.get("slow_poll") and op.get("provider_task_id") for op in unknown)


def _continue_after_slow_screens(task_id: str, task_dir: Path, gpt_image_key: str) -> None:
    """The run ended because a submitted image was still generating (2026-11-17: APIMart took up
    to 13.5 minutes per image for hours). Go on by itself, as the customer's 恢复 would: download
    the finished screens, poll the slow ones again (same task ids, nothing bought twice), generate
    the screens a slow first screen held back, and assemble the page."""
    with _TASKS_LOCK:
        if task_id in _RECOVERY_TASK_IDS:
            return
        _RECOVERY_TASK_IDS.add(task_id)
    try:
        _set(task_id, status="running_recovery", error="",
             progress_msg="生图服务较忙，有图片还在生成，正在继续等待；不会重复扣费")
        with _keep_alive(task_id):
            _recover_task(task_id, gpt_image_key, continue_missing=True)
    except Exception as exc:
        _record_worker_exception(task_id, task_dir, exc, log_prefix="pipeline_slow_continue")
    finally:
        with _TASKS_LOCK:
            _RECOVERY_TASK_IDS.discard(task_id)


def _valid_local_image(path: Path) -> bool:
    if not path.is_file() or path.stat().st_size < 1024:
        return False
    try:
        from PIL import Image

        with Image.open(path) as image:
            image.verify()
        with Image.open(path) as image:
            image.load()
        return True
    except Exception:
        return False


def _merge_reroll_blocks(task_dir: Path, generated: list[dict]) -> list[dict]:
    """A redo has its own provider receipt; copy unchanged local assets only."""
    reroll = _read_json(task_dir / "_reroll.json")
    if not reroll or len(generated) != 1:
        return generated
    blocks = reroll["base_blocks"]
    replacement = {**generated[0]}
    replacement["is_hero"] = reroll["block_index"] == 0
    blocks[reroll["block_index"]] = replacement
    return blocks


def _reroll_worker(task_id: str, planning: dict, image_path: str, block_index: int, key: str) -> None:
    task_dir = _OUTPUT_BASE / task_id
    try:
        _set(task_id, mode="real", status="running_generator", planning=planning, reroll_index=block_index,
             progress_msg=f"只重做第 {block_index + 1} 张，其余图片沿用", progress_pct=20)
        selected = {**planning, "screens": [planning["screens"][block_index]], "screen_count": 1}
        blocks, cost = _run_real_generator_v2(
            selected, image_path, key, task_dir,
            lambda pct, msg: _set(task_id, progress_pct=pct, progress_msg=msg),
        )
        blocks = _merge_reroll_blocks(task_dir, blocks)
        CostJournal(task_dir).require_active()
        _persist_recovery(task_dir, blocks, cost, len(blocks), status="ready_for_assembly", schema_mode="v2")
        _set(task_id, status="running_assembler", progress_pct=90)
        assembled = _run_assembler_v2(task_dir, blocks)
        status, planned, success, failed = _write_terminal_summary(
            task_id, task_dir, planning, "real", blocks, cost, len(blocks), assembled, schema_mode="v2",
        )
        _set(task_id, status=status, blocks=blocks, assembled_url=assembled,
             cost_rmb=cost, planned_count=planned, success_count=success,
             failed_count=failed, progress_pct=100, progress_msg="指定图片已重做，原版本仍保留")
    except Exception as exc:
        _record_worker_exception(task_id, task_dir, exc, log_prefix="pipeline_reroll")


def start_screen_reroll(source_task_id: str, block_index: int, user_id: int, gpt_image_key: str,
                        reference_path: str = "") -> str:
    """Use stored prompts in a separate task, without replanning or overwriting."""
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", source_task_id):
        raise ValueError("原任务编号无效")
    source = get_task_status(source_task_id)
    if not source or source.get("status") not in {"success", "partial_success"}:
        raise ValueError("原任务尚未完成或结果不明，不能重做；请先核对原任务")
    source_dir = _OUTPUT_BASE / source_task_id
    planning = _read_json(source_dir / "_planning.json") or {}
    screens = planning.get("screens") or []
    if type(block_index) is not int or not 0 <= block_index < len(screens):
        raise ValueError("指定图片不在原方案中")
    original_input = _read_json(source_dir / "_input.json") or {}
    image_path = str(original_input.get("product_image_url") or "")
    if not image_path or not Path(image_path).is_file():
        # The endpoint has already checked the fallback upload's owner and
        # path boundary. An obsolete stored path must not prevent recovery.
        image_path = reference_path
    if not image_path or not Path(image_path).is_file():
        raise ValueError("历史任务的原产品图不可用，请先上传同一产品原图再重做")
    if not _apply_safety_valve("", gpt_image_key)[1]:
        raise ValueError("真实生图未启用，未创建重做任务")
    original_blocks = source.get("blocks") or []
    if len(original_blocks) != len(screens):
        raise ValueError("历史任务图片与方案不一致，不能自动重做")
    task_id = f"v2_{int(time.time() * 1000)}_{uuid.uuid4().hex[:6]}"
    task_dir = _OUTPUT_BASE / task_id
    task_dir.mkdir(parents=True, exist_ok=False)
    base_blocks = []
    for i, block in enumerate(original_blocks):
        clone = {**block}
        if i != block_index and block.get("success"):
            filename = Path(str(block.get("file") or "")).name
            src = source_dir / filename
            if not filename or not _valid_local_image(src):
                raise ValueError(f"第 {i + 1} 张原图不可用，请先恢复原任务")
            # Prefix prevents collision with the regenerated block's filename.
            clone["file"] = f"retained_{i + 1:02d}.jpg"
            shutil.copyfile(src, task_dir / clone["file"])
            clone["image_url"] = f"/static/ai_refine_v2/{task_id}/{clone['file']}"
        base_blocks.append(clone)
    _atomic_write_json(task_dir / "_planning.json", planning)
    _atomic_write_json(task_dir / "_input.json", {
        **original_input, "product_image_url": image_path,
        "image_profile": normalize_profile(original_input.get("image_profile")),
    })
    _atomic_write_json(task_dir / "_reroll.json", {
        "source_task_id": source_task_id, "block_index": block_index, "base_blocks": base_blocks,
    })
    with _TASKS_LOCK:
        _TASKS[task_id] = TaskState(task_id=task_id, user_id=user_id)
    threading.Thread(target=_run_generation(_reroll_worker), args=(task_id, planning, image_path, block_index, gpt_image_key), daemon=True).start()
    return task_id


def _recover_task(task_id: str, gpt_image_key: str, *, continue_missing: bool = False) -> dict:
    """Query old receipts first; explicit continuation may buy unsubmitted screens."""
    import ai_image_apimart

    current = get_task_status(task_id)
    current_status = str((current or {}).get("status") or "")
    if not (current_status == "stopped" and not continue_missing) and current_status not in {
        "outcome_unknown", "recovery_required", "running_recovery", "pricing_required",
    }:
        raise ValueError(f"任务 {task_id} 当前状态不可恢复: {current_status or 'missing'}")
    task_dir = _OUTPUT_BASE / task_id
    record = _read_json(task_dir / "_recovery.json") or _read_json(task_dir / "_summary.json")
    if record is None:
        state = get_task_status(task_id)
        if state and state.get("status") in {"success", "partial_success"}:
            return state
        from ai_refine_v2.pricing import RequestOutcomeUnknown
        if CostJournal(task_dir).load()["operations"]:
            raise RequestOutcomeUnknown("原付费请求尚无可用断点，已保留回执，禁止重新提交。")
        raise ValueError(f"任务 {task_id} 没有可恢复断点")
    blocks = record.get("blocks", []) or []
    if not isinstance(blocks, list) or not blocks:
        raise ValueError(f"任务 {task_id} 的恢复断点无效")
    unknown_errors = CostJournal(task_dir).restore_receipts(blocks, gpt_image_key)
    planning = _read_json(task_dir / "_planning.json") or {}
    planned_count = int(record.get("planned_count", 0) or len(blocks))
    schema_mode = str(record.get("schema_mode") or "v2")

    with _TASKS_LOCK:
        state = _TASKS.get(task_id)
        if state is None:
            state = TaskState(
                task_id=task_id,
                user_id=record.get("user_id"),
                mode=str(record.get("mode") or "real"),
            )
            _TASKS[task_id] = state
        state.status = "running_recovery"
        state.progress_pct = 90
        state.progress_msg = "正在继续检查原付费任务..."
        state.planning = planning

    def persist(status: str, error: str = "") -> dict:
        CostJournal(task_dir).reconcile(blocks)
        snapshot = _persist_recovery(
            task_dir,
            blocks,
            float(record.get("total_cost_rmb", 0.0) or 0.0),
            planned_count,
            status=status,
            error=error,
            schema_mode=schema_mode,
        )
        planned, success, failed = _result_counts(blocks, planned_count)
        _set(
            task_id,
            status=status,
            progress_pct=100 if status == "failed" else 90,
            progress_msg=(
                "原任务仍无法确认，未自动重提"
                if status == "outcome_unknown"
                else (
                    "原任务已明确失败，未自动重提"
                    if status == "failed"
                    else "已保留原任务结果，等待继续恢复"
                )
            ),
            blocks=blocks,
            raw_urls=snapshot["raw_urls"],
            cost_rmb=float(snapshot["total_cost_rmb"]),
            planned_count=planned,
            success_count=success,
            failed_count=failed,
            error=error,
        )
        return get_task_status(task_id) or {}

    persist("running_recovery")
    poll_candidates: list[dict] = []
    for block in blocks:
        if str(block.get("raw_url") or "").strip():
            continue
        provider_task_id = str(block.get("provider_task_id") or "").strip()
        provider_status = str(block.get("provider_status") or "").strip()
        if provider_status in {"cancelled", "failed"}:
            block["placeholder"] = True
            block["error"] = ("结果不明后已在提交前取消，未创建该屏任务"
                              if provider_status == "cancelled" else "原任务已明确失败，未自动重提")
            persist("running_recovery")
            continue
        if not provider_task_id:
            if provider_status == "outcome_unknown":
                unknown_errors.append(
                    f"{block.get('block_id')}: 提交响应不明且没有 provider_task_id"
                )
            else:
                block["placeholder"] = True
                block["error"] = "该屏没有 provider 任务断点，按未提交处理"
            persist("running_recovery")
            continue
        poll_candidates.append(block)

    def poll(block: dict):
        provider_task_id = str(block.get("provider_task_id") or "")
        try:
            raw_url = ai_image_apimart.poll_image_task(
                provider_task_id,
                gpt_image_key,
                direct=str(block.get("download_route") or "") == "direct",
                receipt_callback=lambda receipt: CostJournal(task_dir).record_provider_receipt(provider_task_id, receipt),
            )
            return block, raw_url, None
        except Exception as exc:
            return block, "", exc

    with concurrent.futures.ThreadPoolExecutor(max_workers=IMAGE_CONCURRENCY) as pool:
        futures = [pool.submit(poll, block) for block in poll_candidates]
        for future in concurrent.futures.as_completed(futures):
            block, raw_url, error = future.result()
            if error is None:
                block["raw_url"] = raw_url
                block["provider_status"] = "completed"
                block["error"] = ""
            else:
                block["error"] = str(error)
                if getattr(error, "outcome_unknown", False):
                    block["provider_status"] = "outcome_unknown"
                    unknown_errors.append(f"{block.get('block_id')}: {error}")
                else:
                    block["provider_status"] = "failed"
                    block["placeholder"] = True
            persist("running_recovery")

    def download(block: dict):
        destination = task_dir / str(block.get("file") or "")
        if _valid_local_image(destination):
            return block, str(block.get("download_route") or "unknown"), None
        try:
            route = _download_image(
                str(block.get("raw_url") or ""),
                destination,
                preferred_route=str(block.get("download_route") or "unknown"),
            )
            if not _valid_local_image(destination):
                raise PaidResultRecoveryRequired(
                    f"恢复下载后的图片无法解码: {block.get('block_id')}"
                )
            return block, route, None
        except Exception as exc:
            return block, "", exc

    candidates = [block for block in blocks if str(block.get("raw_url") or "").strip()]
    download_errors: list[str] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=IMAGE_CONCURRENCY) as pool:
        futures = [pool.submit(download, block) for block in candidates]
        for future in concurrent.futures.as_completed(futures):
            block, route, error = future.result()
            if error is None:
                block["download_route"] = route or block.get("download_route") or "unknown"
                block["success"] = True
                block["placeholder"] = False
                block["error"] = ""
            else:
                block["success"] = False
                block["error"] = str(error)
                download_errors.append(f"{block.get('block_id')}: {error}")
            persist("running_recovery")

    if unknown_errors:
        return persist("outcome_unknown", "; ".join(unknown_errors))
    if download_errors:
        return persist("recovery_required", "; ".join(download_errors))

    if CostJournal(task_dir).stop_path.exists():
        return persist("stopped")

    # A 1:1 e-commerce image the provider plainly failed is just missing, as in the normal
    # generation path: it never holds back the detail screens or the long image.
    def settled_square_failure(block):
        return ("_square_" in str(block.get("block_id") or "") and not block.get("success")
                and not block.get("raw_url") and block.get("provider_status") in {"failed", "cancelled", "canceled"})

    if any(not b.get("success") and not settled_square_failure(b) for b in blocks) or len(blocks) < planned_count:
        if not continue_missing:
            return persist("recovery_required", f"尚未完成，已保存 {sum(bool(b.get('success')) for b in blocks)}/{planned_count} 屏。继续原方案只生成未提交的屏，新增屏按报价计费。")
        from ai_refine_v2 import refine_generator
        if not _is_real_api_allowed() or not gpt_image_key:
            raise PricingRequired("当前环境未启用付费生成，原方案和图片已保留。")
        if schema_mode != "v2":
            return persist("recovery_required", "旧版方案需核对缺失屏，已生成图片保留，未重新购买。")
        expected = [b["block_id"] for b in refine_generator._build_blocks_v2(planning)]
        if expected != [b.get("block_id") for b in blocks] or len(expected) != planned_count:
            return persist("recovery_required", "原方案与图片断点不一致，未提交新请求。")
        if any(not b.get("success") and not settled_square_failure(b) and (b.get("provider_task_id") or b.get("raw_url")
                                         or b.get("provider_status") in {"failed", "outcome_unknown"}) for b in blocks):
            return persist("recovery_required", "缺失屏已有付费或失败记录，需核对原结果；未重复购买。")
        inputs = _read_json(task_dir / "_input.json") or {}
        blocks, _ = _run_real_generator_v2(
            planning, inputs.get("product_image_url", ""), gpt_image_key, task_dir,
            lambda pct, msg: _set(task_id, progress_pct=pct, progress_msg=msg), resume_blocks=blocks,
        )
        persist("running_recovery")
        if any(not b.get("success") and not settled_square_failure(b) for b in blocks):
            return persist("recovery_required", "仍有图片未完成，已生成图片保留，未重复购买。")

    successful = [block for block in blocks if block.get("success")]
    if not successful or not blocks[0].get("success"):
        return persist("failed", "原任务没有可拼装的 Hero 结果")
    try:
        blocks = _merge_reroll_blocks(task_dir, blocks)
        planned_count = max(planned_count, len(blocks))
        persist("running_recovery")
        if schema_mode == "v2":
            assembled_url = _run_assembler_v2(task_dir, blocks)
        else:
            assembled_url = _run_assembler(
                task_dir, successful, planning.get("product_meta", {}),
            )
        terminal_status, planned, success, failed = _write_terminal_summary(
            task_id,
            task_dir,
            planning,
            str(record.get("mode") or "real"),
            blocks,
            float(record.get("total_cost_rmb", 0.0) or 0.0),
            planned_count,
            assembled_url,
            schema_mode=schema_mode,
        )
    except Exception as exc:
        return persist("recovery_required", f"恢复拼装失败: {exc}")

    _set(
        task_id,
        status=terminal_status,
        progress_pct=100,
        progress_msg=(
            "完成" if terminal_status == "success" else f"部分完成 {success}/{planned}"
        ),
        assembled_url=assembled_url,
        blocks=blocks,
        raw_urls=[str(block.get("raw_url") or "") for block in blocks],
        planned_count=planned,
        success_count=success,
        failed_count=failed,
        error="",
    )
    return get_task_status(task_id) or {}


def _recovery_worker(task_id: str, gpt_image_key: str, continue_missing: bool = False) -> None:
    try:
        with _keep_alive(task_id):
            _recover_task(task_id, gpt_image_key, continue_missing=continue_missing)
    except Exception as exc:
        _record_worker_exception(
            task_id,
            _OUTPUT_BASE / task_id,
            exc,
            log_prefix="pipeline_recovery",
        )
    finally:
        with _TASKS_LOCK:
            _RECOVERY_TASK_IDS.discard(task_id)


class RecoveryConfirmationRequired(ValueError):
    """Continuing a saved plan may purchase images; a query cannot authorize it."""


def _planner_receipt_worker(task_id, deepseek_key):
    directory = _OUTPUT_BASE / task_id
    try:
        journal = CostJournal(directory)
        results = {name: journal.query_planner_response(deepseek_key, name)
                   for name in ("planner", "semantic_review")
                   if name in journal.load()["operations"]}
        recovered = bool(results) and all(value == "recovered" for value in results.values())
        status = "recovery_required" if recovered else "outcome_unknown"
        message = ("已找回原文字回执；继续复核或生图前需确认。"
                   if recovered else "原文字结果仍待核实；未重新提交。")
        _atomic_write_json(directory / "_planner_receipt_query.json",
                           {"results": results, "checked_at": time.time()})
        _persist_recovery(directory, [], 0, 0, status=status, error=message)
        # Keep terminal disk status consistent with in-memory polling.
        summary = _read_json(directory / "_summary.json")
        if summary:
            summary.update(status=status, error=message, progress_msg=message)
            _atomic_write_json(directory / "_summary.json", summary)
        with _TASKS_LOCK:
            _TASKS[task_id].status = status
            _TASKS[task_id].error = message
            _TASKS[task_id].progress_msg = message
    except Exception as exc:
        _record_worker_exception(task_id, directory, exc, log_prefix="planner_receipt")
    finally:
        with _TASKS_LOCK:
            _RECOVERY_TASK_IDS.discard(task_id)


def needs_planner_receipt_query(task_id):
    directory = _OUTPUT_BASE / task_id
    operations = CostJournal(directory).load()["operations"]
    if _read_json(directory / "_planning.json") or any(name.startswith("image:") for name in operations):
        return False
    return any(operations.get(name, {}).get("status") in {"submitting", "outcome_unknown"}
               and not (directory / f"_{name}_response.json").exists()
               for name in ("planner", "semantic_review"))


def start_task_recovery(task_id: str, gpt_image_key: str, deepseek_key: str = "", *, query_only: bool = False) -> dict:
    """Recover receipts, or reprice and continue work that was never submitted."""
    state = get_task_status(task_id)
    if state is None:
        raise ValueError(f"任务不存在或已过期: {task_id}")
    status = str(state.get("status") or "")
    if status == "stopped":
        if not query_only:
            raise RecoveryConfirmationRequired("已停止生成。请确认文案后再生成。")
        # A stopped order can only collect existing receipts, including after restart.
        if state.get("collecting") or not (state.get("pending_count") or state.get("uncertain_count") or state.get("planning_pending")):
            return state
    replay_failed = status == "failed" and _can_replay_failed_planner(_OUTPUT_BASE / task_id, state)
    if not replay_failed and status not in {"stopped", "outcome_unknown", "recovery_required", "running_recovery", "pricing_required"}:
        raise ValueError(f"任务 {task_id} 当前状态不可恢复: {status}")
    directory = _OUTPUT_BASE / task_id
    operations = CostJournal(directory).load()["operations"]
    image_checkpoint = _read_json(directory / "_recovery.json") or _read_json(directory / "_summary.json") or {}
    text_only = (not any(name.startswith("image:") for name in operations)
                 and not image_checkpoint.get("blocks"))
    query_planning = text_only and (needs_planner_receipt_query(task_id) or (
        query_only and not _read_json(directory / "_planning.json")
        and any(name in operations for name in ("planner", "semantic_review"))))
    resume_planning = replay_failed or (
        not any(name.startswith("image:") for name in operations)
        and not image_checkpoint.get("blocks")
        and (status == "pricing_required" or bool(_read_json(directory / "_planning.json") or _read_json(directory / "_planner_response.json")))
    )
    if query_only and resume_planning and not query_planning:
        raise RecoveryConfirmationRequired("自动恢复仅查询原生图任务，不会新增策划或生图费用，请手动确认继续原方案。")
    with _TASKS_LOCK:
        if task_id in _RECOVERY_TASK_IDS:
            return _TASKS[task_id].to_dict()
        current = _TASKS.get(task_id)
        if status != "stopped" and current is not None and current.status.startswith("running_") \
                and current.status != "running_recovery":
            raise ValueError("原任务仍在运行，不能并行启动恢复")
        if current is None:
            current = TaskState(
                task_id=task_id,
                user_id=state.get("user_id"),
                mode=str(state.get("mode") or "real"),
            )
            _TASKS[task_id] = current
        current.status = "running_recovery"
        current.progress_pct = 90
        current.progress_msg = "正在继续检查原付费任务..."
        _RECOVERY_TASK_IDS.add(task_id)
        response = current.to_dict()
    threading.Thread(
        target=_planner_receipt_worker if query_planning else _pricing_resume_worker if resume_planning else _recovery_worker,
        args=(task_id, deepseek_key) if query_planning else (task_id, gpt_image_key, deepseek_key) if resume_planning else (task_id, gpt_image_key, not query_only),
        daemon=True,
    ).start()
    return response


def needs_semantic_review_key(task_id: str) -> bool:
    """Only an unsubmitted policy-4 review needs a live planner credential."""
    directory = _OUTPUT_BASE / task_id
    if (_read_json(directory / "_quality_policy.json") or {}).get("version") not in (4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16):
        return False
    if _read_json(directory / "_planning.json"):
        return False
    return "semantic_review" not in CostJournal(directory).load()["operations"]


def _pricing_resume_worker(task_id: str, gpt_image_key: str, deepseek_key: str):
    """Continue only work never submitted; a saved plan avoids another planner bill."""
    directory = _OUTPUT_BASE / task_id
    try:
        from ai_refine_v2.pricing import RequestOutcomeUnknown
        if not _is_real_api_allowed():
            raise PricingRequired("当前环境未启用付费生成，原方案已保留。")
        journal = CostJournal(directory)
        journal.saved_planner_response()
        journal.saved_planner_response("semantic_review")
        operations = journal.load()["operations"]
        if any(name.startswith("image:") or op["status"] != "completed" for name, op in operations.items()):
            raise RequestOutcomeUnknown("已有付费请求待核对，不能从核价步骤重新提交。")
        reroll = _read_json(directory / "_reroll.json")
        inputs = _read_json(directory / "_input.json") or {}
        if reroll:
            _reroll_worker(task_id, _read_json(directory / "_planning.json"), inputs["product_image_url"], reroll["block_index"], gpt_image_key)
        else:
            _worker(task_id, inputs["product_text"], inputs["product_image_url"], inputs["product_title"],
                    deepseek_key, gpt_image_key, mode=inputs.get("schema_mode", "v2"), product_category=inputs.get("product_category"))
    except Exception as exc:
        _record_worker_exception(task_id, directory, exc, log_prefix="pricing_resume")
    finally:
        with _TASKS_LOCK:
            _RECOVERY_TASK_IDS.discard(task_id)


# ─────────────────────────────────────────────────────────────
# Public API
# ─────────────────────────────────────────────────────────────
def start_task(product_text: str, product_image_url: str,
               product_title: str, deepseek_key: str,
               gpt_image_key: str, mode: str = "v1",
               user_id: int | None = None,
               product_category: str | None = None,
               product_style: str | None = None, stopped_task_id: str = "") -> str:
    """启动后台管线任务, 立即返回 task_id.

    mode='v1' (默认, 向后兼容): plan + generate + Jinja+Playwright
    mode='v2' (PRD §阶段二·任务 2.2 起): plan_v2 + generate_v2 + PIL stub assembler

    user_id: 任务发起人 ID (P4 §A.6 owner 标记). 路由轮询时校验 task_id ownership.
             None = 后台脚本 / 测试 (允许 admin 读, 普通用户 403).

    product_category: PR A (2026-05-07) 4 大品类之一 (设备类/耗材类/配件类/工具类),
                      v2 路径下用于 post-planning reorder (耗材/配件 lifestyle_demo→idx=2).
                      None=向后兼容老调用 / v1 路径忽略此参数.

    安全阀: 仅 development 且 V2_ALLOW_REAL_API!=true 时强制清空 keys, _worker 自动走 mock 路径.
    生产唯一入口经过这里, 所以任何 UI 误点都被截断在烧 API 前.
    """
    if mode not in ("v1", "v2"):
        raise ValueError(f"mode 必须 'v1' 或 'v2', 实际 {mode!r}")
    deepseek_key, gpt_image_key = _apply_safety_valve(deepseek_key, gpt_image_key)
    task_id = f"v2_{int(time.time() * 1000)}_{uuid.uuid4().hex[:6]}"
    if mode == "v2":
        # Freeze the customer's draft before the thread starts. Even a stop
        # while queued must survive a restart on a different localhost port.
        _freeze_task_input(_OUTPUT_BASE / task_id, {
            "user_id": user_id, "schema_mode": mode, "product_text": product_text,
            "product_title": product_title, "product_image_url": product_image_url,
            "product_category": product_category, "product_style": product_style,
            "reference_preflight_required": bool(deepseek_key and gpt_image_key),
            **({"stopped_task_id": stopped_task_id} if stopped_task_id else {}),
        })
    with _TASKS_LOCK:
        _TASKS[task_id] = TaskState(task_id=task_id, user_id=user_id)
    t = threading.Thread(
        target=_run_generation(_worker), daemon=True,
        kwargs=dict(
            task_id=task_id, product_text=product_text,
            product_image_url=product_image_url, product_title=product_title,
            deepseek_key=deepseek_key, gpt_image_key=gpt_image_key,
            mode=mode, product_category=product_category,
            product_style=product_style,
        ),
    )
    t.start()
    return task_id
