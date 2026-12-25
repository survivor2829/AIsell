// Pulls failure capsules, their screenshots, feedback and report issues from
// the maintenance server to this computer, clusters them by root cause and
// writes a report. Usage: npm.cmd run issues:pull [-- --out <dir>]
// The administrator API listens on the server's loopback only; one SSH session
// runs a small collector there, as feedback-admin.cjs does for single requests.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { fingerprints, fingerprintLines, wechatByInstall, population } = require("./issue-fingerprint.cjs");
const { FEATURE_MODULES } = require("../src/main/feature-outcome.cjs");

const DEFAULT_OUT = process.env.XIAOXI_FIELD_REPORTS || "D:/OpenAI/field-reports";
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const EVIDENCE = /^[a-f0-9]{32}$/;

// Runs on the server with python3. Reads {known: {capsuleId: updatedAt}} on stdin.
const COLLECTOR = String.raw`
import base64, json, sys, urllib.error, urllib.request
BASE = "http://127.0.0.1:8081"
local = urllib.request.build_opener(urllib.request.ProxyHandler({}))
def get(route, raw=False):
    request = urllib.request.Request(BASE + route, headers={"Host": "127.0.0.1:8081"})
    with local.open(request, timeout=20) as response:
        data = response.read()
    return data if raw else json.loads(data)
request = json.loads(sys.stdin.read() or "{}")
known = request.get("known", {})
# Ticket-only mode is an early return. It never requests attachments, images,
# feedback, nicknames, gateway data or the full overview.
if request.get("ticketsOnly"):
    devices, documents = {}, {}
    def pick(row, keys):
        return {k:row[k] for k in keys.split() if k in row} if isinstance(row, dict) else {}
    def window(row):
        return pick(row, "foreground_process foreground_class foreground_external hit_process hit_class hit_external search_mode input_phase phase")
    def facts(row):
        if not isinstance(row, dict):
            return {}
        fields = pick(row, "stage failure_stage step_code phase reason_code primary_reason reason blocked_reason error_code rule_id search_rule_kind scenario run seq part_kind send_attempted real_send_status send_result outcome wechat_version")
        fields.update(window(row))
        for field in ("safety_diagnostics", "send_diagnostics"):
            if field in row:
                fields[field] = window(row[field])
        obs = row.get("observation")
        if isinstance(obs, dict):
            proof = pick(obs, "schema operation kind status stage last_success pending_stage reason elapsed_ms attempt_count main_status automation_status wechat_status receipt attempted pause_requested pause_ms click_ms late_action timed_out late_return")
            proof.update(window(obs))
            if obs.get("deadline"):
                proof["deadline"] = pick(obs["deadline"], "stage last_success main_status automation_status wechat_status ms")
            proof["timeline"] = [pick(t, "stage event ms receipt") for t in (obs.get("timeline") or [])[-16:]]
            fields["observation"] = proof
        return fields
    offset = 0
    while True:
        page = get(f"/api/capsules?offset={offset}")
        for item in page["items"]:
            if item.get("updatedAt", 0) < request["since"] or item["id"] in documents:
                continue
            detail = get(f"/api/capsules/{item['id']}")
            c = detail["capsule"]
            meta = pick(c, "module code phase createdAt lastSeenAt occurrences")
            meta["id"] = str(len(documents)+1)
            meta["details"] = facts(c.get("details"))
            env = c.get("environment") or {}
            meta["environment"] = {"version":env.get("version"), "displays":[pick(d,"scale") for d in (env.get("displays") or [])[:1]]}
            latest = c.get("latest") or {}
            meta["latest"] = {**pick(latest,"at appVersion"), "details":facts(latest.get("details"))}
            client = pick(item, "version channel")
            client["installId"] = devices.setdefault(item["installId"], str(len(devices)+1))
            documents[item["id"]] = {"client":client, "capsule":meta, "updatedAt":item["updatedAt"]}
        offset += len(page["items"])
        if not page["items"] or offset >= page["total"]:
            break
    rows = get("/api/health").get("scenarioHealth") or []
    health = [{**pick(row, "channel version module scenario batches"), "installId":devices[row["installId"]]}
              for row in rows if row.get("installId") in devices]
    sys.stdout.write(json.dumps({"capsules":list(documents.values()),"scenarioHealth":health}))
    sys.exit(0)
# Sent line by line, one capsule or picture at a time. Everything used to be collected in memory first: with 1,600 capsules
# that ran the 3.7 GB server out of memory (2026-12-22). The cap stops this script instead of the services beside it.
try:
    import os, resource
    resource.setrlimit(resource.RLIMIT_AS, (400 * 1024 * 1024, 400 * 1024 * 1024))
    os.nice(15)
except ImportError:
    pass
def put(kind, value):
    sys.stdout.write(json.dumps({"k": kind, "v": value}) + "\n")
    sys.stdout.flush()
result = {}
offset = 0
while True:
    page = get(f"/api/capsules?offset={offset}")
    if offset == 0:
        put("groups", page["groups"])
    for item in page["items"]:
        known_attachments = known.get(item["id"] + ":attachments", [])
        latest_frame = item.get("latestCleanupAttachment")
        if (known.get(item["id"]) == item["updatedAt"]
                and len(known_attachments) == item["attachments"]
                and (not latest_frame or latest_frame in known_attachments)
                and set(known.get(item["id"] + ":evidence", [])) == set(item["evidence"])):
            put("capsule", {"id": item["id"], "unchanged": True, "updatedAt": item["updatedAt"]})
            continue
        detail = get(f"/api/capsules/{item['id']}")
        # images and files are filled in on the receiving side from the lines sent before this capsule's own.
        for evidence in detail["evidence"]:
            if known.get(item["id"]) is None or evidence not in known.get(item["id"] + ":evidence", []):
                put("image", [evidence, base64.b64encode(get(f"/api/capsules/{item['id']}/evidence/{evidence}.png", True)).decode()])
        for name in list(detail.get("attachments", [])):
            # flight.json changes when a repeat of the day brings new steps: always fetched again.
            if name == "flight.json" or name not in known_attachments:
                try:
                    put("file", [name, base64.b64encode(get(f"/api/capsules/{item['id']}/attachments/{name}", True)).decode()])
                except urllib.error.HTTPError as error:
                    if error.code != 404:
                        raise
                    detail["attachments"].remove(name)
        put("capsule", detail)
    offset += len(page["items"])
    if not page["items"] or offset >= page["total"]:
        break
offset = 0
while True:
    page = get(f"/api/feedback?offset={offset}")
    for item in page["items"]:
        have = known.get(item["id"] + ":images")
        have = have if isinstance(have, list) else []
        missing = [index for index in item.get("imageFiles") or [] if index not in have]
        if missing:
            item["imageData"] = {str(index): base64.b64encode(get(f"/api/feedback/{item['id']}/images/{index}.jpg", True)).decode()
                                 for index in missing}
        put("feedback", item)
    offset += len(page["items"])
    if not page["items"] or offset >= page["total"] or offset >= 500:
        break
try:
    # Custom nicknames of the computers (user 2026-11-29): the report names computers by them.
    result["nicknames"] = get("/api/nicknames")["items"]
except Exception:
    result["nicknames"] = []
overview = get("/api/overview")
result["issues"], result["versions"] = overview["issues"], overview["versions"]
try:
    health = get("/api/health")
    result["health"] = health["successes"]
    result["cleanupConfirm"] = health.get("cleanupConfirm")
    result["touchSend"] = health.get("touchSend")
    result["scenarioHealth"] = health.get("scenarioHealth")
except Exception:
    result["health"] = []
    result["cleanupConfirm"] = None
    result["touchSend"] = None
    result["scenarioHealth"] = None
try:
    with local.open("http://127.0.0.1:8444/v1/gateway-internal/apimart-route", timeout=5) as response:
        result["apimartRoute"] = json.loads(response.read()).get("apimart_route") or {}
except Exception:
    result["apimartRoute"] = None
try:
    with local.open("http://127.0.0.1:8444/v1/gateway-internal/usage-alerts", timeout=5) as response:
        result["usageAlerts"] = json.loads(response.read()).get("usage_alerts") or []
except Exception:
    result["usageAlerts"] = None
put("rest", result)
put("end", True)
`;

