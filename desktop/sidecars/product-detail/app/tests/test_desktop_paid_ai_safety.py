from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path


APP_ROOT = Path(__file__).resolve().parents[1]
ENTRY = APP_ROOT / "desktop_entry.py"


def test_workspace_automatically_recovers_original_task_without_new_purchase():
    template = (APP_ROOT / 'templates/workspace.html').read_text(encoding='utf-8')
    words = template[template.index('  function plainWords('):template.index('  function showError(')]
    poll = words + template[template.index('  async function pollAiRefineTask('):template.index('  async function generateAiHtmlV2(')]
    run = template[template.index('  function attachStopButton('):template.index('  function prepareAiRefineWorkspace(')]
    run += template[template.index('  async function runAiHtmlV2('):template.index('  async function handleAiRefineRunError(')]
    script = r'''
const assert = require('node:assert/strict');
const vm = require('node:vm');
(async () => {
  for (const scenario of ['transient', 'persistent', 'lost-response', 'requires-payment', 'slow-generation']) {
    let queries = 0, recoveries = 0, rendered = '', saved = 0;
    const context = {
      setTimeout: callback => callback(),
      window: {}, renderAiRefineProgressBlocks() {},
      aiRefineModeBadge: () => 'test',
      AI_REFINE_NON_RETRYABLE_POLL_STATUSES: new Set([400,401,403,409]),
      AI_REFINE_TERMINAL_STATUSES: new Set(['success','failed','recovery_required','pricing_required']),
      archivedAiRefineTasks: new Set(),
      persistAiRefineTask: value => value,
      clearPersistedAiRefineTask: id => assert.equal(id, 'paid-original'),
      fetch: async url => {
        assert.match(url, /status\/paid-original$/);
        queries++;
        const status = scenario === 'slow-generation' ? 'generating' : queries === 1 || scenario === 'persistent' || scenario === 'requires-payment' ? 'outcome_unknown' : 'success';
        return {ok:true,status:200,json:async()=>({task_id:'paid-original',status,image_url:status==='success'?'/saved.png':''})};
      },
      postJson: async (url, body) => {
        assert.match(url, /recover\/paid-original$/);
        assert.deepEqual(JSON.parse(JSON.stringify(body)), {query_only:true});
        recoveries++;
        if(scenario==='lost-response') throw new Error('response disconnected');
        if(scenario==='requires-payment') throw Object.assign(new Error('confirmation required'),{httpStatus:409,code:'AI_REFINE_CONFIRM_CONTINUATION_REQUIRED'});
        return {status:'running_recovery'};
      },
      renderAiRefineResult: () => {rendered='success'},
      renderAiRefineRecoveryRequired: () => {rendered='recovery'},
      currentProductType: 'new-category',
      rememberAiRefineResult: async (id,category) => {assert.equal(id,'paid-original');assert.equal(category,'original-category');saved++;return true},
    };
    vm.createContext(context);
    vm.runInContext(SOURCE, context);
    await context.pollAiRefineTask({task_id:'paid-original',input_summary:{product_category:'original-category'}}, {loading:{style:{}},results:{},bar:{style:{}},subText:{}});
    assert.equal(recoveries, scenario==='slow-generation'?0:scenario==='persistent'?3:1);
    if(scenario==='slow-generation') assert.equal(queries,1800);
    assert.equal(rendered, ['transient','lost-response'].includes(scenario)?'success':'recovery');
    assert.equal(saved, rendered==='success'?1:0);
  }
  // A click during submission waits for the ID. An uncertain stop offers a
  // retry, and a stale status response cannot resume or repaint the old job.
  {
    const button = {}, ui = {};
    let calls = 0, stopped = 0, release;
    const context = {
      document: {getElementById: () => button}, AbortSignal, window: {},
      aiRefineModeBadge: () => '', AI_REFINE_NON_RETRYABLE_POLL_STATUSES: new Set(),
      showError() {}, switchCenterTab() {}, persistAiRefineTask: x => x,
      fetch: () => new Promise(resolve => { release = resolve }),
      postJson: async url => {
        assert.equal(url,'/api/ai-refine-v2/stop/old');
        if (++calls === 1) throw new Error('offline');
        return {status:'stopped', task_id:'old'};
      },
      renderStoppedRefine: () => { stopped++; },
    };
    vm.createContext(context);
    vm.runInContext(SOURCE + SOURCE_RUN, context);
    context.attachStopButton(ui);
    button.onclick();
    assert.equal(calls, 0);
    ui.attach('old');
    const poll = context.pollAiRefineTask({task_id:'old'}, ui);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(button.disabled, false);
    assert.equal(stopped, 0);
    button.onclick();
    button.onclick();
    await ui.stopped;
    release({status:200, ok:true, json:async()=>({status:'recovery_required'})});
    await poll;
    assert.equal(calls, 2);
    assert.equal(stopped, 1);
    assert.ok(button.hidden);
  }
  // Retrying an existing task asks no fee question (user decision 2026-11-03):
  // it only continues the original task, so nothing submitted is bought again.
  {
    const accepted = true;
    let confirmations = 0, prepared = 0, posts = 0, polls = 0;
    const context = {
      confirmInWorkspace: async () => {confirmations++;return false},
      prepareAiRefineWorkspace: () => {prepared++;return {subText:{},loading:{style:{}},results:{}}},
      postJson: async (url, body) => {
        assert.equal(url,'/api/ai-refine-v2/recover/paid-original');
        assert.deepEqual(JSON.parse(JSON.stringify(body)),{});
        posts++;
        return {status:'running_recovery'};
      },
      persistAiRefineTask: value => value,
      pollAiRefineTask: async record => {assert.equal(record.task_id,'paid-original');assert.equal(accepted,true);polls++},
      handleAiRefineRunError: error => {throw error},
    };
    vm.createContext(context);
    vm.runInContext(SOURCE_RUN,context);
    await context.runAiHtmlV2({resumeTask:{task_id:'paid-original'},recoverOriginal:true});
    assert.equal(confirmations,0);
    assert.equal(prepared,Number(accepted));
    assert.equal(posts,Number(accepted));
    assert.equal(polls,Number(accepted));
  }
})().catch(error=>{console.error(error);process.exitCode=1});
'''
    completed = subprocess.run(['node', '-'], input='const SOURCE='+json.dumps(poll)+';\nconst SOURCE_RUN='+json.dumps(run)+';\n'+script,
                               text=True, capture_output=True, timeout=20)
    assert completed.returncode == 0, completed.stdout + completed.stderr


