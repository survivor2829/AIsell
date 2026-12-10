from __future__ import annotations

import http.cookiejar
import json
import os
import queue
import re
import sqlite3
import subprocess
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import pytest

import desktop_entry


APP_ROOT = Path(__file__).resolve().parents[1]
ENTRY = APP_ROOT / "desktop_entry.py"


def test_dynamic_listener_avoids_browser_blocked_ports_and_retries_occupied_port(monkeypatch):
    from flask import Flask

    application = Flask(__name__)
    first = desktop_entry._make_browser_server('127.0.0.1', 0, application)
    random_port = desktop_entry.secrets.randbelow
    attempts = []

    def occupied_then_random(size):
        attempts.append(size)
        return first.port - 49152 if len(attempts) == 1 else random_port(size)

    try:
        monkeypatch.setattr(desktop_entry.secrets, 'randbelow', occupied_then_random)
        second = desktop_entry._make_browser_server('127.0.0.1', 0, application)
        try:
            assert 49152 <= first.port <= 65535
            assert 49152 <= second.port <= 65535
            assert first.port != second.port
            assert len(attempts) >= 2
            assert second.socket.getsockname() == ('127.0.0.1', second.port)
        finally:
            second.server_close()
    finally:
        first.server_close()

def _clean_env() -> dict[str, str]:
    env = os.environ.copy()
    for name in (
        "DEEPSEEK_API_KEY",
        "REFINE_API_KEY",
        "REFINE_API_BASE_URL",
        "GPT_IMAGE_API_KEY",
        "SECRET_KEY",
        "FLASK_ENV",
    ):
        env.pop(name, None)
    env["PYTHONUTF8"] = "1"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["NO_PROXY"] = "127.0.0.1,localhost"
    return env


def _cli_args(data_dir: Path, bootstrap_token: str, control_token: str) -> list[str]:
    return [
        sys.executable,
        str(ENTRY),
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--data-dir",
        str(data_dir),
        "--bootstrap-token",
        bootstrap_token,
        "--control-token",
        control_token,
    ]


def _readline_with_timeout(stream, timeout: float = 30.0) -> str:
    result: queue.Queue[str | BaseException] = queue.Queue(maxsize=1)

    def read() -> None:
        try:
            result.put(stream.readline())
        except BaseException as exc:  # pragma: no cover - defensive pipe failure
            result.put(exc)

    threading.Thread(target=read, daemon=True).start()
    value = result.get(timeout=timeout)
    if isinstance(value, BaseException):
        raise value
    return value


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _request(
    opener: urllib.request.OpenerDirector,
    url: str,
    *,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    body: bytes | None = None,
) -> tuple[int, bytes, dict[str, str]]:
    request = urllib.request.Request(
        url,
        data=body if body is not None else (b"" if method == "POST" else None),
        method=method,
        headers=headers or {},
    )
    try:
        response = opener.open(request, timeout=10)
        return response.status, response.read(), dict(response.headers)
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read(), dict(exc.headers)


def test_self_check_reports_isolated_paths_and_optional_capabilities(tmp_path):
    data_dir = tmp_path / "desktop-data"
    source_listing_before = sorted(
        str(path.relative_to(APP_ROOT))
        for path in APP_ROOT.rglob("*")
        if "__pycache__" not in path.parts
    )
    completed = subprocess.run(
        [
            sys.executable,
            str(ENTRY),
            "--self-check",
            "--data-dir",
            str(data_dir),
        ],
        cwd=APP_ROOT,
        env=_clean_env(),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
        check=False,
    )

    assert completed.returncode == 0, completed.stderr
    report = json.loads(completed.stdout)
    assert report["ok"] is True
    assert report["mode"] == "desktop"
    assert Path(report["resource_dir"]) == APP_ROOT
    assert Path(report["data_dir"]) == data_dir.resolve()
    assert report["capabilities"]["paid_ai_ready"] is False
    assert isinstance(report["capabilities"]["rembg"], bool)
    assert isinstance(report["capabilities"]["playwright"], bool)

    mutable_paths = [Path(value) for value in report["mutable_paths"].values()]
    assert mutable_paths
    assert all(path == data_dir.resolve() or data_dir.resolve() in path.parents for path in mutable_paths)
    assert all(path.exists() for path in mutable_paths)
    source_listing_after = sorted(
        str(path.relative_to(APP_ROOT))
        for path in APP_ROOT.rglob("*")
        if "__pycache__" not in path.parts
    )
    assert source_listing_after == source_listing_before
    assert report["application_loaded"] is True
    assert "Traceback" not in completed.stderr