// Puts the collector's lines together again; result() refuses an answer that was cut short.
// When onCapsule / onFeedback are provided, each record is flushed to disk right away so
// multi-week pulls with hundreds of screenshots do not pile up base64 strings in memory.
function collectorReader({ onCapsule, onFeedback } = {}) {
  const result = { capsules: [], groups: [], feedback: [], issues: [], versions: [], health: [] };
  let pending = [], images = {}, files = {}, ended = false;
  const line = (text) => {
    if (!text) return;
    const { k, v } = JSON.parse(text);
    if (k === "image") images[v[0]] = v[1];
    else if (k === "file") files[v[0]] = v[1];
    else if (k === "capsule") {
      const full = v.unchanged ? v : { ...v, images, files };
      images = {}; files = {};
      const kept = onCapsule ? onCapsule(full) : full;
      if (kept) result.capsules.push(kept);
    } else if (k === "feedback") result.feedback.push(onFeedback ? onFeedback(v) : v);
    else if (k === "groups") result.groups = v;
    else if (k === "rest") Object.assign(result, v);
    else if (k === "end") ended = true;
  };
  return {
    push(chunk) {
      let start = 0;
      for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10, start)) {
        line(Buffer.concat([...pending, chunk.subarray(start, at)]).toString("utf8"));
        pending = []; start = at + 1;
      }
      if (start < chunk.length) pending.push(chunk.subarray(start));
    },
    result() {
      if (!ended) throw new Error("collector answer is incomplete");
      return result;
    }
  };
}

function remoteCollect({ host = "115.159.88.100", known = {}, ticketsOnly = false, since = 0, spawnProcess = spawn, onCapsule, onFeedback } = {}) {
  const key = path.join(os.homedir(), ".ssh", "ai-release-server_ed25519");
  const ssh = path.join(process.env.WINDIR || "C:/Windows", "System32", "OpenSSH", "ssh.exe");
  const encoded = Buffer.from(COLLECTOR).toString("base64");
  const command = `python3 -c "import base64;exec(base64.b64decode('${encoded}'))"`;
  return new Promise((resolve, reject) => {
    const child = spawnProcess(ssh, ["-i", key, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
      "-o", "ConnectTimeout=15", `ubuntu@${host}`, command], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const chunks = [], errors = [], reader = collectorReader({ onCapsule, onFeedback });
    let broken = null;
    child.stdout.on("data", chunk => {
      if (ticketsOnly) return chunks.push(chunk);
      try { reader.push(chunk); } catch (error) { broken ||= error; }
    });
    child.stderr.on("data", chunk => errors.push(chunk));
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error(`collector exited ${code}: ${Buffer.concat(errors).toString("utf8").slice(-800)}`));
      if (broken) return reject(broken);
      try { resolve(ticketsOnly ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : reader.result()); } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify(ticketsOnly ? { ticketsOnly, since } : { known }));
  });
}

function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; } }
function compareVersions(a, b) {
  const left = String(a).split(".").map(Number), right = String(b).split(".").map(Number);
  for (let index = 0; index < 3; index += 1) if ((left[index] || 0) !== (right[index] || 0)) return (left[index] || 0) - (right[index] || 0);
  return 0;
}

// The innermost frame of our own code is where a fix usually starts.
function originFrame(traceback = "") {
  const frames = [...String(traceback).matchAll(/File "([^"]+)", line (\d+), in (\S+)/g)]
    .map(match => ({ file: match[1], line: Number(match[2]), function: match[3] }))
    .filter(frame => /content_engine|worker\.py/.test(frame.file));
  const js = [...String(traceback).matchAll(/at (?:(\S+) \()?([^()\s]+\.c?js):(\d+):\d+\)?/g)]
    .map(match => ({ file: match[2], line: Number(match[3]), function: match[1] || "" }))
    .filter(frame => !/node:|node_modules/.test(frame.file));
  const frame = frames.at(-1) || js[0];
  return frame ? { ...frame, file: frame.file.replace(/\\/g, "/").replace(/^.*?((?:content_engine|src\/main|src\/shared|rpa)\/)/, "$1") } : null;
}