def test_unknown_archive_preserves_new_inputs_and_survives_process_and_port_change(tmp_path):
    code = r'''
import hashlib
import json
import os
import shutil
import threading
from pathlib import Path
from urllib.parse import urlsplit
from PIL import Image
from playwright.sync_api import sync_playwright, expect
from werkzeug.serving import make_server
import desktop_entry

os.environ["DEEPSEEK_API_KEY"] = "test-only"
os.environ["REFINE_API_KEY"] = "test-only"
os.environ["REFINE_API_BASE_URL"] = "https://provider.invalid/v1"
root = Path(os.environ["TEST_DATA_DIR"])
config = desktop_entry.DesktopConfig(host="127.0.0.1", port=0, data_dir=root,
    bootstrap_token="bootstrap-" + "a" * 48, control_token="control-" + "b" * 48)
app, _ = desktop_entry.create_desktop_application(config, shutdown_callback=lambda: None)
# This harness visits the workbench directly rather than Electron's file:// iframe.
app.config.update(SESSION_COOKIE_SECURE=False, SESSION_COOKIE_SAMESITE="Lax",
                  SESSION_COOKIE_PARTITIONED=False)
client = app.test_client()
client.get("/desktop/bootstrap", query_string={"token": config.bootstrap_token})
from ai_refine_v2 import pipeline_runner
from app import User
with app.app_context():
    uid = User.query.filter_by(username="xiaoxi-desktop").one().id
task_id = "old-unknown"
task_dir = pipeline_runner._OUTPUT_BASE / task_id
ledger = root / "database" / "desktop-ai-refine-ledger.json"
phase = os.environ["TEST_PHASE"]
if phase == "archive":
    task_dir.mkdir(parents=True, exist_ok=True)
    source = os.environ.get("REFINE_REPRO_TASK_DIR")
    if source:
        for name in ("_input.json", "_recovery.json", "_costs.json"):
            shutil.copyfile(Path(source) / name, task_dir / name)
    else:
        (task_dir / "_input.json").write_text(json.dumps({"user_id": uid,
            "product_title": "旧产品", "product_text": "旧资料"}), encoding="utf-8")
        (task_dir / "_recovery.json").write_text(json.dumps({"user_id": uid,
            "status": "outcome_unknown", "error": "提交响应不明且没有 provider_task_id",
            "blocks": [], "planned_count": 13}), encoding="utf-8")
        (task_dir / "_costs.json").write_text(json.dumps({"operations": {
            "image:1": {"status": "outcome_unknown", "reserved_cny": 0.14}}}), encoding="utf-8")
    ledger.write_text(json.dumps({"state": "outcome_unknown", "task_id": task_id}), encoding="utf-8")
history_dir = pipeline_runner._OUTPUT_BASE / "v2_1700000000000_abcd"
history_dir.mkdir(exist_ok=True)
Image.effect_noise((420, 420), 80).convert("RGB").save(history_dir / "assembled.png")
(history_dir / "_summary.json").write_text(json.dumps({"user_id": uid, "product": "历史样品",
    "terminal_status": "success", "assembled_url": "/saved.png", "blocks": [
        {"block_id": "detail", "success": True, "image_url": "/saved.png"}]}), encoding="utf-8")
before = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in task_dir.iterdir()}
starts = []
pipeline_runner._apply_safety_valve = lambda a, b: (a, b)
pipeline_runner._detect_mode = lambda a, b: "real"
pipeline_runner.start_task = lambda **kwargs: starts.append(kwargs) or f"new-confirmed-task-{phase}"
original_status = pipeline_runner.get_task_status
pipeline_runner.get_task_status = lambda tid: ({"task_id": tid, "user_id": uid,
    "status": "failed", "error": "test stops before any provider call"}
    if tid.startswith("new-confirmed-task") else original_status(tid))
server = make_server("127.0.0.1", 0, app, threaded=True)
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
origin = f"http://127.0.0.1:{server.server_port}"
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get("XIAOXI_PRODUCT_DETAIL_BROWSER_PATH") or None)
    context = browser.new_context(viewport={"width": 1400, "height": 1000})
    cookie_name = app.config["SESSION_COOKIE_NAME"]
    context.add_cookies([{"name": cookie_name, "value": client.get_cookie(cookie_name).value,
                         "url": origin}])
    context.route("**/*", lambda route: route.continue_() if
        urlsplit(route.request.url).hostname in ("127.0.0.1", "localhost") else route.abort())
    if phase == "restart":
        context.add_init_script("localStorage.setItem('xiaoxi.ai-refine-v2.active-task.v1', "
            "JSON.stringify({task_id:'old-unknown',status:'outcome_unknown'}));")
    page = context.new_page()
    writes = []
    def observe_write(req):
        if req.method in ("GET", "HEAD", "OPTIONS"):
            return
        route = urlsplit(req.url).path
        if route == "/api/ai-refine-v2/recover/" + task_id and req.post_data_json == {"query_only": True}:
            return
        writes.append((req.method, route))
    page.on("request", observe_write)
    purchase_requests = []
    page.on("request", lambda req: purchase_requests.append(req.url) if req.method == "POST"
            and urlsplit(req.url).path == "/api/ai-refine-v2/execute" else None)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    if phase == "archive":
        # The page can report idle before its asynchronous startup resumes the old task.
        with page.expect_response(f"{origin}/api/ai-refine-v2/status/{task_id}") as resumed:
            page.goto(origin + "/")
        assert resumed.value.ok
    else:
        page.goto(origin + "/")
    # An unknown earlier task never asks the customer to unblock anything.
    if phase == "restart":
        assert "new-confirmed-task" not in page.locator("#ai_img_results").inner_text()
        assert page.evaluate("loadPersistedAiRefineTask()") is None
    assert not page.get_by_role("button", name="核对后归档并解除阻塞").count()
    page.wait_for_function("!aiRefineBusy", timeout=45000)
    page.locator(".workspace-menu summary").click()
    page.get_by_text("我做过的详情图", exact=True).click()
    row = page.locator("[data-history-open]").first
    with page.expect_response(lambda r: r.url.endswith("/status/" + history_dir.name)) as hist:
        row.click()
    assert hist.value.ok
    expect(page.locator("#detail_history_overlay")).to_be_hidden()
    page.get_by_role("button", name="选择模板").click()
    # Grid animation and thumbnail loading can both move the click target.
    page.locator(".workspace").evaluate("""async el => {
        await Promise.allSettled([
            ...el.getAnimations().map(animation => animation.finished),
            ...Array.from(el.querySelectorAll('#theme_grid img'), img => img.decode())
        ]);
    }""")
    theme_card = page.locator(".theme-card").last
    theme_id = theme_card.get_attribute("data-theme-id")
    theme_card.click()
    expect(page.locator(".theme-card.selected")).to_have_attribute("data-theme-id", theme_id)
    page.get_by_role("button", name="编辑资料").click()
    assert writes == [] and starts == [], (writes, starts)
    page.locator("#product_title_input").fill("全新产品")
    page.locator("#text_input").fill("全新产品资料，清洁宽度500mm")
    image = root / "new-product.png"
    Image.new("RGB", (40, 40), "green").save(image)
    page.locator('#upload_product input[type="file"]').set_input_files(str(image))
    page.wait_for_function("productImageUrl !== ''")
    image_url = page.evaluate("productImageUrl")
    page.locator("#btn_ai_html_v2").click()
    assert not starts, "Opening or restoring the workspace must not start a purchase"
    with page.expect_response(lambda response: response.url.endswith("/api/ai-refine-v2/execute")) as submitted:
        page.get_by_role("button", name="开始生成", exact=True).click()
    assert submitted.value.ok, submitted.value.text()
    # The customer's click starts the new task straight away, in both phases.
    expect(page.locator("#ai_img_results [data-ai-refine-retry]")).to_be_visible(timeout=30000)
    assert len(purchase_requests) == len(starts) == 1, (phase, purchase_requests, starts, errors)
    assert starts[0]["product_title"] == "全新产品"
    assert starts[0]["product_text"] == "全新产品资料，清洁宽度500mm"
    assert page.evaluate("productImageUrl") == image_url
    assert not errors, errors
    if phase == "restart":
        from ai_refine_v2 import pricing
        from ai_refine_v2.tests.test_pricing_boundary import quote
        import app as application
        application._get_gpt_image_key = lambda user: ("fixture", "test")
        original = history_dir.name
        (history_dir / "_summary.json").unlink()
        (history_dir / "assembled.png").unlink()
        pipeline_runner._atomic_write_json(history_dir / "_input.json", {"user_id": uid, "schema_mode": "v2"})
        pipeline_runner._TASKS[original] = pipeline_runner.TaskState(task_id=original, user_id=uid, mode="real")
        checkpoint = pipeline_runner._make_provider_checkpoint(history_dir, [{"block_id": "hero", "is_hero": True}], 1, schema_mode="v2")
        journal = pricing.CostJournal(history_dir)
        journal.set_plan(quote(), 1)
        paid, downloads = [], []
        url = "https://fixture.invalid/paid.png"
        def generate(*args, lifecycle_callback, **kwargs):
            paid.append("original")
            lifecycle_callback({"event": "submitted", "provider_task_id": "original"})
            return url
        journal.image_call(quote(), generate, block_id="hero", lifecycle_callback=lambda event: checkpoint("hero", event))
        def download(result_url, destination, **kwargs):
            downloads.append(result_url)
            if len(downloads) == 1:
                raise OSError("fixture disconnected")
            Image.effect_noise((600, 800), 40).convert("RGB").save(destination)
            return "system"
        pipeline_runner._download_image = download
        def assemble(directory, blocks):
            Image.effect_noise((600, 800), 40).convert("RGB").save(directory / "assembled.png")
            return "/static/assembled.png"
        pipeline_runner._run_assembler_v2 = assemble
        pipeline_runner._TASKS.pop(original, None)
        assert pipeline_runner._recover_task(original, "fixture")["status"] == "recovery_required"
        pipeline_runner._TASKS.pop(original, None)
        ledger.write_text(json.dumps({"state": "recovery_required", "task_id": original}), encoding="utf-8")
        assert page.evaluate("id => openDetailHistoryTask({task_id:id})", original)
        with page.expect_response(lambda r: r.url.endswith("/recover/" + original) and r.request.method == "POST") as recovery:
            page.locator("#ai_img_results [data-ai-refine-retry]").click()
        assert recovery.value.ok, recovery.value.text()
        page.wait_for_function("!aiRefineBusy", timeout=30000)
        assert original_status(original)["status"] == "success"
        assert downloads == [url, url] and paid == ["original"] and len(starts) == 1
    browser.close()
server.shutdown()
assert before == {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in task_dir.iterdir()}
archive = json.loads(ledger.with_name("desktop-ai-refine-archive.json").read_text(encoding="utf-8"))
assert archive[task_id]["state"] == "outcome_unknown"
print(json.dumps({"phase": phase, "port": server.server_port, "starts": len(starts)}))
'''
    results = []
    for phase in ("archive", "restart"):
        completed = subprocess.run(
            [sys.executable, "-c", code], cwd=APP_ROOT,
            env={**os.environ, "TEST_DATA_DIR": str(tmp_path), "TEST_PHASE": phase,
                 "PYTHONUTF8": "1", "PYTHONDONTWRITEBYTECODE": "1"},
            capture_output=True, text=True, encoding="utf-8", timeout=90,
        )
        assert completed.returncode == 0, completed.stderr
        results.append(json.loads(completed.stdout.strip().splitlines()[-1]))
    assert results[0]["starts"] == 1 and results[1]["starts"] == 1
    assert results[0]["port"] != results[1]["port"]


