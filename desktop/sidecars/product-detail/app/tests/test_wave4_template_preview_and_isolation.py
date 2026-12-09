from __future__ import annotations

import json
import uuid
from pathlib import Path
from unittest import mock

from app import app, db
from ai_refine_v2.tests.conftest import cleanup_user
from models import User


REPO = Path(__file__).resolve().parent.parent
WORKSPACE_HTML = REPO / "templates" / "workspace.html"
THEMES_JSON = REPO / "static" / "themes" / "themes.json"


def _make_client():
    username = f"wave4_user_{uuid.uuid4().hex[:8]}"
    client = app.test_client()
    with app.app_context():
        user = User(username=username, is_approved=True, is_paid=True)
        user.set_password("x")
        db.session.add(user)
        db.session.commit()
        uid = user.id
    with client.session_transaction() as sess:
        sess["_user_id"] = str(uid)
    return client, username


def test_themes_api_exposes_preview_css_variables():
    app.config["TESTING"] = True
    app.config["WTF_CSRF_ENABLED"] = False
    client, username = _make_client()
    try:
        resp = client.get("/api/themes")
        assert resp.status_code == 200
        payload = json.loads(resp.get_data(as_text=True))
        themes = payload.get("themes", [])
        assert len(themes) >= 8
        required_vars = {
            "--theme-gradient-hero",
            "--theme-primary",
            "--theme-bg-dark",
            "--theme-bg-section",
            "--theme-text-on-primary",
            "--theme-radius-card",
        }
        for theme in themes:
            vars_map = theme.get("vars", {})
            assert required_vars.issubset(vars_map.keys()), f"Missing vars on {theme.get('id')}"
    finally:
        cleanup_user(username)


def test_workspace_route_contains_template_preview_and_module_isolation():
    app.config["TESTING"] = True
    app.config["WTF_CSRF_ENABLED"] = False
    client, username = _make_client()
    try:
        with mock.patch.dict(app.jinja_env.globals, {"desktop_capabilities": {}}):
            resp = client.get("/workspace/设备类")
        assert resp.status_code == 200
        html = resp.get_data(as_text=True)

        for marker in (
            'id="theme_preview_panel"',
            'id="theme_live_sample"',
            'id="theme_preview_dialog"',
            "function renderThemePreview(",
            "function openThemePreviewModal(",
            'id="module_tab_empty_state"',
            "productWorkspaceSnapshots",
            "function syncOtherModulesForProduct(",
            "function clearDetailModuleViews(",
            "function clearAiModuleView(",
        ):
            assert marker in html, f"Missing Wave 4 marker: {marker}"

        for forbidden in ("¥", "人民币", "计费", "DeepSeek 分析", "APIMart 生成", "技术详情"):
            assert forbidden not in WORKSPACE_HTML.read_text(encoding="utf-8")
    finally:
        cleanup_user(username)
