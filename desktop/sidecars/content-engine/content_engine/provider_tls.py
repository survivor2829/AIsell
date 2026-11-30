"""TLS configuration for the private provider gateway, plus compute-credit job tags."""

from __future__ import annotations

import json
import os
import ssl
import re
import threading
import time
import urllib.request
import uuid
from pathlib import Path

from .errors import ContentEngineError


GATEWAY_ORIGIN_ENV = "XIAOXI_PROVIDER_GATEWAY_ORIGIN"
GATEWAY_CA_ENV = "XIAOXI_PROVIDER_GATEWAY_CA_PEM"
GATEWAY_PREFIX = "/v1/provider-gateway/"


def billing_feature(task_type: str) -> str:
    task_type = str(task_type or "")
    if task_type.startswith("product_"):
        return "product_video"
    if task_type == "import_base_video":
        return "digital_human"
    return "mix"


def billing_job(task_id: str) -> str:
    return f"ce:{task_id}" if task_id else ""


def tag_billing(operation) -> None:
    """Mark a gateway request with the content task it belongs to. The gateway holds the
    task's charges until the task finishes and drops them if it fails."""
    from .provider_usage import current_usage_context, current_usage_data_dir

    origin = os.environ.get(GATEWAY_ORIGIN_ENV, "").strip().rstrip("/")
    url = operation.full_url if isinstance(operation, urllib.request.Request) else ""
    if not origin or not url.startswith(origin + GATEWAY_PREFIX):
        return
    context = current_usage_context()
    if context.get("task_id"):
        operation.add_header("X-Xiaoxi-Billing-Job", billing_job(context["task_id"]))
        operation.add_header("X-Xiaoxi-Billing-Feature", billing_feature(context.get("task_type")))
        # Protocol 2 promises that the outcome will be reported. Without a saved mark there is no such
        # promise, and the gateway charges the call at once as before.
        if mark_billing_job(current_usage_data_dir(), context["task_id"]):
            operation.add_header("X-Xiaoxi-Billing-Protocol", "2")


# -- reports that survive a restart ----------------------------------------------------------
# One small file per task, written before its first tagged call and removed only when the gateway
# confirms the outcome: {"id", "outcome"}; an empty outcome means the task has not finished yet.
OUTBOX = "billing-outbox"
OUTBOX_MAX_AGE_SECONDS = 30 * 24 * 60 * 60
OUTBOX_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,119}\Z")
_outbox_lock = threading.RLock()
_open_marks: set = set()
_unknown_marks: set = set()


def _mark_path(data_dir, task_id):
    if not data_dir or not OUTBOX_NAME.fullmatch(str(task_id or "")):
        return None
    return Path(data_dir) / OUTBOX / f"{task_id}.json"


def _read_mark(path):
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else {"id": "", "outcome": ""}
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        return {"id": "", "outcome": ""}


def _write_mark(path, outcome):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f"{path.name}.{uuid.uuid4().hex}.tmp")
    temporary.write_text(json.dumps({"id": uuid.uuid4().hex, "outcome": outcome}), encoding="utf-8")
    os.replace(temporary, path)


def mark_billing_job(data_dir, task_id) -> bool:
    path = _mark_path(data_dir, task_id)
    if path is None:
        return False
    if str(path) in _open_marks:
        return True
    try:
        # Waits for a report of this task's previous run that is being sent, so it cannot land on the new run.
        with _outbox_lock:
            _write_mark(path, "")
            _open_marks.add(str(path))
        return True
    except OSError:
        return False


def finish_billing_job(data_dir, task_id, outcome) -> None:
    """Save how a task ended. A task without a mark made no tagged call: nothing to report."""
    path = _mark_path(data_dir, task_id)
    if path is None or outcome not in {"succeeded", "failed"}:
        return
    with _outbox_lock:
        _open_marks.discard(str(path))
        mark = _read_mark(path)
        if mark is None or mark.get("outcome") == outcome:
            return
        try:
            _write_mark(path, outcome)
        except OSError:
            pass  # still marked open: the next start reads the task's status and reports it