def test_paid_ai_ledger_is_fail_closed_atomic_and_preserves_poll_shape(tmp_path):
    data_dir = tmp_path / "desktop-paid-ai"
    code = r'''
import json
import os
import re
import threading
from pathlib import Path

import desktop_entry

os.environ["DEEPSEEK_API_KEY"] = "test-deepseek-key"
os.environ["REFINE_API_KEY"] = "test-apimart-key"
os.environ["REFINE_API_BASE_URL"] = "https://provider.invalid/v1"
config = desktop_entry.DesktopConfig(
    host="127.0.0.1",
    port=0,
    data_dir=Path(os.environ["TEST_DATA_DIR"]),
    bootstrap_token="bootstrap-" + "a" * 48,
    control_token="control-" + "b" * 48,
)
flask_app, _ = desktop_entry.create_desktop_application(
    config,
    shutdown_callback=lambda: None,
)
flask_app.config["PROPAGATE_EXCEPTIONS"] = False
bootstrap_client = flask_app.test_client()
bootstrap = bootstrap_client.get(
    "/desktop/bootstrap",
    query_string={"token": config.bootstrap_token},
)
assert bootstrap.status_code == 302

app_module = __import__("app")
with flask_app.app_context():
    user = app_module.User.query.filter_by(username="xiaoxi-desktop").one()
    user_id = user.id


def authenticated_client():
    client = flask_app.test_client()
    with client.session_transaction() as session:
        session["_user_id"] = str(user_id)
        session["_fresh"] = True
    body = client.get("/").data
    match = re.search(rb'<meta name="csrf-token" content="([^"]+)"', body)
    assert match is not None
    return client, match.group(1).decode("utf-8")


def post(client, token, path, payload):
    return client.post(
        path,
        json=payload,
        headers={"X-CSRFToken": token},
    )


client_one, csrf_one = authenticated_client()
client_two, csrf_two = authenticated_client()
ledger_path = config.data_dir / "database" / "desktop-ai-refine-ledger.json"
from ai_refine_v2 import pipeline_runner

start_calls = []
pipeline_runner.start_task = lambda **kwargs: start_calls.append(kwargs) or "must-not-start"
pipeline_runner._apply_safety_valve = lambda deepseek, image: (deepseek, image)
pipeline_runner._detect_mode = lambda deepseek, image: "real"
payload = {
    "product_text": "测试商品参数",
    "product_image_url": "https://example.invalid/product.png",
    "product_title": "测试商品",
    "schema_mode": "v2",
}

# An unreadable record never stops a customer who asks for new pictures.
ledger_path.parent.mkdir(parents=True, exist_ok=True)
ledger_path.write_text("{broken", encoding="utf-8")
corrupt = post(client_one, csrf_one, "/api/ai-refine-v2/execute", payload)
assert corrupt.status_code == 200, corrupt.data
assert len(start_calls) == 1
ledger_path.unlink()
start_calls.clear()

payload_one = dict(payload)
payload_two = dict(payload)

# The check + pending write is atomic: while request one is admitted, request two is blocked.
entered = threading.Event()
release = threading.Event()

def slow_start(**kwargs):
    start_calls.append(kwargs)
    entered.set()
    assert release.wait(5)
    return "task-atomic-1"

pipeline_runner.start_task = slow_start
first_result = {}

def run_first():
    first_result["response"] = post(
        client_one, csrf_one, "/api/ai-refine-v2/execute", payload_one
    )

thread = threading.Thread(target=run_first)
thread.start()
assert entered.wait(5)
second = post(client_two, csrf_two, "/api/ai-refine-v2/execute", payload_two)
assert second.status_code == 409, second.data
assert second.get_json()["code"] == "DESKTOP_AI_REFINE_STARTING"
release.set()
thread.join(5)
assert not thread.is_alive()
first = first_result["response"]
assert first.status_code == 200, first.data
assert first.get_json()["task_id"] == "task-atomic-1"
assert len(start_calls) == 1

# Poll responses keep task_id/status at the top level and terminal status closes the ledger.
def running_state(task_id):
    return {
        "task_id": task_id,
        "user_id": user_id,
        "status": "running_generator",
        "progress_pct": 50,
    }

pipeline_runner.get_task_status = running_state
poll = client_one.get("/api/ai-refine-v2/status/task-atomic-1")
assert poll.status_code == 200, poll.data
assert poll.get_json()["task_id"] == "task-atomic-1"
assert poll.get_json()["status"] == "running_generator"

pipeline_runner.get_task_status = lambda task_id: {
    "task_id": task_id,
    "user_id": user_id,
    "status": "outcome_unknown",
    "progress_pct": 50,
    "error": "provider outcome unknown",
}
unknown_poll = client_one.get("/api/ai-refine-v2/status/task-atomic-1")
assert unknown_poll.status_code == 200, unknown_poll.data
assert unknown_poll.get_json()["task_id"] == "task-atomic-1"
assert unknown_poll.get_json()["status"] == "outcome_unknown"
assert json.loads(ledger_path.read_text(encoding="utf-8"))["state"] == "outcome_unknown"

# If the sidecar loses task files after recording this exact unknown task, status
# must enter the existing manual APIMart verification flow. A different/missing
# task remains an ordinary 404 and can never unlock the ledger.
pipeline_runner.get_task_status = lambda task_id: None
lost_unknown = client_one.get("/api/ai-refine-v2/status/task-atomic-1")
assert lost_unknown.status_code == 409, lost_unknown.data
assert lost_unknown.get_json()["code"] == "DESKTOP_AI_REFINE_OUTCOME_UNKNOWN"
assert lost_unknown.get_json()["task_id"] == "task-atomic-1"
ordinary_missing = client_one.get("/api/ai-refine-v2/status/task-not-in-ledger")
assert ordinary_missing.status_code == 404, ordinary_missing.data
assert ordinary_missing.get_json().get("code") != "DESKTOP_AI_REFINE_OUTCOME_UNKNOWN"
stale_resolve = post(client_one, csrf_one, "/desktop/ai-refine-v2/resolve-unknown",
                     {"confirm_new_task": True, "task_id": "different-old-task"})
assert stale_resolve.status_code == 409
resolved_again = post(
    client_one,
    csrf_one,
    "/desktop/ai-refine-v2/resolve-unknown",
    {"confirm_new_task": True, "task_id": "task-atomic-1"},
)
assert resolved_again.status_code == 200, resolved_again.data
archive_path = ledger_path.with_name("desktop-ai-refine-archive.json")
archive = json.loads(archive_path.read_text(encoding="utf-8"))
assert archive["task-atomic-1"]["state"] == "outcome_unknown"
assert len(start_calls) == 1  # Archiving never starts a paid request.
pipeline_runner.get_task_status = lambda task_id: {"task_id": task_id,
    "user_id": user_id, "status": "outcome_unknown"}
archived_poll = client_one.get("/api/ai-refine-v2/status/task-atomic-1")
assert archived_poll.get_json()["archived"] is True
assert json.loads(ledger_path.read_text(encoding="utf-8"))["state"] == "resolved_unknown"
archived_recover = post(client_one, csrf_one, "/api/ai-refine-v2/recover/task-atomic-1", {})
assert archived_recover.status_code == 409
pipeline_runner.get_task_status = lambda task_id: None
resolved_missing = client_one.get("/api/ai-refine-v2/status/task-atomic-1")
assert resolved_missing.status_code == 404, resolved_missing.data
assert resolved_missing.get_json().get("code") != "DESKTOP_AI_REFINE_OUTCOME_UNKNOWN"

pipeline_runner.start_task = lambda **kwargs: start_calls.append(kwargs) or "task-direct-2"
direct_after_resolve = post(
    client_one, csrf_one, "/api/ai-refine-v2/execute", payload
)
assert direct_after_resolve.status_code == 200, direct_after_resolve.data
assert direct_after_resolve.get_json()["task_id"] == "task-direct-2"
assert len(start_calls) == 2

pipeline_runner.get_task_status = lambda task_id: {
    "task_id": task_id,
    "user_id": user_id,
    "status": "failed",
    "progress_pct": 100,
    "error": "synthetic completed failure",
}
closed = client_one.get("/api/ai-refine-v2/status/task-direct-2")
assert closed.status_code == 200, closed.data
assert closed.get_json()["status"] == "failed"
assert json.loads(archive_path.read_text(encoding="utf-8"))["task-direct-2"]["state"] == "failed"

# Partial success is terminal: it closes pending so a later confirmed job is admissible.
pipeline_runner.start_task = lambda **kwargs: start_calls.append(kwargs) or "task-partial-3"
partial_started = post(client_one, csrf_one, "/api/ai-refine-v2/execute", payload)
assert partial_started.status_code == 200, partial_started.data
pipeline_runner.get_task_status = lambda task_id: {
    "task_id": task_id,
    "user_id": user_id,
    "status": "partial_success",
    "progress_pct": 100,
    "planned_count": 10,
    "success_count": 8,
    "failed_count": 2,
    "assembled_url": f"/static/ai_refine_v2/{task_id}/assembled.png",
}
partial_poll = client_one.get("/api/ai-refine-v2/status/task-partial-3")
assert partial_poll.status_code == 200, partial_poll.data
assert partial_poll.get_json()["status"] == "partial_success"
assert json.loads(ledger_path.read_text(encoding="utf-8"))["state"] == "partial_success"

# A server failure after admission is outcome_unknown, never safe-to-retry.
server_calls = []
def crash_after_admission(**kwargs):
    server_calls.append(kwargs)
    raise RuntimeError("synthetic post-admission failure")

pipeline_runner.start_task = crash_after_admission
failed = post(client_one, csrf_one, "/api/ai-refine-v2/execute", payload)
assert failed.status_code == 500, failed.data
ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
assert ledger["state"] == "outcome_unknown"
assert ledger["reason"] == "server_error_after_admission"
assert len(server_calls) == 1

resolved_after_crash = post(
    client_one,
    csrf_one,
    "/desktop/ai-refine-v2/resolve-unknown",
    {"confirm_new_task": True},
)
assert resolved_after_crash.status_code == 200, resolved_after_crash.data
pipeline_runner.start_task = lambda **kwargs: start_calls.append(kwargs) or "task-recovery-4"
recovery_started = post(client_one, csrf_one, "/api/ai-refine-v2/execute", payload)
assert recovery_started.status_code == 200, recovery_started.data
pipeline_runner.get_task_status = lambda task_id: {
    "task_id": task_id,
    "user_id": user_id,
    "status": "recovery_required",
    "progress_pct": 90,
    "planned_count": 10,
    "success_count": 8,
    "failed_count": 2,
    "error": "synthetic local assembly failure",
    "raw_urls": ["https://provider.invalid/result-1.png"],
}
recovery_poll = client_one.get("/api/ai-refine-v2/status/task-recovery-4")
assert recovery_poll.status_code == 200, recovery_poll.data
assert recovery_poll.get_json()["status"] == "recovery_required"
assert len(start_calls) == 4

# A preserved unpriced plan resumes through its recovery endpoint.
# Once resumed, update quiescence sees it busy.
current_pricing_state = {"task_id": "task-recovery-4", "user_id": user_id,
                         "status": "pricing_required", "error": "quote unavailable"}
pipeline_runner.get_task_status = lambda task_id: dict(current_pricing_state)
pricing_poll = client_one.get("/api/ai-refine-v2/status/task-recovery-4")
assert pricing_poll.status_code == 200 and pricing_poll.get_json()["status"] == "pricing_required"
assert len(start_calls) == 4
resumes = []
def resume_pricing(task_id, image_key, planner_key):
    resumes.append(task_id)
    current_pricing_state["status"] = "running_generator"
    return dict(current_pricing_state)
pipeline_runner.start_task_recovery = resume_pricing
continued = post(client_one, csrf_one, "/api/ai-refine-v2/recover/task-recovery-4", {})
assert continued.status_code == 202 and resumes == ["task-recovery-4"]
updating = client_one.post("/internal/update-state", json={"hold": False},
                          headers={"x-xiaoxi-control-token": config.control_token})
assert updating.status_code == 200 and updating.get_json()["busy"] is True
activity = client_one.get("/internal/refine-activity", headers={"x-xiaoxi-control-token": config.control_token})
assert activity.status_code == 200 and activity.get_json()["task"]["status"] == "running_generator"
assert activity.get_json()["state"] == "running_generator"
ledger_before_poll = ledger_path.read_bytes()
client_one.get("/internal/refine-activity", headers={"x-xiaoxi-control-token": config.control_token})
assert ledger_path.read_bytes() == ledger_before_poll
assert client_one.get("/internal/refine-activity").status_code == 403

# Recovery 202 takes ownership before a new paid execute can be admitted.
archive = json.loads(archive_path.read_text(encoding="utf-8"))
archive["reopened-plan"] = {"state": "failed", "saved_plan_reopened_at": 1}
archive_path.write_text(json.dumps(archive), encoding="utf-8")
ledger_path.write_text(json.dumps({"task_id": "reopened-plan", "state": "failed", "user_id": user_id}), encoding="utf-8")
pipeline_runner.get_task_status = lambda task_id: {"task_id": task_id, "user_id": user_id, "status": "failed"}
def resume(task_id, *args):
    pipeline_runner.get_task_status = lambda tid: {"task_id": tid, "user_id": user_id, "status": "running_recovery"}
    return {"task_id": task_id, "status": "running_recovery"}
pipeline_runner.start_task_recovery = resume
# Pause a poll after its failed snapshot is captured but before the desktop
# ledger hook. Recovery completes admission while that response is in flight.
stale_captured = threading.Event()
release_stale = threading.Event()
def hold_stale_poll(response):
    from flask import request
    if request.path == "/api/ai-refine-v2/status/reopened-plan":
        stale_captured.set()
        assert release_stale.wait(5)
    return response
flask_app.after_request_funcs[None].append(hold_stale_poll)
stale_result = {}
stale_thread = threading.Thread(target=lambda: stale_result.update(
    response=client_two.get("/api/ai-refine-v2/status/reopened-plan")))
stale_thread.start()
assert stale_captured.wait(5)
resumed = post(client_one, csrf_one, "/api/ai-refine-v2/recover/reopened-plan", {})
assert resumed.status_code == 202, resumed.data
release_stale.set()
stale_thread.join(5)
assert not stale_thread.is_alive()
assert stale_result["response"].get_json()["status"] == "failed"
flask_app.after_request_funcs[None].remove(hold_stale_poll)
assert json.loads(ledger_path.read_text(encoding="utf-8"))["state"] == "pending"
# Explicit resolution must rearchive a formerly reopened task.
pipeline_runner.get_task_status = lambda tid: {"task_id": tid, "user_id": user_id, "status": "outcome_unknown"}
client_one.get("/api/ai-refine-v2/status/reopened-plan")
resolved = post(client_one, csrf_one, "/desktop/ai-refine-v2/resolve-unknown", {"confirm_new_task": True, "task_id": "reopened-plan"})
assert resolved.status_code == 200, resolved.data
assert post(client_one, csrf_one, "/api/ai-refine-v2/recover/reopened-plan", {}).status_code == 409

# An admitted recovery that raises retains unknown outcome and releases its
# lock, so a different request thread can complete and refuse another order.
ledger_path.write_text(json.dumps({"task_id": "recovery-crash", "state": "recovery_required",
                                  "user_id": user_id}), encoding="utf-8")
crash_state = {"task_id": "recovery-crash", "user_id": user_id, "status": "recovery_required"}
pipeline_runner.get_task_status = lambda tid: dict(crash_state)
def crash_recovery(*args):
    crash_state["status"] = "outcome_unknown"
    raise OSError("synthetic admitted recovery failure")
pipeline_runner.start_task_recovery = crash_recovery
crashed = post(client_one, csrf_one, "/api/ai-refine-v2/recover/recovery-crash", {})
assert crashed.status_code == 500, crashed.data
crash_ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
assert crash_ledger["task_id"] == "recovery-crash" and crash_ledger["state"] == "outcome_unknown"
blocked_result = {}
following = threading.Thread(target=lambda: blocked_result.update(
    response=post(client_two, csrf_two, "/api/ai-refine-v2/execute", payload)), daemon=True)
following.start()
following.join(5)
assert not following.is_alive(), "recovery teardown leaked admission lock"
# The customer's new request starts; the unknown task stays on record.
assert blocked_result["response"].status_code == 200, blocked_result["response"].data
assert len(start_calls) == 5
assert "recovery-crash" in json.loads(archive_path.read_text(encoding="utf-8"))

print(json.dumps({
    "corrupt": corrupt.status_code,
    "concurrent": second.status_code,
    "direct_after_resolve": direct_after_resolve.status_code,
    "poll_task_id": poll.get_json()["task_id"],
    "poll_status": poll.get_json()["status"],
    "lost_unknown": lost_unknown.status_code,
    "ordinary_missing": ordinary_missing.status_code,
    "partial_status": partial_poll.get_json()["status"],
    "partial_ledger": "partial_success",
    "post_admission": failed.status_code,
    "recovery_status": recovery_poll.get_json()["status"],
}))
'''
    env = os.environ.copy()
    env.update(
        {
            "TEST_DATA_DIR": str(data_dir),
            "PYTHONUTF8": "1",
            "PYTHONDONTWRITEBYTECODE": "1",
            "HTTP_PROXY": "",
            "HTTPS_PROXY": "",
            "ALL_PROXY": "",
            "http_proxy": "",
            "https_proxy": "",
            "all_proxy": "",
            "NO_PROXY": "127.0.0.1,localhost",
            "no_proxy": "127.0.0.1,localhost",
        }
    )
    completed = subprocess.run(
        [sys.executable, "-c", code],
        cwd=APP_ROOT,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=60,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr
    result = json.loads(completed.stdout.strip().splitlines()[-1])
    assert result == {
        "corrupt": 200,
        "concurrent": 409,
        "direct_after_resolve": 200,
        "poll_task_id": "task-atomic-1",
        "poll_status": "running_generator",
        "lost_unknown": 409,
        "ordinary_missing": 404,
        "partial_status": "partial_success",
        "partial_ledger": "partial_success",
        "post_admission": 500,
        "recovery_status": "recovery_required",
    }

def test_startup_reopens_only_current_replayable_auto_archived_plan(tmp_path):
    code = r'''
import json, os
from pathlib import Path
from unittest.mock import patch
import desktop_entry
from ai_refine_v2 import pipeline_runner
root = Path(os.environ['TEST_DATA_DIR'])
state = os.environ['TEST_LEDGER_STATE']
config = desktop_entry.DesktopConfig(host='127.0.0.1', port=0, data_dir=root,
    bootstrap_token='a'*48, control_token='b'*48)
db=root/'database'; db.mkdir(parents=True)
ledger={'task_id':'saved-plan','state':state,'user_id':1}
(db/'desktop-ai-refine-ledger.json').write_text(json.dumps(ledger),encoding='utf8')
archive={ 'saved-plan':{**ledger,'archived_at':1} }
(db/'desktop-ai-refine-archive.json').write_text(json.dumps(archive),encoding='utf8')
status={'status':'failed','task_id':'saved-plan','user_id':1,
        'can_replay_planner':os.environ['TEST_REPLAY']=='1'}
with patch.object(pipeline_runner,'get_task_status',return_value=status):
    app,_=desktop_entry.create_desktop_application(config,shutdown_callback=lambda:None)
    active=app.config['DESKTOP_AI_REFINE_ARCHIVED_TASKS']()
raw=json.loads((db/'desktop-ai-refine-archive.json').read_text(encoding='utf8'))
expected=state=='failed' and status['can_replay_planner']
assert ('saved-plan' not in active)==expected
assert raw['saved-plan']['archived_at']==1
assert bool(raw['saved-plan'].get('saved_plan_reopened_at'))==expected
print('archive recovery passed')
'''
    for state, replay in [('failed', '1'), ('failed', '0'), ('resolved_unknown', '1')]:
        env = {**os.environ, 'FLASK_ENV': 'development', 'PYTHONUTF8': '1',
               'TEST_DATA_DIR': str(tmp_path / (state + replay)),
               'TEST_LEDGER_STATE': state, 'TEST_REPLAY': replay}
        result = subprocess.run([sys.executable, '-c', code], cwd=APP_ROOT, env=env,
                                capture_output=True, text=True, encoding='utf8', timeout=30)
        assert result.returncode == 0, result.stderr
