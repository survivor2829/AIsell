"""User feedback is independent from automatic, consent-based diagnostics."""
import base64
import hashlib
import hmac
import json
import os
import re
import threading
import time
import unicodedata

UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\Z")
SECRET = re.compile(r"[a-f0-9]{64}\Z")
# 吐槽中心 (2026-11-18): each public post shows a cartoon face and an anonymous nickname, the same for
# every post from one computer. Both come from a keyed hash (a secret that stays on this server) of the
# install id, so nobody holding an install id can find that customer's posts; the id itself, the
# account, phone or name never leave the server. A small number keeps two people from sharing a name.
PERSONA_ADJECTIVES = ("勤快的", "爱琢磨的", "早起的", "认真的", "热心的", "靠谱的", "爽快的", "细心的", "能干的", "乐呵的",
                      "实在的", "敢想的", "稳重的", "利索的", "开朗的", "踏实的", "机灵的", "大方的", "耐心的", "务实的")
PERSONA_NOUNS = ("小老板", "店长", "采购员", "销售", "老师傅", "厂长", "经理", "运营", "设计师", "合伙人",
                 "代理商", "工程师", "技术员", "业务员", "老板娘", "主管", "调度员", "售后", "质检员", "跟单员")


def feedback_persona(source, key):
    """A stable anonymous face seed and nickname for one computer; needs the server key to recompute."""
    digest = hmac.new(key, ("feedback-persona:" + str(source)).encode("utf-8"), hashlib.sha256).hexdigest()
    number = int(digest[:8], 16)
    name = PERSONA_ADJECTIVES[number % len(PERSONA_ADJECTIVES)] + PERSONA_NOUNS[(number // 97) % len(PERSONA_NOUNS)]
    return {"avatarSeed": digest[:12], "nickname": f"{name}·{number % 97 + 1}"}

# Custom nicknames (user 2026-11-29): each computer may name itself, shown in 大家的声音 instead of the
# random persona and searchable in the administrator view, so a nickname leads to that computer's
# feedback, failure capsules and update errors. One nickname belongs to one computer; only the computer
# holding the secret it chose when claiming one may change it.
NICKNAME = re.compile(r"[一-鿿A-Za-z0-9]{2,12}\Z")
NICKNAME_PHONE = re.compile(r"\d{7}")
NICKNAME_BLOCKED = ("官方", "管理员", "客服", "小玺", "开发者", "傻逼", "煞笔", "操你", "草泥马", "尼玛", "妈的", "他妈", "fuck", "shit")


class NicknameTaken(Exception):
    pass


def normalize_nickname(value):
    """The nickname as stored (NFKC, trimmed) and its uniqueness key; ValueError when not allowed."""
    if not isinstance(value, str):
        raise ValueError("nickname")
    nickname = unicodedata.normalize("NFKC", value).strip()
    key = nickname.casefold()
    if not NICKNAME.fullmatch(nickname) or NICKNAME_PHONE.search(nickname) or any(word in key for word in NICKNAME_BLOCKED):
        raise ValueError("nickname")
    return nickname, key


TIME = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\Z")
STATES = ("pending", "in_progress", "resolved")
# Screenshots pasted into 吐槽 (user 2026-11-09): sent one by one after the text, as JPEG.
JPEG = b"\xff\xd8\xff"
# Builds from this one on tell people that screenshots of a public post are public; earlier ones said only the words are.
PUBLIC_IMAGES_SINCE = (1, 3, 93)
MAX_FEEDBACK_IMAGES = 4
MAX_FEEDBACK_IMAGE_BYTES = 2 * 1024 * 1024


class FeedbackConflict(Exception):
    pass


class FeedbackUnauthorized(Exception):
    pass


def validate_feedback(body, validate_report, safe_token):
    if not isinstance(body, dict) or type(body.get("schema")) is not int or body["schema"] not in (1, 2):
        raise ValueError("feedback_schema")
    if not UUID.fullmatch(str(body.get("id", ""))) or not SECRET.fullmatch(str(body.get("receiptToken", ""))):
        raise ValueError("feedback_identity")
    text = body.get("text")
    if not isinstance(text, str) or not 1 <= len(text.strip()) <= 2000 or text != text.strip():
        raise ValueError("feedback_text")
    if body.get("category") not in ("problem", "suggestion", "experience") or not TIME.fullmatch(str(body.get("createdAt", ""))):
        raise ValueError("feedback_category")
    client = body.get("client")
    if not isinstance(client, dict):
        raise ValueError("feedback_client")
    # Reuse the same identity and diagnostic allowlist as automatic reports.
    entries = body.get("diagnostics", [])
    if not isinstance(entries, list) or len(entries) > 20:
        raise ValueError("feedback_diagnostics")
    probe = entries or [{"id": "0" * 64, "ts": body["createdAt"], "level": "info", "module": "feedback", "event": "submitted"}]
    report = validate_report({**client, "entries": probe})
    diagnostics = report.pop("entries") if entries else []
    report.pop("entries", None)
    context = body.get("context") or {}
    if not isinstance(context, dict):
        raise ValueError("feedback_context")
    clean = {"schema": body["schema"], "id": body["id"], "text": text, "category": body["category"], "createdAt": body["createdAt"],
             "client": report, "context": {key: safe_token(context.get(key)) for key in ("module", "taskId")}, "diagnostics": diagnostics}
    # Failure capsules of the task the feedback is about. Absent unless sent, so
    # retries of feedback submitted before capsules existed keep their hash.
    capsules = context.get("capsules")
    if capsules is not None:
        if not isinstance(capsules, list) or not 1 <= len(capsules) <= 5 or not all(UUID.fullmatch(str(item)) for item in capsules):
            raise ValueError("feedback_capsules")
        clean["context"]["capsules"] = list(dict.fromkeys(capsules))
    # The page the 吐槽 button was pressed on; likewise absent unless sent.
    if context.get("page") is not None:
        clean["context"]["page"] = safe_token(context.get("page"))
    # Schema 1's canonical object is unchanged: old retries must retain their hash.
    if body["schema"] == 2:
        if body.get("visibility") not in ("public", "private"):
            raise ValueError("feedback_visibility")
        clean["visibility"] = body["visibility"]
    # How many screenshots follow; absent when there are none, so older retries keep their hash.
    images = body.get("images")
    if images is not None:
        if type(images) is not int or not 1 <= images <= MAX_FEEDBACK_IMAGES:
            raise ValueError("feedback_images")
        clean["images"] = images
    return clean, body["receiptToken"]


class FeedbackStoreMixin:
    _persona_key_lock = threading.Lock()

    def persona_key(self):
        """The server-only key for anonymous feedback personas, created once beside the data.

        Read once per process; requests racing on a fresh server wait on one lock so a single key is
        written and every row of every response uses it (review 2026-11-18).
        """
        cached = getattr(self, "_persona_key_cache", None)
        if cached:
            return cached
        with self._persona_key_lock:
            cached = getattr(self, "_persona_key_cache", None)
            if cached:
                return cached
            path = self.root / "feedback-persona.key"
            try:
                key = path.read_bytes()
            except FileNotFoundError:
                key = b""
            if len(key) < 32:
                tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
                tmp.write_bytes(os.urandom(32))
                os.chmod(tmp, 0o600)
                os.replace(tmp, path)
                key = path.read_bytes()
            self._persona_key_cache = key
            return key

    def initialize_feedback(self, db):
        db.executescript("""
            CREATE TABLE IF NOT EXISTS feedback (
                id TEXT PRIMARY KEY, received INTEGER NOT NULL, updated INTEGER NOT NULL,
                status TEXT NOT NULL, token_hash TEXT NOT NULL, payload_hash TEXT NOT NULL,
                body TEXT NOT NULL, diagnostics TEXT, diagnostics_expires INTEGER NOT NULL);
            CREATE INDEX IF NOT EXISTS feedback_received ON feedback(received);
        """)
        columns = {row[1] for row in db.execute("PRAGMA table_info(feedback)")}
        for name, definition in (("visibility", "TEXT NOT NULL DEFAULT 'private'"),
                                 ("hidden", "INTEGER NOT NULL DEFAULT 0"),
                                 ("official_reply", "TEXT NOT NULL DEFAULT ''")):
            if name not in columns:
                db.execute(f"ALTER TABLE feedback ADD COLUMN {name} {definition}")
        db.executescript("""
            CREATE TABLE IF NOT EXISTS nicknames (
                install_id TEXT PRIMARY KEY, nickname TEXT NOT NULL, nickname_key TEXT NOT NULL UNIQUE,
                token_hash TEXT NOT NULL, updated INTEGER NOT NULL);
        """)

    def set_nickname(self, body):
        if not isinstance(body, dict) or not UUID.fullmatch(str(body.get("installId", ""))) or not SECRET.fullmatch(str(body.get("token", ""))):
            raise FeedbackUnauthorized()
        nickname, key = normalize_nickname(body.get("nickname"))
        token_hash = hashlib.sha256(body["token"].encode()).hexdigest()
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            mine = db.execute("SELECT * FROM nicknames WHERE install_id=?", (body["installId"],)).fetchone()
            if mine and not hmac.compare_digest(mine["token_hash"], token_hash):
                raise FeedbackUnauthorized()
            other = db.execute("SELECT install_id FROM nicknames WHERE nickname_key=?", (key,)).fetchone()
            if other and other["install_id"] != body["installId"]:
                raise NicknameTaken()
            now = int(time.time())
            db.execute("""INSERT INTO nicknames (install_id,nickname,nickname_key,token_hash,updated) VALUES (?,?,?,?,?)
                ON CONFLICT(install_id) DO UPDATE SET nickname=excluded.nickname,nickname_key=excluded.nickname_key,updated=excluded.updated""",
                       (body["installId"], nickname, key, token_hash, now))
        self._stats_cache = None
        return {"nickname": nickname, "updatedAt": now}

    def nicknames_for(self, install_ids):
        ids = [value for value in dict.fromkeys(install_ids) if value]
        found = {}
        with self.connect() as db:
            # Chunked so a large user base stays under SQLite's variable limit.
            for start in range(0, len(ids), 500):
                chunk = ids[start:start + 500]
                found.update({row["install_id"]: row["nickname"] for row in db.execute(
                    "SELECT install_id,nickname FROM nicknames WHERE install_id IN (" + ",".join("?" for _ in chunk) + ")", chunk)})
        return found

    def install_for_nickname(self, nickname):
        """The computer holding this nickname (case and width ignored), or None."""
        try:
            _, key = normalize_nickname(nickname)
        except ValueError:
            return None
        with self.connect() as db:
            row = db.execute("SELECT install_id FROM nicknames WHERE nickname_key=?", (key,)).fetchone()
        return row["install_id"] if row else None

    def release_nickname(self, body):
        """Administrator only: frees a computer's nickname and its claim secret, so a computer that lost
        its local secret (feedback state reset) can name itself again."""
        self._stats_cache = None
        if not isinstance(body, dict) or not UUID.fullmatch(str(body.get("installId", ""))):
            raise ValueError("nickname_release")
        with self.connect() as db:
            return db.execute("DELETE FROM nicknames WHERE install_id=?", (body["installId"],)).rowcount > 0

    def nickname_overview(self):
        with self.connect() as db:
            return {"items": [{"installId": row["install_id"], "nickname": row["nickname"], "updatedAt": row["updated"]}
                              for row in db.execute("SELECT * FROM nicknames ORDER BY updated DESC")]}

    @staticmethod
    def feedback_receipt(row):
        return {"id": row["id"], "status": row["status"], "receivedAt": row["received"], "updatedAt": row["updated"],
                "visibility": row["visibility"], "hidden": bool(row["hidden"]), "officialReply": row["official_reply"]}

    def insert_feedback(self, clean, secret):
        payload_hash = hashlib.sha256(json.dumps(clean, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
        token_hash = hashlib.sha256(secret.encode()).hexdigest()
        now = int(time.time())
        body = {key: value for key, value in clean.items() if key != "diagnostics"}
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute("SELECT * FROM feedback WHERE id=?", (clean["id"],)).fetchone()
            if existing:
                if not hmac.compare_digest(existing["payload_hash"], payload_hash) or not hmac.compare_digest(existing["token_hash"], token_hash):
                    raise FeedbackConflict()
                return self.feedback_receipt(existing)
            # body preserves the originally submitted visibility for idempotency;
            # the separate column is mutable and must never be reset by retries.
            db.execute("""INSERT INTO feedback
                (id,received,updated,status,token_hash,payload_hash,body,diagnostics,diagnostics_expires,visibility)
                VALUES (?,?,?,?,?,?,?,?,?,?)""", (
                clean["id"], now, now, "pending", token_hash, payload_hash, json.dumps(body, ensure_ascii=False),
                json.dumps(clean["diagnostics"], ensure_ascii=False) if clean["diagnostics"] else None, now + 30 * 86400,
                clean.get("visibility", "private")))
            return self.feedback_receipt(db.execute("SELECT * FROM feedback WHERE id=?", (clean["id"],)).fetchone())

    @property
    def feedback_image_root(self):
        return self.root / "feedback-images"

    def feedback_image_indexes(self, feedback_id):
        folder = self.feedback_image_root / feedback_id
        return sorted(int(item.stem) for item in folder.glob("[0-9].jpg")) if folder.is_dir() else []

    def insert_feedback_image(self, body):
        if not isinstance(body, dict) or not UUID.fullmatch(str(body.get("id", ""))) or not SECRET.fullmatch(str(body.get("receiptToken", ""))):
            raise FeedbackUnauthorized()
        index, encoded = body.get("index"), body.get("jpg")
        if type(index) is not int or not isinstance(encoded, str):
            raise ValueError("feedback_image")
        with self.connect() as db:
            row = db.execute("SELECT * FROM feedback WHERE id=?", (body["id"],)).fetchone()
        if not row or not hmac.compare_digest(row["token_hash"], hashlib.sha256(body["receiptToken"].encode()).hexdigest()):
            raise FeedbackUnauthorized()
        if not 0 <= index < int(json.loads(row["body"]).get("images", 0)):
            raise ValueError("feedback_image_index")
        image = base64.b64decode(encoded, validate=True)
        if not image.startswith(JPEG) or len(image) > MAX_FEEDBACK_IMAGE_BYTES:
            raise ValueError("feedback_image")
        folder = self.feedback_image_root / body["id"]
        folder.mkdir(parents=True, exist_ok=True)
        partial = folder / f".{index}.part"
        partial.write_bytes(image)
        partial.replace(folder / f"{index}.jpg")
        return {"ok": True, "index": index}

    def feedback_image_file(self, feedback_id, index):
        if not UUID.fullmatch(str(feedback_id or "")) or not str(index).isdigit() or int(index) >= MAX_FEEDBACK_IMAGES:
            return None
        target = self.feedback_image_root / feedback_id / f"{int(index)}.jpg"
        return target if target.is_file() and not target.is_symlink() else None

    def withdraw_feedback(self, body):
        if not isinstance(body, dict) or body.get("visibility", "private") != "private":
            raise ValueError("feedback_visibility")
        if not UUID.fullmatch(str(body.get("id", ""))) or not SECRET.fullmatch(str(body.get("receiptToken", ""))):
            raise FeedbackUnauthorized()
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM feedback WHERE id=?", (body["id"],)).fetchone()
            if not row or not hmac.compare_digest(row["token_hash"], hashlib.sha256(body["receiptToken"].encode()).hexdigest()):
                raise FeedbackUnauthorized()
            if row["visibility"] == "public":
                db.execute("UPDATE feedback SET visibility='private',updated=MAX(updated+1,?) WHERE id=?",
                           (int(time.time()), body["id"]))
            return self.feedback_receipt(db.execute("SELECT * FROM feedback WHERE id=?", (body["id"],)).fetchone())

    def public_feedback(self, offset=0, limit=30):
        limit = min(30, max(1, limit))
        with self.connect() as db:
            rows = db.execute("SELECT * FROM feedback WHERE visibility='public' AND hidden=0 ORDER BY received DESC,id DESC LIMIT ? OFFSET ?",
                              (limit, offset)).fetchall()
            total = db.execute("SELECT COUNT(*) FROM feedback WHERE visibility='public' AND hidden=0").fetchone()[0]
        items, key = [], self.persona_key()
        bodies = [json.loads(row["body"]) for row in rows]
        chosen = self.nicknames_for([(body.get("client") or {}).get("installId") for body in bodies])
        for row, body in zip(rows, bodies):
            install_id = (body.get("client") or {}).get("installId")
            persona = feedback_persona(install_id or row["id"], key)
            if chosen.get(install_id):
                persona["nickname"] = chosen[install_id]
            items.append({"id": row["id"], "text": body["text"], "category": body["category"], "createdAt": body["createdAt"],
                          "receivedAt": row["received"], "updatedAt": row["updated"], "status": row["status"], "officialReply": row["official_reply"],
                          **persona, **({"images": shots} if (shots := self.public_image_indexes(row["id"], body)) else {})})
        return {"items": items, "total": total}

    def public_image_indexes(self, feedback_id, body):
        version = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)", str((body.get("client") or {}).get("version", "")))
        told = version and tuple(map(int, version.groups())) >= PUBLIC_IMAGES_SINCE
        return self.feedback_image_indexes(feedback_id) if told else []

    def public_feedback_image(self, feedback_id, index):
        """A screenshot of a post everyone can read; withdrawn, hidden and private posts keep theirs, as do older builds'."""
        with self.connect() as db:
            row = db.execute("SELECT body FROM feedback WHERE id=? AND visibility='public' AND hidden=0", (feedback_id,)).fetchone()
        shown = row and int(index) in self.public_image_indexes(feedback_id, json.loads(row["body"]))
        target = self.feedback_image_file(feedback_id, index) if shown else None
        return {"jpg": base64.b64encode(target.read_bytes()).decode()} if target else None

    STATS_RANKING = 100

    def feedback_stats(self, now=None, days=30):
        """Counts behind 大家的声音 (user 2026-11-30): every feedback counts, public or not, but only numbers leave
        the server; a post the developer hid from the public list is left out. People are grouped by computer.
        The anonymous route is cached until a feedback or nickname changes or the Beijing day turns."""
        now = int(time.time() if now is None else now)
        beijing = 8 * 3600
        today = (now + beijing) // 86400
        with self.connect() as db:
            # Every feedback change raises its row's updated by at least one, so the sum moves; nickname writes clear the cache.
            signature = (today, days, tuple(db.execute("SELECT COUNT(*),SUM(updated),SUM(hidden) FROM feedback").fetchone()))
        cached = getattr(self, "_stats_cache", None)
        if cached and cached[0] == signature:
            return cached[1]
        result = self._feedback_stats(today, days)
        self._stats_cache = (signature, result)
        return result

    def _feedback_stats(self, today, days):
        beijing = 8 * 3600
        first = today - days + 1
        per_day = [0] * days
        statuses = {state: 0 for state in STATES}
        people = {}
        with self.connect() as db:
            rows = db.execute("SELECT id,received,status,body FROM feedback WHERE hidden=0").fetchall()
        for row in rows:
            statuses[row["status"]] = statuses.get(row["status"], 0) + 1
            day = (row["received"] + beijing) // 86400
            if first <= day <= today:
                per_day[day - first] += 1
            try:
                install_id = (json.loads(row["body"]).get("client") or {}).get("installId")
            except (TypeError, ValueError):
                install_id = None
            person = people.setdefault(install_id or row["id"], {"count": 0, "last": 0})
            person["count"] += 1
            person["last"] = max(person["last"], row["received"])
        key, chosen = self.persona_key(), self.nicknames_for(list(people))
        ranking = []
        for source, person in people.items():
            persona = feedback_persona(source, key)
            if chosen.get(source):
                persona["nickname"] = chosen[source]
            ranking.append({**persona, "count": person["count"], "last": person["last"]})
        ranking.sort(key=lambda item: (-item["count"], -item["last"]))
        people_count = len(ranking)
        ranking = ranking[:self.STATS_RANKING]
        for item in ranking:
            del item["last"]
        return {"total": len(rows), "people": people_count, "statuses": statuses, "ranking": ranking,
                "days": [{"date": time.strftime("%Y-%m-%d", time.gmtime((first + index) * 86400)), "count": count}
                         for index, count in enumerate(per_day)]}

    def feedback_statuses(self, body):
        if not isinstance(body, dict) or not isinstance(body.get("items"), list) or not 1 <= len(body["items"]) <= 100:
            raise ValueError("feedback_query")
        for item in body["items"]:
            if not isinstance(item, dict) or not UUID.fullmatch(str(item.get("id", ""))) or not SECRET.fullmatch(str(item.get("receiptToken", ""))):
                raise FeedbackUnauthorized()
        ids = list(dict.fromkeys(item["id"] for item in body["items"]))
        results = []
        with self.connect() as db:
            rows = {row["id"]: row for row in db.execute("SELECT * FROM feedback WHERE id IN (" + ",".join("?" for _ in ids) + ")", ids).fetchall()}
            for item in body["items"]:
                row = rows.get(item["id"])
                if not row or not hmac.compare_digest(row["token_hash"], hashlib.sha256(item["receiptToken"].encode()).hexdigest()):
                    raise FeedbackUnauthorized()
                results.append(self.feedback_receipt(row))
        return {"items": results}

    def feedback_overview(self, offset=0, status=""):
        if status and status not in STATES:
            raise ValueError("feedback_status")
        where, parameters = (" WHERE status=?", (status,)) if status else ("", ())
        with self.connect() as db:
            rows = db.execute("SELECT * FROM feedback" + where + " ORDER BY received DESC, id DESC LIMIT 100 OFFSET ?", (*parameters, offset)).fetchall()
            total = db.execute("SELECT COUNT(*) FROM feedback" + where, parameters).fetchone()[0]
        now = int(time.time())
        bodies = {row["id"]: json.loads(row["body"]) for row in rows}
        chosen, key = self.nicknames_for([(body.get("client") or {}).get("installId") for body in bodies.values()]), self.persona_key()

        def shown(row):
            # The same name 大家的声音 shows (user 2026-12-02: the admin list showed none for computers without their own).
            install_id = (bodies[row["id"]].get("client") or {}).get("installId")
            return chosen.get(install_id) or feedback_persona(install_id or row["id"], key)["nickname"]

        return {"items": [{**bodies[row["id"]], **self.feedback_receipt(row), "imageFiles": self.feedback_image_indexes(row["id"]),
                           "nickname": shown(row), "nicknameOwn": bool(chosen.get((bodies[row["id"]].get("client") or {}).get("installId"))),
                           "diagnostics": json.loads(row["diagnostics"]) if row["diagnostics"] and row["diagnostics_expires"] > now else [],
                           "diagnosticsExpired": row["diagnostics_expires"] <= now} for row in rows], "total": total}

    def update_feedback(self, body):
        if not isinstance(body, dict) or not UUID.fullmatch(str(body.get("id", ""))) or body.get("status") not in STATES:
            raise ValueError("feedback_status")
        if "officialReply" in body and (not isinstance(body["officialReply"], str) or len(body["officialReply"]) > 2000):
            raise ValueError("feedback_reply")
        if "hidden" in body and type(body["hidden"]) is not bool:
            raise ValueError("feedback_hidden")
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM feedback WHERE id=?", (body["id"],)).fetchone()
            if not row:
                return False
            reply, hidden = body.get("officialReply", row["official_reply"]), body.get("hidden", bool(row["hidden"]))
            if (body["status"], reply, hidden) != (row["status"], row["official_reply"], bool(row["hidden"])):
                db.execute("UPDATE feedback SET updated=MAX(updated+1,?),status=?,official_reply=?,hidden=? WHERE id=?",
                           (int(time.time()), body["status"], reply, hidden, body["id"]))
            return True