function writeCapsuleItem(capsuleDir, state, freshSet, item) {
  if (!item) return null;
  if (item.unchanged) return { id: item.id, unchanged: true, updatedAt: item.updatedAt };
  if (!UUID.test(item.capsule?.id || "")) return null;
  const id = item.capsule.id;
  const folder = path.join(capsuleDir, id);
  fs.mkdirSync(folder, { recursive: true });
  for (const [evidence, data] of Object.entries(item.images || {})) {
    if (EVIDENCE.test(evidence)) fs.writeFileSync(path.join(folder, `${evidence}.png`), Buffer.from(data, "base64"));
  }
  const attachmentDir = path.join(folder, "attachments");
  for (const [name, data] of Object.entries(item.files || {})) {
    if (!/^[a-z0-9][a-z0-9_.-]{0,140}\.(png|jpg|json)$/.test(name)) continue;
    fs.mkdirSync(attachmentDir, { recursive: true });
    fs.writeFileSync(path.join(attachmentDir, name), Buffer.from(data, "base64"));
  }
  const record = { ...item };
  delete record.images;
  delete record.files;
  if (!state.known[id]) freshSet.add(id);
  fs.writeFileSync(path.join(folder, "capsule.json"), JSON.stringify(record, null, 2));
  state.known[id] = item.updatedAt;
  state.known[`${id}:evidence`] = item.evidence;
  state.known[`${id}:attachments`] = item.attachments || [];
  return { id, unchanged: false, updatedAt: item.updatedAt };
}

function writeFeedbackImages(out, state, item) {
  if (!item?.imageData || !UUID.test(item.id || "")) return item;
  const folder = path.join(out, "feedback-images", item.id);
  fs.mkdirSync(folder, { recursive: true });
  for (const [index, data] of Object.entries(item.imageData)) if (/^[0-9]$/.test(index)) fs.writeFileSync(path.join(folder, index + ".jpg"), Buffer.from(data, "base64"));
  state.known[item.id + ":images"] = [...new Set([...(Array.isArray(state.known[item.id + ":images"]) ? state.known[item.id + ":images"] : []),
    ...Object.keys(item.imageData).map(Number)])];
  delete item.imageData;
  return item;
}

function save(out, pulled, streamed = null) {
  const capsuleDir = path.join(out, "capsules");
  fs.mkdirSync(capsuleDir, { recursive: true });
  const state = streamed ? streamed.state : readJson(path.join(out, "state.json"), { known: {} });
  const fresh = streamed ? streamed.freshSet : new Set();
  for (const item of pulled.capsules) {
    if (item?.capsule) writeCapsuleItem(capsuleDir, state, fresh, item);
  }
  const present = new Set(pulled.capsules.map(item => item?.id || item?.capsule?.id).filter(Boolean));
  for (const item of pulled.feedback) writeFeedbackImages(out, state, item);
  fs.writeFileSync(path.join(out, "feedback.json"), JSON.stringify(pulled.feedback, null, 2));
  fs.writeFileSync(path.join(out, "nicknames.json"), JSON.stringify(pulled.nicknames || [], null, 2));
  fs.writeFileSync(path.join(out, "issues.json"), JSON.stringify({ issues: pulled.issues, versions: pulled.versions }, null, 2));
  fs.writeFileSync(path.join(out, "state.json"), JSON.stringify(state, null, 2));
  const capsules = fs.readdirSync(capsuleDir).filter(name => UUID.test(name) && present.has(name))
    .map(name => readJson(path.join(capsuleDir, name, "capsule.json"), null)).filter(Boolean);
  return { capsules, fresh };
}

// Which workflow task kinds show that a failure of this module is gone.
const TASK_KINDS = {
  ...Object.fromEntries(FEATURE_MODULES.map(item => [item.id, [...item.taskKinds]])),
  wechat_adapter: ["touch", "interact", "publish", "cleanup"],
  wechat_workflow: ["touch", "interact", "publish", "cleanup"],
  line_ocr: ["touch", "cleanup", "auto_reply"],
  product_detail_download: ["product_detail"]
};
const FAMILY_BY_MODULE = {
  ...Object.fromEntries(FEATURE_MODULES.map(item => [item.id, item.family])),
  content_engine: "视频制作",
  moments: "朋友圈",
  product_detail_download: "产品详情图",
  social_accounts: "平台账号"
};

// Per computer that hit the failure: a later version that completed the same
// kind of task closes the loop; the failure again on a later version reopens it.
function closure(capsules, health) {
  const first = capsules[0]?.capsule || {};
  const module = first.module;
  const isCleanup = module === "wechat_workflow" && /^contact_cleanup\./.test(String(first.event || first.latest?.event || ""));
  const engineKind = module === "content_engine" ? String(first.where || "").replace(/^task:/, "") : "";
  const kinds = module === "content_engine" ? null : (isCleanup ? ["cleanup"] : TASK_KINDS[module]);
  if (!kinds && module !== "content_engine") return null;
  const sameKind = row => {
    if (module === "content_engine") {
      return row.module === "content_engine" && (!engineKind || /^request:|narrated_production/.test(engineKind) || row.taskKind === engineKind
        || (engineKind === "narrated_production" && row.taskKind === "narrated_batch"));
    }
    if (isCleanup) return ["touch_cleanup", "wechat_workflow"].includes(row.module || "wechat_workflow") && kinds.includes(row.taskKind);
    if (["active_touch", "moments", "wechat_adapter", "wechat_workflow"].includes(module)) {
      return ((row.module || "wechat_workflow") === "wechat_workflow" || row.module === module) && kinds.includes(row.taskKind);
    }
    return row.module === module && kinds.includes(row.taskKind);
  };
  const byInstall = new Map();
  for (const item of capsules) {
    const install = item.client?.installId;
    const versions = byInstall.get(install) || [];
    versions.push(item.client?.version);
    byInstall.set(install, versions);
  }
  const result = { fixed: 0, recurring: 0, waiting: 0 };
  for (const [install, versions] of byInstall) {
    const sorted = versions.filter(Boolean).sort(compareVersions);
    const last = sorted.at(-1);
    if (compareVersions(sorted[0], last) < 0) { result.recurring += 1; continue; }
    const later = health.some(row => row.installId === install && sameKind(row) && compareVersions(row.version, last) > 0);
    result[later ? "fixed" : "waiting"] += 1;
  }
  return result;
}

