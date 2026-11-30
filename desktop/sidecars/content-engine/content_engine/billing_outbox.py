"""算力: how each run of a task ended, kept on disk until the gateway confirms it.

Every run of a task has its own billing job, so a failed run and its retry are never settled together, even
when the first report is still waiting for the network. One small file per run, written before its first
tagged call: {task, run, account, outcome, at}. An empty outcome means the run has not ended yet.
"""

from __future__ import annotations

import json
import os
import re
import ssl
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

FOLDER = "billing-outbox"
ACCOUNT_ENV = "XIAOXI_PROVIDER_ACCOUNT"
TASK_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\Z")
MAX_AGE_SECONDS = 30 * 24 * 60 * 60
RETRY_SECONDS = (2, 10, 30, 120, 600)
OUTCOMES = {"succeeded", "failed"}

_lock = threading.RLock()
_open: dict = {}
_set_aside: set = set()  # unknown under this login, or refused: not tried again until the next start
_wake = threading.Event()
_sender = None


def account() -> str:
    return os.environ.get(ACCOUNT_ENV, "").strip()


def _folder(data_dir):
    return Path(data_dir) / FOLDER


def _runs(data_dir):
    found = []
    for path in sorted(_folder(data_dir).glob("*.json")):
        try:
            value = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(value, dict) and value.get("task") and value.get("run"):
                found.append((path, value))
        except (OSError, ValueError):
            continue
    return found


def _write(path, value):
    for attempt in range(3):
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            temporary = path.with_name(f"{path.name}.{uuid.uuid4().hex}.tmp")
            temporary.write_text(json.dumps(value), encoding="utf-8")
            os.replace(temporary, path)
            return
        except OSError:
            if attempt == 2:
                raise
            time.sleep(0.05)


def job_id(task_id, run) -> str:
    return f"ce:{task_id}.{run}"


def open_run(data_dir, task_id) -> str:
    """The billing job of this task's current run; '' when it cannot be kept (the call is then charged at once)."""
    owner = account()
    if not data_dir or not owner or not TASK_ID.fullmatch(str(task_id or "")):
        return ""
    key = (str(data_dir), task_id, owner)
    with _lock:
        if key in _open:
            return job_id(task_id, _open[key])
        try:
            # A task paused before a restart goes on with the same run.
            run = next((value["run"] for _path, value in _runs(data_dir)
                        if value["task"] == task_id and value.get("account") == owner and not value.get("outcome")), "")
            if not run:
                run = uuid.uuid4().hex[:12]
                _write(_folder(data_dir) / f"{task_id}.{run}.json",
                       {"task": task_id, "run": run, "account": owner, "outcome": "", "at": time.time()})
        except OSError:
            return ""
        _open[key] = run
        return job_id(task_id, run)


def finish(data_dir, task_id, outcome) -> None:
    """Save how the task's runs ended (one per login that worked on it). The next call starts a new run."""
    if not data_dir or outcome not in OUTCOMES:
        return
    with _lock:
        for key in [key for key in _open if key[0] == str(data_dir) and key[1] == task_id]:
            del _open[key]
        for path, value in _runs(data_dir):
            if value["task"] == task_id and not value.get("outcome"):
                try:
                    _write(path, {**value, "outcome": outcome})
                except OSError:
                    pass  # still open on disk: the next start reads the task's status and reports it
    send_later(data_dir)


def resolve(data_dir, outcome_of) -> None:
    """At start: runs whose end was never saved (the program crashed or was closed at that moment)."""
    for task_id in {value["task"] for _path, value in _runs(data_dir) if not value.get("outcome")}:
        try:
            finish(data_dir, task_id, outcome_of(task_id))
        except Exception:
            continue
    send_later(data_dir)


def _post(body):
    """('ok', answer), ('refused', None) for a report that can never be accepted, or ('later', None)."""
    from .provider_tls import GATEWAY_CA_ENV, GATEWAY_ORIGIN_ENV, GATEWAY_PREFIX, gateway_handlers

    origin = os.environ.get(GATEWAY_ORIGIN_ENV, "").strip().rstrip("/")
    token = (os.environ.get("XIAOXI_PROVIDER_GATEWAY_TOKEN", "") or os.environ.get("DEEPSEEK_API_KEY", "")).strip()
    if not origin or not token:
        return "later", None
    ca_pem = os.environ.get(GATEWAY_CA_ENV, "").strip()
    try:
        handlers = gateway_handlers(ssl.create_default_context(cadata=ca_pem)) if ca_pem else []
        request = urllib.request.Request(origin + GATEWAY_PREFIX + "billing/settle", data=json.dumps(body).encode("utf-8"),
                                         method="POST", headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
        with urllib.request.build_opener(*handlers).open(request, timeout=15) as response:
            answer = json.loads(response.read(65536))
            return ("ok", answer) if isinstance(answer, dict) and answer.get("ok") is True else ("later", None)
    except urllib.error.HTTPError as error:
        return ("refused", None) if error.code in (400, 422) else ("later", None)
    except Exception:
        return "later", None


def send(data_dir) -> bool:
    """Send every ended run of the signed-in account. True when none is left to try."""
    owner, done = account(), True
    for path, value in _runs(data_dir):
        if value.get("outcome") not in OUTCOMES:
            continue
        try:
            old = time.time() - float(value.get("at") or 0) > MAX_AGE_SECONDS
            if old:
                path.unlink(missing_ok=True)
                continue
            if value.get("account") != owner or str(path) in _set_aside:
                continue
            # No lock while talking to the gateway: a run's file never changes again once it has an outcome.
            result, answer = _post({"jobId": job_id(value["task"], value["run"]), "outcome": value["outcome"], "durable": True})
            if result == "later":
                done = False
                break
            if result == "refused" or answer.get("known") is False:
                _set_aside.add(str(path))
            else:
                path.unlink(missing_ok=True)
        except (OSError, TypeError, ValueError):
            continue
    return done


def send_later(data_dir) -> None:
    """One background sender that keeps trying until everything is delivered."""
    global _sender

    def work():
        global _sender
        attempt = 0
        while True:
            _wake.clear()
            delivered = send(data_dir)
            with _lock:
                if delivered and not _wake.is_set():
                    _sender = None
                    return
            if not delivered:
                # A newly ended run wakes it early; otherwise wait longer each time.
                _wake.wait(RETRY_SECONDS[min(attempt, len(RETRY_SECONDS) - 1)])
                attempt += 1

    with _lock:
        _wake.set()
        if _sender is None:
            _sender = threading.Thread(target=work, name="billing-settle", daemon=True)
            _sender.start()