def resolve_billing_jobs(data_dir, outcome_of) -> None:
    """At start: a task that ended without its report being saved (crash, cancelled while paused)."""
    for path in sorted((Path(data_dir) / OUTBOX).glob("*.json")):
        mark = _read_mark(path)
        if mark is not None and mark.get("outcome") not in {"succeeded", "failed"}:
            try:
                finish_billing_job(data_dir, path.stem, outcome_of(path.stem))
            except Exception:
                continue


def _post_settlement(body):
    """The gateway's answer, or None when it was not reached or refused."""
    origin = os.environ.get(GATEWAY_ORIGIN_ENV, "").strip().rstrip("/")
    token = (os.environ.get("XIAOXI_PROVIDER_GATEWAY_TOKEN", "") or os.environ.get("DEEPSEEK_API_KEY", "")).strip()
    if not origin or not token:
        return None
    ca_pem = os.environ.get(GATEWAY_CA_ENV, "").strip()
    try:
        handlers = gateway_handlers(ssl.create_default_context(cadata=ca_pem)) if ca_pem else []
        request = urllib.request.Request(origin + GATEWAY_PREFIX + "billing/settle", data=json.dumps(body).encode("utf-8"),
                                         method="POST", headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
        with urllib.request.build_opener(*handlers).open(request, timeout=15) as response:
            answer = json.loads(response.read(65536))
            return answer if isinstance(answer, dict) and answer.get("ok") is True else None
    except Exception:
        return None


def flush_billing_jobs(data_dir) -> bool:
    """Send every saved outcome; False when the gateway could not be reached (kept for next time)."""
    for path in sorted((Path(data_dir) / OUTBOX).glob("*.json")):
        with _outbox_lock:
            mark = _read_mark(path)
            if mark is None or mark.get("outcome") not in {"succeeded", "failed"}:
                continue
            if f"{path}:{mark.get('id')}" in _unknown_marks:
                continue
            answer = _post_settlement({"jobId": billing_job(path.stem), "outcome": mark["outcome"], "durable": True})
            if answer is None:
                return False
            try:
                # Unknown here: made under another login (kept for it), or no call was accepted (dropped when old).
                if answer.get("known") is False and time.time() - path.stat().st_mtime < OUTBOX_MAX_AGE_SECONDS:
                    _unknown_marks.add(f"{path}:{mark.get('id')}")
                else:
                    path.unlink(missing_ok=True)
            except OSError:
                continue
    return True


def flush_billing_jobs_later(data_dir) -> None:
    def send():
        for attempt in range(3):
            if flush_billing_jobs(data_dir):
                return
            time.sleep(2 * (attempt + 1))

    threading.Thread(target=send, name="billing-settle", daemon=True).start()


def settle_billing_job(task_id: str, outcome: str, data_dir=None) -> None:
    """Tell the gateway a task succeeded (charge it) or failed (free). The outcome is saved first and sent in
    the background until the gateway confirms it, across restarts."""
    if not task_id or not data_dir or outcome not in {"succeeded", "failed"}:
        return
    finish_billing_job(data_dir, task_id, outcome)
    flush_billing_jobs_later(data_dir)

def gateway_handlers(context) -> list:
    """Openers for our own gateway. Like the main process, connect directly: a local
    proxy or accelerator that is stopped must not block requests to our server."""
    return [urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=context)]


def gateway_tls_context(url: str, *, method: str = "POST"):
    """Return a verified TLS context for private gateway URLs only."""

    if os.environ.get("XIAOXI_DISABLE_PAID_CALLS") == "1" and method.upper() not in {"GET", "HEAD"}:
        raise ContentEngineError(
            "paid_calls_disabled", "本轮验收禁止外部付费调用，未提交请求。"
        )
    origin = os.environ.get(GATEWAY_ORIGIN_ENV, "").strip().rstrip("/")
    if not origin or not str(url).startswith(f"{origin}/v1/provider-gateway/"):
        return None
    ca_pem = os.environ.get(GATEWAY_CA_ENV, "").strip()
    if not ca_pem:
        raise ContentEngineError(
            "provider_gateway_tls_not_configured",
            "统一 AI 网关证书未配置，已停止请求。",
        )
    try:
        return ssl.create_default_context(cadata=ca_pem)
    except (ssl.SSLError, ValueError):
        raise ContentEngineError(
            "provider_gateway_tls_invalid",
            "统一 AI 网关证书无效，已停止请求。",
        ) from None