function cluster(capsules, feedback, fresh = new Set(), health = [], nicknames = []) {
  const nicknameOf = new Map(nicknames.map(item => [item.installId, item.nickname]));
  const latest = capsules.map(item => item.client?.version).filter(Boolean).sort(compareVersions).at(-1) || "";
  const groups = new Map();
  for (const item of capsules) {
    const capsule = item.capsule;
    const key = `${capsule.module}:${capsule.code}`;
    const group = groups.get(key) || { key, module: capsule.module, code: capsule.code, capsules: [], occurrences: 0,
      installs: new Set(), nicknames: new Set(), versions: new Set(), firstSeen: capsule.createdAt, lastSeen: capsule.lastSeenAt, origins: new Map(), messages: new Set(), feedback: [], fresh: 0 };
    group.capsules.push(capsule.id);
    group.occurrences += capsule.occurrences || 1;
    group.installs.add(item.client?.installId);
    if (nicknameOf.get(item.client?.installId)) group.nicknames.add(nicknameOf.get(item.client?.installId));
    group.versions.add(item.client?.version);
    // The version at the latest occurrence too: a computer can change version within the day's capsule.
    if (item.capsule?.latest?.appVersion) group.versions.add(item.capsule.latest.appVersion);
    if (capsule.createdAt < group.firstSeen) group.firstSeen = capsule.createdAt;
    if (capsule.lastSeenAt > group.lastSeen) group.lastSeen = capsule.lastSeenAt;
    const origin = originFrame(capsule.traceback) || (capsule.where ? { file: capsule.where, line: 0, function: "" } : null);
    if (origin) { const label = `${origin.file}${origin.line ? `:${origin.line}` : ""}${origin.function ? ` ${origin.function}` : ""}`; group.origins.set(label, (group.origins.get(label) || 0) + 1); }
    if (capsule.message) group.messages.add(capsule.message.slice(0, 160));
    if (fresh.has(capsule.id)) group.fresh += 1;
    groups.set(key, group);
  }
  for (const entry of feedback) {
    for (const capsuleId of entry.context?.capsules || []) {
      for (const group of groups.values()) if (group.capsules.includes(capsuleId) && !group.feedback.some(item => item.id === entry.id)) {
        group.feedback.push({ id: entry.id, text: entry.text, status: entry.status });
      }
    }
  }
  const members = id => capsules.filter(item => item.capsule.id === id);
  const wechatOf = wechatByInstall(capsules), shares = population(capsules, wechatOf);
  return [...groups.values()].map(group => ({ ...group, closure: closure(group.capsules.flatMap(members), health), installs: group.installs.size, nicknames: [...group.nicknames], versions: [...group.versions].sort(compareVersions),
    fingerprints: fingerprints(group.capsules.flatMap(members), { compareVersions, wechatOf, shares }),
    inLatest: group.versions.has(latest), origins: [...group.origins].sort((a, b) => b[1] - a[1]), messages: [...group.messages] }))
    .sort((a, b) => b.fresh - a.fresh || b.installs - a.installs || b.occurrences - a.occurrences || (b.lastSeen > a.lastSeen ? 1 : -1));
}

// Which success task kinds a failure of a module belongs to.
function familyOf(module, taskKind) {
  if (module === "wechat_workflow") {
    if (taskKind === "interact" || taskKind === "publish") return "朋友圈";
    if (taskKind === "touch") return "精准触达";
    if (taskKind === "cleanup") return "清理无效好友";
    return "微信其他";
  }
  if (Object.hasOwn(FAMILY_BY_MODULE, module)) return FAMILY_BY_MODULE[module];
  return /wechat/.test(module) || module === "line_ocr" ? "微信其他" : "其他";
}

// Per version: successes and failures of each kind of task, and the failure
// codes first seen in that version. The newest version is compared with the
// one before so a regression shows up as a number, to be fixed, not hidden.
function versionHealth(capsules, health) {
  const rows = new Map();
  const at = (version, family) => {
    const key = `${version} ${family}`;
    if (!rows.has(key)) rows.set(key, { version, family, successes: 0, failures: 0, installs: new Set() });
    return rows.get(key);
  };
  for (const row of health) {
    const entry = at(row.version, familyOf(row.module || "wechat_workflow", row.taskKind));
    entry.successes += row.successes; entry.installs.add(row.installId);
  }
  const firstSeen = new Map();
  for (const item of capsules) {
    const version = item.client?.version;
    if (!version) continue;
    const entry = at(version, familyOf(item.capsule.module, ""));
    entry.failures += item.capsule.occurrences || 1; entry.installs.add(item.client.installId);
    const key = `${item.capsule.module}:${item.capsule.code}`;
    if (!firstSeen.has(key) || compareVersions(version, firstSeen.get(key)) < 0) firstSeen.set(key, version);
  }
  const versions = [...new Set([...rows.values()].map(row => row.version))].sort(compareVersions);
  const [previous, latest] = versions.slice(-2).length === 2 ? versions.slice(-2) : [undefined, versions.at(-1)];
  const rate = row => row && row.successes + row.failures ? row.failures / (row.successes + row.failures) : null;
  const families = [...new Set([...rows.values()].map(row => row.family))];
  const compare = families.map(family => {
    const now = rows.get(`${latest} ${family}`), before = rows.get(`${previous} ${family}`);
    const nowRate = rate(now), beforeRate = rate(before);
    // Worse by ten points, on at least five results: a sign, not a gate.
    const worse = nowRate !== null && beforeRate !== null && (now.successes + now.failures) >= 5 && nowRate - beforeRate >= 0.1;
    return { family, latest: now ? { successes: now.successes, failures: now.failures, installs: now.installs.size } : null,
      previous: before ? { successes: before.successes, failures: before.failures } : null, worse };
  });
  const newCodes = [...firstSeen].filter(([, version]) => version === latest && previous).map(([key]) => key);
  return { latest, previous, compare, newCodes };
}