@pytest.mark.parametrize(
    ("extra_args", "expected_fragment"),
    [
        (["--host", "0.0.0.0"], "loopback"),
        (["--data-dir", "relative-data"], "absolute"),
    ],
)
def test_cli_rejects_unsafe_bind_or_relative_data_dir(
    tmp_path, extra_args, expected_fragment
):
    args = [
        sys.executable,
        str(ENTRY),
        "--self-check",
        "--data-dir",
        str(tmp_path / "safe-data"),
        *extra_args,
    ]
    completed = subprocess.run(
        args,
        cwd=APP_ROOT,
        env=_clean_env(),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
        check=False,
    )
    assert completed.returncode != 0
    assert expected_fragment in completed.stderr.lower()


def test_server_bootstrap_is_one_time_and_shutdown_is_authenticated(tmp_path):
    data_dir = tmp_path / "desktop-data"
    bootstrap_token = "bootstrap-" + ("a" * 48)
    wrong_bootstrap = "bootstrap-" + ("z" * 48)
    control_token = "control-" + ("b" * 48)
    wrong_control = "control-" + ("y" * 48)
    source_listing_before = sorted(
        str(path.relative_to(APP_ROOT))
        for path in APP_ROOT.rglob("*")
        if "__pycache__" not in path.parts
    )

    process = subprocess.Popen(
        _cli_args(data_dir, bootstrap_token, control_token),
        cwd=APP_ROOT,
        env=_clean_env(),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )
    assert process.stdout is not None
    assert process.stderr is not None

    try:
        ready_line = _readline_with_timeout(process.stdout)
        assert ready_line, process.stderr.read()
        ready = json.loads(ready_line)
        assert ready["event"] == "ready"
        assert ready["host"] == "127.0.0.1"
        assert ready["port"] > 0
        assert ready["capabilities"]["paid_ai_ready"] is False
        assert bootstrap_token not in ready_line
        assert control_token not in ready_line

        base_url = f"http://127.0.0.1:{ready['port']}"
        cookies = http.cookiejar.CookieJar(
            policy=http.cookiejar.DefaultCookiePolicy(
                # Chromium treats loopback origins as trustworthy and accepts
                # Secure partitioned cookies there. Mirror that localhost
                # behavior in this HTTP-only contract client.
                secure_protocols=("http", "https", "wss"),
            )
        )
        opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(cookies),
            _NoRedirect(),
        )

        status, body, _ = _request(opener, base_url + "/internal/health")
        assert status == 200
        health = json.loads(body)
        assert health["ok"] is True
        assert health["status"] == "ready"
        assert bootstrap_token.encode() not in body
        assert control_token.encode() not in body

        status, _, _ = _request(opener, base_url + "/static/uploads/1/private.png")
        assert status == 401
        status, _, _ = _request(opener, base_url + "/static/outputs/1/private.json")
        assert status == 401
        status, _, _ = _request(
            opener,
            base_url + "/static/ai_refine_v2/task/_summary.json",
        )
        assert status == 401
        status, _, _ = _request(
            opener,
            base_url + "/static/uploads/batches/batch/private.png",
        )
        assert status == 404
        status, _, _ = _request(
            opener,
            base_url + "/static/vendor/sortable-1.15.6.min.js",
        )
        assert status == 200

        bad_url = (
            base_url
            + "/desktop/bootstrap?token="
            + urllib.parse.quote(wrong_bootstrap, safe="")
        )
        status, body, _ = _request(opener, bad_url)
        assert status == 403
        assert wrong_bootstrap.encode() not in body

        bootstrap_url = (
            base_url
            + "/desktop/bootstrap?token="
            + urllib.parse.quote(bootstrap_token, safe="")
        )
        status, body, headers = _request(opener, bootstrap_url)
        assert status == 302
        assert headers["Location"].endswith("/")
        assert bootstrap_token.encode() not in body
        session_cookie = headers.get("Set-Cookie", "").lower()
        assert session_cookie.startswith("xiaoxi_product_detail_session=")
        assert "httponly" in session_cookie
        assert "secure" in session_cookie
        assert "samesite=none" in session_cookie
        assert "partitioned" in session_cookie

        status, body, headers = _request(opener, bootstrap_url)
        assert status == 302
        assert headers["Location"].endswith("/")
        assert bootstrap_token.encode() not in body

        fresh_opener = urllib.request.build_opener(_NoRedirect())
        status, body, _ = _request(fresh_opener, bootstrap_url)
        assert status == 409
        assert bootstrap_token.encode() not in body

        status, workspace_body, _ = _request(opener, base_url + "/")
        assert status == 200
        assert b'data-desktop-paid-disabled="true"' in workspace_body
        assert b'onclick="generateAiHtmlV2()"' not in workspace_body

        csrf_match = re.search(
            rb'<meta name="csrf-token" content="([^"]+)"', workspace_body
        )
        assert csrf_match is not None
        status, settings, _ = _request(opener, base_url + "/settings")
        assert status == 200
        assert b'name="custom_deepseek_key"' not in settings and b'name="custom_gpt_image_key"' not in settings
        status, _, _ = _request(
            opener, base_url + "/settings", method="POST",
            headers={"Content-Type": "application/x-www-form-urlencoded",
                     "X-CSRFToken": csrf_match.group(1).decode()},
            body=b"custom_deepseek_key=fixture-only&custom_gpt_image_key=fixture-only",
        )
        assert status == 302
        local_payload = json.dumps(
            {
                "product_title": "本地测试洗地机",
                "text": (
                    "品牌：测试品牌\n产品名称：本地测试洗地机\n"
                    "型号：LOCAL-500\n工作效率：5000㎡/h\n"
                    "清洗宽度：860mm\n优势：参数真实、无需联网"
                ),
            },
            ensure_ascii=False,
        ).encode("utf-8")
        status, body, _ = _request(
            opener,
            base_url + "/api/build/%E8%AE%BE%E5%A4%87%E7%B1%BB/parse-text",
            method="POST",
            headers={
                "Content-Type": "application/json",
                "X-CSRFToken": csrf_match.group(1).decode("utf-8"),
            },
            body=local_payload,
        )
        assert status == 200, body.decode("utf-8", errors="replace")
        local_result = json.loads(body)
        assert local_result["model_name"] == "LOCAL-500"
        assert local_result["param_1_value"] == "5000㎡/h"
        assert local_result["_raw_parsed"]["brand"] == "测试品牌"

        boundary = "----xiaoxi-desktop-upload"
        bad_multipart_body = (
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="auto_rembg"\r\n\r\n'
            "1\r\n"
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="file"; filename="offline.png"\r\n'
            "Content-Type: image/png\r\n\r\n"
        ).encode("utf-8") + b"offline-image-fixture" + (
            f"\r\n--{boundary}--\r\n"
        ).encode("utf-8")
        status, body, _ = _request(
            opener,
            base_url + "/api/upload",
            method="POST",
            headers={
                "Content-Type": f"multipart/form-data; boundary={boundary}",
                "X-CSRFToken": csrf_match.group(1).decode("utf-8"),
            },
            body=bad_multipart_body,
        )
        assert status == 400, body.decode("utf-8", errors="replace")

        import io
        from PIL import Image
        valid_png_buf = io.BytesIO()
        Image.new("RGB", (32, 32), (240, 240, 240)).save(valid_png_buf, format="PNG")
        multipart_body = (
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="auto_rembg"\r\n\r\n'
            "1\r\n"
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="file"; filename="offline.png"\r\n'
            "Content-Type: image/png\r\n\r\n"
        ).encode("utf-8") + valid_png_buf.getvalue() + (
            f"\r\n--{boundary}--\r\n"
        ).encode("utf-8")
        status, body, _ = _request(
            opener,
            base_url + "/api/upload",
            method="POST",
            headers={
                "Content-Type": f"multipart/form-data; boundary={boundary}",
                "X-CSRFToken": csrf_match.group(1).decode("utf-8"),
            },
            body=multipart_body,
        )
        assert status == 200, body.decode("utf-8", errors="replace")
        upload_result = json.loads(body)
        assert upload_result["cutout_status"] in {"failed", "completed", "already_transparent"}
        assert "path" not in upload_result
        assert upload_result["url"].startswith("/static/uploads/1/")
        status, _, _ = _request(opener, base_url + upload_result["url"])
        assert status == 200

        status, _, _ = _request(opener, base_url + "/static/uploads/999/private.png")
        assert status == 403
        # Removing provider keys must not hide already completed local results.
        owner_task = "history-owner"
        owner_dir = data_dir / "static" / "ai_refine_v2" / owner_task
        owner_dir.mkdir(parents=True)
        # Completed history must be a decodable PNG, not arbitrary text bytes.
        from PIL import Image
        Image.new("RGB", (256, 256), "white").save(owner_dir / "assembled.png", compress_level=0)
        (owner_dir / "_summary.json").write_text(
            json.dumps(
                {
                    "user_id": 1,
                    "mode": "real",
                    "total_cost_rmb": 0,
                    "blocks": [],
                    "raw_urls": [],
                }
            ),
            encoding="utf-8",
        )
        status, body, _ = _request(
            opener, base_url + f"/api/ai-refine-v2/status/{owner_task}"
        )
        assert status == 200, body.decode("utf-8", errors="replace")
        assert json.loads(body)["task_id"] == owner_task
        status, _, _ = _request(
            opener,
            base_url + f"/static/ai_refine_v2/{owner_task}/assembled.png",
        )
        assert status == 200
        status, body, _ = _request(
            opener,
            base_url + f"/api/workspace-results/ai-refine-v2/{owner_task}",
            method="POST",
            headers={
                "Content-Type": "application/json",
                "X-CSRFToken": csrf_match.group(1).decode("utf-8"),
            },
            body=b"{}",
        )
        assert status == 200, body.decode("utf-8", errors="replace")
        status, body, _ = _request(
            opener,
            base_url + "/api/workspace-results/latest?kind=ai_refine_v2",
        )
        assert status == 200, body.decode("utf-8", errors="replace")
        latest = json.loads(body)
        assert latest["ok"] is True
        assert latest["result"]["task_id"] == owner_task

        foreign_task = "history-foreign"
        foreign_dir = data_dir / "static" / "ai_refine_v2" / foreign_task
        foreign_dir.mkdir(parents=True)
        (foreign_dir / "assembled.png").write_bytes(b"foreign-history")
        (foreign_dir / "_summary.json").write_text(
            json.dumps(
                {
                    "user_id": 999,
                    "mode": "real",
                    "total_cost_rmb": 0,
                    "blocks": [],
                    "raw_urls": [],
                }
            ),
            encoding="utf-8",
        )
        status, _, _ = _request(
            opener,
            base_url + f"/static/ai_refine_v2/{foreign_task}/assembled.png",
        )
        assert status == 403
        status, _, _ = _request(
            opener, base_url + f"/api/ai-refine-v2/status/{foreign_task}"
        )
        assert status == 403
        paid_paths = {
            "/api/build/test/regenerate-block": "DESKTOP_PAID_ACTION_DISABLED",
            "/api/generate-ai-images": "DESKTOP_PAID_ACTION_DISABLED",
            "/api/generate-ai-detail": "DESKTOP_PAID_ACTION_DISABLED",
            "/api/generate-ai-detail-html": "DESKTOP_PAID_ACTION_DISABLED",
            "/api/ai-refine-v2/execute": "DESKTOP_AI_REFINE_NOT_CONFIGURED",
        }
        for paid_path, expected_code in paid_paths.items():
            status, body, _ = _request(
                opener,
                base_url + paid_path,
                method="POST", headers={"Content-Type": "application/json"},
                body=b'{"api_key":"fixture-only"}',
            )
            assert status == 503
            assert json.loads(body)["code"] == expected_code

        status, _, _ = _request(opener, base_url + "/auth/register")
        assert status == 404
        status, _, _ = _request(opener, base_url + "/admin/")
        assert status == 404

        status, body, _ = _request(
            opener,
            base_url + "/internal/shutdown",
            method="POST",
            headers={"x-xiaoxi-control-token": wrong_control},
        )
        assert status == 403
        assert wrong_control.encode() not in body

        status, body, _ = _request(
            opener,
            base_url + "/internal/shutdown",
            method="POST",
            headers={"x-xiaoxi-control-token": control_token},
        )
        assert status == 202
        assert json.loads(body)["ok"] is True
        process.wait(timeout=15)

        assert (data_dir / "database" / "wubaoyun.db").is_file()
        with sqlite3.connect(data_dir / "database" / "wubaoyun.db") as connection:
            desktop_user = connection.execute(
                "SELECT is_approved, is_admin, is_paid, custom_deepseek_key_enc, custom_gpt_image_key_enc FROM users WHERE username = ?",
                ("xiaoxi-desktop",),
            ).fetchone()
        assert desktop_user[:3] == (1, 0, 1) and not any(desktop_user[3:])
        for expected in (
            data_dir / "static" / "uploads",
            data_dir / "output",
            data_dir / "static" / "outputs",
            data_dir / "static" / "cache",
            data_dir / "static" / "ai_refine_v2",
        ):
            assert expected.is_dir(), expected

        source_listing_after = sorted(
            str(path.relative_to(APP_ROOT))
            for path in APP_ROOT.rglob("*")
            if "__pycache__" not in path.parts
        )
        assert source_listing_after == source_listing_before

        stderr = process.stderr.read()
        remaining_stdout = process.stdout.read()
        assert bootstrap_token not in stderr + remaining_stdout
        assert wrong_bootstrap not in stderr + remaining_stdout
        assert control_token not in stderr + remaining_stdout
        assert wrong_control not in stderr + remaining_stdout
    finally:
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=10)