function healthLines(healthReport) {
  if (!healthReport.latest) return [];
  const percent = row => row && row.successes + row.failures ? `${Math.round(row.failures / (row.successes + row.failures) * 100)}%` : "—";
  const lines = [`## 版本健康：${healthReport.latest}${healthReport.previous ? ` 对比 ${healthReport.previous}` : ""}`, ""];
  for (const row of healthReport.compare) {
    lines.push(`- ${row.worse ? "🔴 " : ""}${row.family}：成功 ${row.latest?.successes ?? 0}、失败 ${row.latest?.failures ?? 0}（失败占 ${percent(row.latest)}，${row.latest?.installs ?? 0} 台电脑）${row.previous ? `；上一版失败占 ${percent(row.previous)}` : ""}${row.worse ? " —— 新版本变差，优先修" : ""}`);
  }
  if (healthReport.newCodes.length) lines.push(`- 新版本第一次出现的错误：${healthReport.newCodes.join("、")}`);
  lines.push("- 失败按现场包里的发生次数计；只有开启上报的电脑在统计内。", "");
  return lines;
}

// One line per item: customer text often spans several lines.
function line(value, limit) { return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, limit); }
// The gateway probes the APIMart route (the fixed outbound node) every five minutes without a key.
function apimartRouteLines(route, now) {
  const checked = Number(route?.checked_at) || 0;
  const at = checked ? new Date(checked * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "";
  if (!route) return ["## ⚠️ 生图通道：服务器本机连不上网关（8444），或网关还是没有节点检查的旧版本", ""];
  if (!checked) return ["- 生图通道：网关还没完成第一次 APIMart 节点检查；网关运行超过 5 分钟仍是这样，说明检查卡住了", ""];
  const stale = now.getTime() / 1000 - checked > 15 * 60 ? "；检查结果已超过 15 分钟没有更新，网关的检查可能卡住了" : "";
  if (route.state === "unreachable") {
    return [`## ⚠️ 生图通道：APIMart 节点连不上（检查于 ${at}，${route.error || "连接失败"}${stale}）`, "",
      "客户生成产品详情图会失败（提示“生图通道未连通”），需要换掉服务器上的出站节点（XIAOXI_GATEWAY_APIMART_PROXY_URL）。", ""];
  }
  if (route.state !== "ok") return [`## ⚠️ 生图通道：网关报告了未知的节点状态 \`${String(route.state).slice(0, 40)}\`（检查于 ${at}）`, ""];
  return [`- 生图通道：APIMart 节点正常（检查于 ${at}${stale}）`, ""];
}

// 网关加固（2026-11-24）：当天用量远超平时、扣到负数底线、或被按账号限流挡过的账号。
function usageAlertLines(alerts) {
  if (alerts === null) return ["- 账号用量：网关还没有用量提醒（旧版本或本机连不上 8444）", ""];
  if (!alerts.length) return ["- 账号用量：没有异常", ""];
  const who = (item) => `账号 ${item.accountId ?? "?"}${item.phoneTail ? `（尾号 ${item.phoneTail}）` : ""}`;
  const lines = [`## ⚠️ 账号用量异常 ${alerts.length} 个`, ""];
  for (const item of alerts.slice(0, 10)) {
    const parts = [];
    if (item.reason === "spike") parts.push(`今天用了 ${item.todayCny} 元，平时一天约 ${item.dailyAverageCny} 元`);
    if (item.debtFloor) parts.push(`已扣到负数底线（余额 ${item.balanceCny} 元），付费功能已停`);
    if (item.rateLimited) parts.push(`今天被限流挡了 ${item.rateLimited} 次（每分钟发起付费请求过多，可能是脚本）`);
    lines.push(`- ${who(item)}：${parts.join("；")}`);
  }
  lines.push("", "先在管理后台看这个账号最近的用量；确认被盗用就停用账号或让客户改密码。", "");
  return lines;
}

// One error code can hide several failures; the fingerprints say how many, and which keep
// coming back on the same computer after an update (a fix that did not reach them).
function fingerprintSummary(groups) {
  const all = groups.flatMap(group => (group.fingerprints || []).map(item => ({ ...item, module: group.module, code: group.code })));
  if (!all.length) return [];
  const recurring = all.filter(item => item.recurring).sort((a, b) => b.recurring - a.recurring || b.occurrences - a.occurrences);
  const lines = [`错误码 ${groups.length} 类，按指纹（错误码 + 阶段 + 原因 + 规则）实际 ${all.length} 种；更新后在同一台电脑复发的 ${recurring.length} 种。`, ""];
  if (!recurring.length) return lines;
  lines.push("## 🔁 更新后仍复发最多的指纹", "");
  for (const item of recurring.slice(0, 10)) {
    lines.push(`- ${item.module} · ${item.code} · ${item.label}：复发 ${item.recurring} 台 / 共 ${item.installs} 台，${item.occurrences} 次${item.tiedTo.length ? `，只在 ${item.tiedTo.join("、")}` : ""}`);
  }
  lines.push("- 同一台电脑在两个软件版本里都出现同一指纹，说明修复没到这台电脑的这个问题；判定仍以 issues:show 的证据为准。", "");
  return lines;
}

const CLEANUP_CONFIRM_MIN_PASSES = 5;
const CLEANUP_CONFIRM_MIN_BATCHES = 2;
function cleanupConfirmLines(rows, nicknames, capsules, capsuleLinkRoot) {
  const heading = ["## 清理无效好友 · 确认框复验", ""];
  if (!Array.isArray(rows)) return [...heading, "- 暂未取得复验数据。", ""];
  if (!rows.length) return [...heading, "- 暂无清理批次上报。", ""];
  const names = new Map(nicknames.map(item => [item.installId, item.nickname]));
  const label = installId => line(names.get(installId) || installId, 40).replace(/[\x60*_[\]<>]/g, "");
  const latest = new Map(), byCase = new Map();
  for (const row of rows) {
    const key = `${row.installId}:${row.channel}`;
    if (!latest.has(key) || compareVersions(row.version, latest.get(key).version) > 0) latest.set(key, row);
    const caseKey = `${key}:${row.version}:${row.kind || "symbol"}`;
    if (!byCase.has(caseKey) || row.currentProof === 1) byCase.set(caseKey, row);
  }
  const section = (kind, title) => [`### ${title}`, "", ...[...latest.values()].map(({ installId, channel, version }) => {
      const start = `- ${label(installId)}（${channel} · ${version}）`;
      const row = byCase.get(`${installId}:${channel}:${version}:${kind}`);
      if (!row) return `${start} 暂无该类上报。`;
      const passed = row.currentProof === 1 && row.passes >= CLEANUP_CONFIRM_MIN_PASSES && row.passBatches >= CLEANUP_CONFIRM_MIN_BATCHES && row.inconclusive === 0 && (kind === "symbol" || row.deleteUnknown === 0);
      const unseen = row.currentProof === 1 && row.completeBatches > 0 && row.visualChecks > 0 && row.validSamples === 0 && row.inconclusive === 0 && row.deleteUnknown === 0;
      const status = row.recurrences > 0 ? "已复发（程序观测）" : passed ? (kind === "symbol" ? "确认框已验证" : "已验证") : unseen ? "未遇到" : "待复验";
      const batchCounts = Number.isSafeInteger(row.receivedBatches)
        ? `收到 ${row.receivedBatches} 批、完整结束 ${row.completeBatches} 批、有效样本 ${row.validSamples}。`
        : "收到批次、完整结束批次和有效样本暂无统计。";
      const manual = Number.isSafeInteger(row.manual) ? `纯符号昵称需人工确认 ${row.manual}` : "纯符号昵称需人工确认：暂无统计";
      const note = row.currentProof !== 1 ? "旧版通过仅记录确认框识别。" : row.visualChecks === 0 && row.validSamples === 0 && row.inconclusive === 0 ? "暂无可判断的视觉确认框。" : "";
      return `${start} ${status}。${batchCounts}完整批次通过 ${row.passes}（${row.passBatches} 批）、复发 ${row.recurrences}、确认框证据不足 ${row.inconclusive}、删除结果不明 ${row.deleteUnknown}${kind === "symbol" ? `、${manual}` : ""}。${note}`;
    }), ""];
  const failures = [];
  for (const { capsule, client, attachments = [] } of capsules) {
    if (capsule?.module !== "wechat_workflow" || !UUID.test(capsule.id)) continue;
    const current = latest.get(`${client?.installId}:${client?.channel}`);
    if (!current) continue;
    const first = { ...capsule, appVersion: client.version };
    const occurrences = [capsule.latest, first].filter(item => item?.appVersion === current.version && UUID.test(item.traceId || "")
      && /^contact_cleanup\.(?:person_failed|retry)$/.test(item.event || ""));
    const seen = new Set();
    for (const item of occurrences) {
      const details = item.details || {};
      const occurrence = `${item.traceId}:${details.frame_code || ""}`;
      if (seen.has(occurrence)) continue;
      seen.add(occurrence);
      const kind = details.confirm_kind === "symbol" ? "带符号昵称" : details.confirm_kind === "long" ? "长备注" : "清理步骤";
      const stage = /^[a-z_]+$/.test(details.stage || "") ? details.stage : "unknown";
      const reason = /^[a-z0-9_]+$/.test(capsule.code) ? capsule.code : "unknown";
      const base = `${capsuleLinkRoot}/${capsule.id}`;
      const frame = details.frame_code;
      const image = /^\d{8}t\d{9}-\d+-\d{4,}-cleanup\.[a-z_]+\.(?:jpg|png)$/.test(frame || "") && attachments.includes(frame)
        ? `，[对应截图](${base}/attachments/${frame})` : "，暂缺该次截图";
      failures.push(`- ${label(client.installId)}（${current.channel} · ${current.version}）${kind}，步骤 \`${stage}\`，原因 \`${reason}\`，批次 \`${item.traceId}\`。[现场包](${base}/capsule.json)${image}。`);
    }
  }
  return [...heading,
    `按电脑、频道和有清理上报的最高版本统计。每类至少 ${CLEANUP_CONFIRM_MIN_BATCHES} 个完整批次有通过、累计 ${CLEANUP_CONFIRM_MIN_PASSES} 条通过，且没有复发或证据不足。带符号昵称以核对同一确认框并确认点击后弹窗消失为通过，删后结果另计；长备注须确认删除。`, "",
    ...section("symbol", "带符号昵称确认框"), ...section("long", "长备注换行确认框"),
    "### 失败步骤与现场证据", "",
    ...(failures.length ? failures : ["- 暂无带批次标识的清理失败现场包。"]), ""];
}

function touchSendLines(rows, nicknames, capsules, capsuleLinkRoot) {
  const lines = ["## 微信触达 · 发送按钮遮挡复验", ""];
  if (!Array.isArray(rows)) return [...lines, "- 暂未取得复验数据。", ""];
  const names = new Map(nicknames.map(item => [item.installId, item.nickname]));
  const label = installId => line(names.get(installId) || installId, 40).replace(/[\x60*_[\]<>]/g, "");
  const latest = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row.installId, row.channel]);
    if (!latest.has(key) || compareVersions(row.version, latest.get(key).version) > 0) latest.set(key, row);
  }
  for (const row of latest.values()) {
    const status = row.recurrences > 0 ? "发现遮挡，已在当前联系人拦停"
      : row.passes > 0 ? "已观察到成功发送，继续复验" : "待有效样本";
    lines.push(`- ${label(row.installId)}（${row.channel} · ${row.version}）${status}。收到 ` +
      `${row.receivedBatches} 批、完整结束 ${row.completeBatches} 批、有效样本 ${row.passes + row.recurrences}。已核验触达 ` +
      `${row.verified}、复验通过 ${row.passes}、遮挡拦停 ${row.recurrences}、部分发送 ${row.partial}、结果不明 ${row.unknown}。`);
  }
  if (!latest.size) lines.push("- 暂无触达复验批次上报。");
  for (const { capsule, client, attachments = [] } of capsules) {
    if (capsule?.module !== "active_touch" || capsule.code !== "touch_paused_wechat_send_point_obscured" || !UUID.test(capsule.id)) continue;
    const current = latest.get(JSON.stringify([client?.installId, client?.channel]));
    if (!current) continue;
    const seen = new Set();
    for (const item of [capsule.latest, { ...capsule, appVersion: client.version }]) {
      if (item?.event !== "wechat_window_paused" || item.appVersion !== current.version || !UUID.test(item.traceId || "") || seen.has(item.traceId)) continue;
      seen.add(item.traceId);
      const { frame_code: frame, rule_id: rule, batch_code: batch, stage } = item.details || {};
      const step = stage === "pre_input" ? "写草稿前" : "点击发送前";
      const base = `${capsuleLinkRoot}/${capsule.id}`;
      const image = /^\d{8}t\d{9}-\d+-\d{4,}-failure\.(?:wx1-r049|wx2-r017|wx2-r019)\.(?:jpg|png)$/.test(frame || "") && attachments.includes(frame)
        ? "，[对应截图]("+base+"/attachments/"+frame+")" : "，暂缺该次截图";
      lines.push("- "+label(client.installId)+" · "+step+
        (/^wx[12]-r\d{3}$/.test(rule || "") ? "，规则 "+rule : "")+
        (UUID.test(batch || "") ? "，批次 "+batch : "")+"。[现场包]("+base+"/capsule.json)"+image+"。");
    }
  }
  return [...lines, ""];
}

function scenarioHealthLines(rows, nicknames) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const names = new Map(nicknames.map(item => [item.installId, item.nickname]));
  const label = installId => line(names.get(installId) || installId, 40).replace(/[\x60*_[\]<>]/g, "");
  const lines = ["## 通用场景复验（feature.outcome）", ""];
  for (const row of rows.slice(0, 30)) {
    const ok = row.completeBatches >= 2 && row.succeeded >= 5 && row.failed === 0 && row.unknown === 0 && row.degraded === 0;
    const status = row.failed > 0 ? "仍失败" : ok ? "已验证" : "待复验";
    lines.push(`- ${label(row.installId)}（${row.channel} · ${row.version}）\`${row.module}:${row.scenario}\` ${status}：完整批次 ${row.completeBatches}/${row.batches}，通过 ${row.succeeded}、失败 ${row.failed}、不明 ${row.unknown}、降级 ${row.degraded}`);
  }
  lines.push("");
  return lines;
}

function report(groups, feedback, { now = new Date(), latest = "", health = null, apimartRoute, usageAlerts, cleanupConfirm, touchSend, scenarioHealth, cleanupCapsules = [], capsuleLinkRoot = "capsules", nicknames = [], offlineReplay } = {}) {
  const pending = feedback.filter(item => item.status !== "resolved");
  const lines = [`# 现场问题日报 ${now.toISOString().slice(0, 10)}`, "",
    `问题类别 ${groups.length} 个，本次新增现场包的类别 ${groups.filter(group => group.fresh).length} 个；未解决反馈 ${pending.length} 条。最新版本 ${latest || "—"}。`, "",
    ...(offlineReplay ? ["## 离线回放分诊汇总", "", ...require("./issues-replay.cjs").summaryLines(offlineReplay).map(line => `- ${line}`), ""] : []),
    ...(apimartRoute === undefined ? [] : apimartRouteLines(apimartRoute, now)),
    ...(usageAlerts === undefined ? [] : usageAlertLines(usageAlerts)),
    ...(health ? healthLines(health) : []),
    ...(cleanupConfirm === undefined ? [] : cleanupConfirmLines(cleanupConfirm, nicknames, cleanupCapsules, capsuleLinkRoot)),
    ...(touchSend === undefined ? [] : touchSendLines(touchSend, nicknames, cleanupCapsules, capsuleLinkRoot)),
    ...scenarioHealthLines(scenarioHealth, nicknames),
    ...fingerprintSummary(groups)];
  for (const group of groups) {
    lines.push(`## ${group.fresh ? "🆕 " : ""}${group.module} · ${group.code}`, "",
      `- 现场包 ${group.capsules.length} 个，共发生 ${group.occurrences} 次，影响 ${group.installs} 台电脑；版本 ${group.versions.join("、")}${group.inLatest ? "（最新版本仍出现）" : ""}`,
      `- 首次 ${group.firstSeen}，最近 ${group.lastSeen}`);
    if (group.nicknames.length) lines.push(`- 电脑昵称：${group.nicknames.slice(0, 8).join("、")}${group.nicknames.length > 8 ? " …" : ""}`);
    for (const [origin, count] of group.origins.slice(0, 3)) lines.push(`- 出错位置 \`${origin}\`（${count} 个）`);
    const mapped = require("./error-code-map.cjs").lookup(group.code);
    if (mapped) lines.push(`- 错误码地图：${mapped.kindLabel}；抛出于 ${mapped.sites.slice(0, 3).map(site => `${site.file}:${site.line}`).join("、")}${mapped.sites.length > 3 ? " …" : ""}`);
    for (const message of group.messages.slice(0, 2)) lines.push(`- 客户看到：${line(message, 160)}`);
    lines.push(...fingerprintLines(group.fingerprints));
    if (group.closure && group.code !== "touch_paused_wechat_send_point_obscured") lines.push(`- 闭环：更新后同类任务已跑通 ${group.closure.fixed} 台，更新后仍复发 ${group.closure.recurring} 台，还没有更新后的记录 ${group.closure.waiting} 台`);
    for (const item of group.feedback.slice(0, 3)) lines.push(`- 关联反馈（${item.status}）：${line(item.text, 120)}`);
    lines.push(`- 查看：\`npm.cmd run issues:show -- ${group.capsules.at(-1)}\``, "");
  }
  const unlinked = pending.filter(item => !(item.context?.capsules || []).length);
  if (unlinked.length) {
    lines.push("## 未关联现场包的反馈", "");
    for (const item of unlinked.slice(0, 30)) {
      const received = Number.isFinite(item.receivedAt) ? new Date(item.receivedAt * 1000).toISOString().slice(0, 16) : "时间未知";
      lines.push(`- ${received} ${item.nickname ? item.nickname + " " : ""}${item.client?.version || ""} ${item.context?.module || ""}：${line(item.text, 120)}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

async function pull({ out = DEFAULT_OUT, collect = remoteCollect, now = new Date(), days = 7 } = {}) {
  fs.mkdirSync(out, { recursive: true });
  const capsuleDir = path.join(out, "capsules");
  fs.mkdirSync(capsuleDir, { recursive: true });
  const state = readJson(path.join(out, "state.json"), { known: {} });
  const pendingState = { ...state, known: { ...state.known } };
  const freshSet = new Set();
  const pulled = await collect({
    known: state.known,
    onCapsule: (item) => writeCapsuleItem(capsuleDir, pendingState, freshSet, item),
    onFeedback: (item) => writeFeedbackImages(out, pendingState, item)
  });
  const { capsules, fresh } = save(out, pulled, { state: pendingState, freshSet });
  const groups = cluster(capsules, pulled.feedback, fresh, pulled.health || [], pulled.nicknames || []);
  const latest = capsules.map(item => item.client?.version).filter(Boolean).sort(compareVersions).at(-1) || "";
  const health = versionHealth(capsules, pulled.health || []);
  const documents = new Map(capsules.map(item => [item.capsule.id, item]));
  const offlineReplay = require("./issues-replay.cjs").replayAll({ out, documents });
  await require("./issue-tickets.cjs").writeTickets({ out, capsules, scenarioHealth: pulled.scenarioHealth, offlineReplay, now, days });
  const reportOptions = { now, latest, health, apimartRoute: pulled.apimartRoute ?? null, usageAlerts: pulled.usageAlerts ?? null,
    cleanupConfirm: pulled.cleanupConfirm ?? null, touchSend: pulled.touchSend ?? null,
    ...(Array.isArray(pulled.scenarioHealth) ? { scenarioHealth: pulled.scenarioHealth } : {}),
    cleanupCapsules: capsules, nicknames: pulled.nicknames || [], offlineReplay };
  fs.mkdirSync(path.join(out, "reports"), { recursive: true });
  fs.writeFileSync(path.join(out, "reports", `${now.toISOString().slice(0, 10)}.md`), report(groups, pulled.feedback, { ...reportOptions, capsuleLinkRoot: "../capsules" }));
  fs.writeFileSync(path.join(out, "report.md"), report(groups, pulled.feedback, reportOptions));
  fs.writeFileSync(path.join(out, "clusters.json"), JSON.stringify(groups, null, 2));
  fs.writeFileSync(path.join(out, "health.json"), JSON.stringify(health, null, 2));
  return { out, capsules: capsules.length, fresh: fresh.size, groups: groups.length };
}

// Cached mode deliberately has no collector. A missing local directory is an error,
// never an invitation to contact the maintenance server.
async function ticketPull({ out = DEFAULT_OUT, offline = false, now = new Date(), days = 7, collect = remoteCollect } = {}) {
  if (!Number.isInteger(days) || days < 1 || days > 90) throw Error("工单天数应为 1 到 90 之间的整数");
  const { writeTickets, recentItems } = require("./issue-tickets.cjs");
  if (!offline) {
    const pulled = await collect({ ticketsOnly: true, since: Math.floor(now.getTime() / 1000) - days * 86400 });
    return writeTickets({ ...pulled, out, now, days });
  }
  const root = path.join(out, "capsules");
  const items = fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && UUID.test(entry.name))
    .map(entry => readJson(path.join(root, entry.name, "capsule.json"), null))
    .filter(item => UUID.test(item?.capsule?.id || ""));
  const capsules = recentItems(items, now, days);
  const documents = new Map(capsules.map(item => [item.capsule.id, item]));
  const offlineReplay = require("./issues-replay.cjs").replayAll({ out, documents });
  return writeTickets({ out, capsules, offlineReplay, now, days });
}

module.exports = { collectorReader, ticketPull, pull, cluster, closure, versionHealth, familyOf, TASK_KINDS, report, originFrame, compareVersions, DEFAULT_OUT, COLLECTOR };

if (require.main === module) {
  (async () => {
    const { values } = require("node:util").parseArgs({ options: {
      out: { type: "string", default: DEFAULT_OUT }, days: { type: "string", default: "7" },
      offline: { type: "boolean" }, "tickets-only": { type: "boolean" }
    } });
    const out = values.out, days = Number(values.days);
    if (!Number.isInteger(days) || days < 1 || days > 90) throw Error("工单天数应为 1 到 90 之间的整数");
    if (values.offline || values["tickets-only"]) {
      const result = await ticketPull({ out, days, offline: values.offline });
      console.log("脱敏工单 " + result.tickets.length + " 类，回放批次 " + result.cohort);
    } else {
      const result = await pull({ out, days });
      console.log("现场包 " + result.capsules + " 个，问题类别 " + result.groups + " 个 → " + path.join(out, "report.md"));
    }
    console.log(path.join(out, "repair-tickets.md"));
  })().catch(error => { console.error("issues:pull failed", error.message); process.exitCode = 1; });
}