def test_internal_routes_reject_non_loopback_and_expired_bootstrap(tmp_path):
    data_dir = tmp_path / "desktop-data"
    bootstrap_token = "bootstrap-" + ("c" * 48)
    control_token = "control-" + ("d" * 48)
    code = r"""
import json
import time
from pathlib import Path
import desktop_entry

config = desktop_entry.DesktopConfig(
    host="127.0.0.1",
    port=0,
    data_dir=Path(__import__("os").environ["TEST_DATA_DIR"]),
    bootstrap_token=__import__("os").environ["TEST_BOOTSTRAP_TOKEN"],
    control_token=__import__("os").environ["TEST_CONTROL_TOKEN"],
)
flask_app, contract = desktop_entry.create_desktop_application(
    config,
    shutdown_callback=lambda: None,
)
client = flask_app.test_client()
non_loopback_health = client.get(
    "/internal/health",
    environ_overrides={"REMOTE_ADDR": "198.51.100.10"},
).status_code
non_loopback_bootstrap = client.get(
    "/desktop/bootstrap",
    query_string={"token": config.bootstrap_token},
    environ_overrides={"REMOTE_ADDR": "198.51.100.10"},
).status_code
contract.bootstrap_expires_at = time.monotonic() - 1
expired = client.get(
    "/desktop/bootstrap",
    query_string={"token": config.bootstrap_token},
    environ_overrides={"REMOTE_ADDR": "127.0.0.1"},
).status_code
print(json.dumps({
    "non_loopback_health": non_loopback_health,
    "non_loopback_bootstrap": non_loopback_bootstrap,
    "expired": expired,
}))
"""
    env = _clean_env()
    env.update(
        {
            "TEST_DATA_DIR": str(data_dir),
            "TEST_BOOTSTRAP_TOKEN": bootstrap_token,
            "TEST_CONTROL_TOKEN": control_token,
        }
    )
    completed = subprocess.run(
        [sys.executable, "-c", code],
        cwd=APP_ROOT,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr
    result = json.loads(completed.stdout)
    assert result == {
        "non_loopback_health": 403,
        "non_loopback_bootstrap": 403,
        "expired": 410,
    }
    combined = completed.stdout + completed.stderr
    assert bootstrap_token not in combined
    assert control_token not in combined


def test_runtime_path_builder_syncs_immutable_assets_and_preserves_mutable_data(tmp_path):
    data_dir = tmp_path / "desktop-data"
    immutable_asset = data_dir / "static" / "css" / "design-system.css"
    immutable_asset.parent.mkdir(parents=True)
    immutable_asset.write_text("stale-packaged-asset", encoding="utf-8")
    preserved_upload = data_dir / "static" / "uploads" / "user-product.png"
    preserved_upload.parent.mkdir(parents=True)
    preserved_upload.write_bytes(b"user-preserved")
    paths = desktop_entry.prepare_runtime_paths(data_dir)

    assert paths.resource_dir == APP_ROOT
    assert paths.templates_dir == APP_ROOT / "templates"
    assert paths.data_dir == data_dir.resolve()
    assert paths.resource_dir not in paths.data_dir.parents
    assert all(
        path == paths.data_dir or paths.data_dir in path.parents
        for path in paths.mutable_paths().values()
    )
    assert immutable_asset.read_bytes() == (
        APP_ROOT / "static" / "css" / "design-system.css"
    ).read_bytes()
    assert preserved_upload.read_bytes() == b"user-preserved"


def test_packaged_workspace_has_no_runtime_cdn_dependencies():
    checked_files = [
        APP_ROOT / "static" / "css" / "design-system.css",
        APP_ROOT / "templates" / "assembled_base.html",
        APP_ROOT / "templates" / "workspace.html",
        APP_ROOT / "templates" / "batch" / "upload.html",
    ]
    forbidden_hosts = (
        "fonts.googleapis.com",
        "fonts.gstatic.com",
        "cdnjs.cloudflare.com",
        "cdn.jsdelivr.net",
        "unpkg.com",
    )

    for path in checked_files:
        source = path.read_text(encoding="utf-8")
        for host in forbidden_hosts:
            assert host not in source, f"{path.relative_to(APP_ROOT)} still depends on {host}"

    assert (APP_ROOT / "static" / "vendor" / "sortable-1.15.6.min.js").is_file()
    assert (APP_ROOT / "static" / "vendor" / "jszip-3.10.1.min.js").is_file()

def test_runtime_browser_launch_does_not_disable_sandbox_or_web_security():
    runtime_files = [
        APP_ROOT / "app.py",
        APP_ROOT / "batch_processor.py",
        APP_ROOT / "ai_compose_pipeline.py",
        APP_ROOT / "ai_refine_v2" / "pipeline_runner.py",
    ]
    for path in runtime_files:
        source = path.read_text(encoding="utf-8")
        assert "--no-sandbox" not in source, path.relative_to(APP_ROOT)
        assert "--disable-web-security" not in source, path.relative_to(APP_ROOT)


def test_agent_stage_square_hero_is_not_mislabeled_as_first_screen():
    stage_script = (APP_ROOT / "static" / "agent-stage.js").read_text(encoding="utf-8")
    probe = f"""
const window = {{}};
const document = {{}};
{stage_script}
const screens = [
  {{ role: "hero", title: "封面" }},
  ...Array.from({{ length: 10 }}, (_, i) => ({{ role: "feature_wall", title: `第 ${{i + 2}} 屏` }})),
  {{ role: "hero", square: "main", title: "主图" }},
  {{ role: "scenario", square: "scene", title: "场景图" }},
  {{ role: "spec_table", square: "spec", title: "参数图" }},
];
const model = window.AgentStage.detailStageModel({{
  status: "running_generator",
  planned_count: 14,
  planning: {{ screens }},
  blocks: [],
}});
console.log(JSON.stringify(model.cards.map((c) => c.label)));
"""
    completed = subprocess.run(
        ["node", "-"],
        input=probe,
        text=True,
        capture_output=True,
        encoding="utf-8",
        check=True,
    )
    labels = json.loads(completed.stdout.strip())
    assert labels[0] == "分图方案"
    assert labels[1] == "首图"
    assert labels[11] == "第 11 屏"
    assert labels[12] == "第 12 屏"
    assert labels[13] == "第 13 屏"
    assert labels[14] == "第 14 屏"


def test_workspace_square_cards_adapt_without_clipping_buttons():
    source = (APP_ROOT / "templates" / "workspace.html").read_text(encoding="utf-8")
    assert ".air-squares { display:grid; grid-template-columns:repeat(auto-fit, minmax(" in source
    assert "repeat(4, minmax(0,1fr))" not in source
    assert ".air-actions .btn {" in source
    assert "white-space:normal" in source
    assert "max-width:100%" in source


def test_fast_startup_browser_check_skips_playwright_spawn_and_self_check_verifies(
    tmp_path, monkeypatch
):
    import time
    import browser_runtime

    fake_chrome = tmp_path / "chrome.exe"
    fake_chrome.write_bytes(b"fake-browser")
    monkeypatch.setenv("XIAOXI_PRODUCT_DETAIL_BROWSER_PATH", str(fake_chrome))

    sync_calls = []

    class ForbiddenPlaywright:
        def __enter__(self):
            sync_calls.append(True)
            raise AssertionError("sync_playwright must not run when verify_launch=False")

        def __exit__(self, *_args):
            return False

    import playwright.sync_api as pw_sync

    monkeypatch.setattr(pw_sync, "sync_playwright", lambda: ForbiddenPlaywright())

    started = time.perf_counter()
    assert browser_runtime.playwright_available(verify_launch=False) is True
    elapsed_ms = (time.perf_counter() - started) * 1000
    assert elapsed_ms < 50, f"expected <50ms fast browser check, got {elapsed_ms:.2f}ms"
    assert sync_calls == []

    fast_code = r"""
import json, os, time
from pathlib import Path
import desktop_entry
import playwright.sync_api as pw_sync

def fail_playwright():
    raise AssertionError("sync_playwright must not run on fast startup")

pw_sync.sync_playwright = fail_playwright
stages = []
orig_stage = desktop_entry._startup_stage
def cap_stage(stage):
    stages.append(stage)
    orig_stage(stage)
desktop_entry._startup_stage = cap_stage

config = desktop_entry.DesktopConfig(
    host="127.0.0.1",
    port=0,
    data_dir=Path(os.environ["TEST_DATA_DIR"]),
    bootstrap_token="bootstrap-" + ("e" * 48),
    control_token="control-" + ("f" * 48),
)
t0 = time.perf_counter()
_app, contract = desktop_entry.create_desktop_application(config, shutdown_callback=lambda: None)
elapsed_ms = (time.perf_counter() - t0) * 1000
print(json.dumps({"stages": stages, "playwright": contract.capabilities["playwright"], "elapsed_ms": elapsed_ms}))
"""
    env = _clean_env()
    env["XIAOXI_PRODUCT_DETAIL_BROWSER_PATH"] = str(fake_chrome)
    env["TEST_DATA_DIR"] = str(tmp_path / "fast-data")
    fast_done = subprocess.run(
        [sys.executable, "-c", fast_code],
        cwd=APP_ROOT,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
        check=False,
    )
    assert fast_done.returncode == 0, fast_done.stderr
    fast_payload = json.loads(fast_done.stdout.strip().splitlines()[-1])
    assert "browser_check" in fast_payload["stages"]
    assert fast_payload["playwright"] is True

    self_check_code = r"""
import json, os
from pathlib import Path
import desktop_entry

seen = []
orig_detect = desktop_entry.detect_capabilities
def spy_detect(environ=None, *, verify_browser=False):
    seen.append(verify_browser)
    return {**orig_detect(environ, verify_browser=False), "playwright": False}
desktop_entry.detect_capabilities = spy_detect
report = desktop_entry.self_check(Path(os.environ["TEST_DATA_DIR"]))
print(json.dumps({"ok": report["ok"], "seen": seen}))
"""
    env_sc = _clean_env()
    env_sc["XIAOXI_PRODUCT_DETAIL_BROWSER_PATH"] = str(fake_chrome)
    env_sc["TEST_DATA_DIR"] = str(tmp_path / "self-check-data")
    sc_done = subprocess.run(
        [sys.executable, "-c", self_check_code],
        cwd=APP_ROOT,
        env=env_sc,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
        check=False,
    )
    assert sc_done.returncode == 0, sc_done.stderr
    sc_payload = json.loads(sc_done.stdout.strip().splitlines()[-1])
    assert sc_payload == {"ok": True, "seen": [True]}


def test_run_server_verifies_browser_in_background_and_updates_capability_on_failure(
    tmp_path,
):
    code = r"""
import io, json, os, threading, time
from pathlib import Path
import desktop_entry

probe_started = threading.Event()
allow_probe_finish = threading.Event()
server_stop = threading.Event()
probe_flags = []

def fake_playwright_available(*, verify_launch=False):
    probe_flags.append(verify_launch)
    if not verify_launch:
        return True
    probe_started.set()
    assert allow_probe_finish.wait(timeout=5)
    return False

desktop_entry.playwright_available = fake_playwright_available

holder = {}
orig_create = desktop_entry.create_desktop_application
def capturing_create(config, *, shutdown_callback, verify_browser=False):
    flask_app, contract = orig_create(config, shutdown_callback=shutdown_callback, verify_browser=verify_browser)
    holder["app"] = flask_app
    holder["contract"] = contract
    return flask_app, contract
desktop_entry.create_desktop_application = capturing_create

class FakeServer:
    port = 51234
    def serve_forever(self):
        assert server_stop.wait(timeout=5)
    def shutdown(self):
        server_stop.set()
    def server_close(self):
        return None

desktop_entry._make_browser_server = lambda *a, **kw: FakeServer()

stdout_buf = io.StringIO()
config = desktop_entry.DesktopConfig(
    host="127.0.0.1",
    port=0,
    data_dir=Path(os.environ["TEST_DATA_DIR"]),
    bootstrap_token="bootstrap-" + ("g" * 48),
    control_token="control-" + ("h" * 48),
)
t = threading.Thread(target=lambda: desktop_entry._run_server(config, stdout_buf), daemon=True)
t.start()
assert probe_started.wait(timeout=5)
ready = json.loads(stdout_buf.getvalue().strip().splitlines()[-1])
allow_probe_finish.set()
deadline = time.monotonic() + 5
while time.monotonic() < deadline:
    with holder["contract"].lock:
        if holder["contract"].capabilities["playwright"] is False:
            break
    time.sleep(0.01)
health = holder["app"].test_client().get("/internal/health", environ_overrides={"REMOTE_ADDR": "127.0.0.1"})
server_stop.set()
t.join(timeout=5)
print(json.dumps({
    "ready_playwright": ready["capabilities"]["playwright"],
    "health_status": health.status_code,
    "health_playwright": health.get_json()["capabilities"]["playwright"],
    "probe_flags": probe_flags,
}))
"""
    env = _clean_env()
    env["TEST_DATA_DIR"] = str(tmp_path / "run-server-data")
    completed = subprocess.run(
        [sys.executable, "-c", code],
        cwd=APP_ROOT,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr
    result = json.loads(completed.stdout.strip().splitlines()[-1])
    assert result == {
        "ready_playwright": True,
        "health_status": 200,
        "health_playwright": False,
        "probe_flags": [False, True],
    }
