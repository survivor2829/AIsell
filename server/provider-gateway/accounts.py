"""Customer accounts: phone number + password. An account is either single-device (the default
for new accounts) or shared across computers; each signed-in computer is a row in account_devices.

The account's ``subject`` is the identity every other table already uses (receipts,
script usage, voice slots). An account converted from a license keeps that license's
id as its subject, so nothing a customer used before has to move.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import secrets
import sqlite3
import threading
import time
import uuid

PHONE = re.compile(r"1[3-9]\d{9}")
DEVICE_TOKEN = re.compile(r"[A-Za-z0-9_-]{32,128}")
SCRYPT = {"n": 2 ** 14, "r": 8, "p": 1}
MIN_PASSWORD, MAX_PASSWORD = 8, 64
ADMIN_TICKET_SECONDS = 30 * 60
DEVICE_TTL_SECONDS = 90 * 24 * 60 * 60
FAILED_LOGIN_LIMIT, FAILED_LOGIN_WINDOW = 5, 15 * 60
# 免费体验 (user decision 2026-11-18): one built-in account anyone can enter from the login page with
# no password. It can look at every example but never spends 算力 (service.py refuses its paid work).
DEMO_SUBJECT = "demo-experience"
DEMO_LOGINS_PER_CLIENT = 30
# The shared trial keeps at most this many computers so its device list cannot grow without bound.
# Only computers idle for a day make room; when every place is in recent use a new trial waits,
# so nobody can push people who are using the trial out by logging in many times (review 2026-11-18).
DEMO_DEVICE_LIMIT = 2000
DEMO_DEVICE_IDLE_SECONDS = 24 * 3600
# One address can be a whole office behind one router, so it gets more room than one phone number.
FAILED_LOGIN_CLIENT_LIMIT = 30
# Team accounts (user 2026-11-30): a customer's main account opens sub-accounts that spend from its 算力 pool,
# each with an optional cap; a sub-account never outlives its main account. Everything is logged.
MEMBER_LIMIT = 50
MAX_QUOTA_POINTS = 4_000_000_000
# A computer reopening the app signs in again with its device token; one record per computer per few hours is enough.
DEVICE_LOGIN_EVENT_SECONDS = 6 * 3600
EVENT_PAGE = 100


class AccountError(Exception):
    def __init__(self, code: str, status: int = 400):
        super().__init__(code)
        self.code = code
        self.status = status


def password_problem(value) -> str | None:
    if not isinstance(value, str) or not MIN_PASSWORD <= len(value) <= MAX_PASSWORD:
        return "password_length"
    if not (re.search(r"[A-Za-z]", value) and re.search(r"\d", value)):
        return "password_too_simple"
    return None


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode("utf-8"), salt=salt, dklen=32, **SCRYPT)
    return "scrypt$%d$%d$%d$%s$%s" % (SCRYPT["n"], SCRYPT["r"], SCRYPT["p"],
                                       base64.b64encode(salt).decode(), base64.b64encode(digest).decode())


def check_password(password: str, stored: str) -> bool:
    try:
        _, n, r, p, salt, digest = str(stored or "").split("$")
        actual = hashlib.scrypt(str(password).encode("utf-8"), salt=base64.b64decode(salt), dklen=32, n=int(n), r=int(r), p=int(p))
        return hmac.compare_digest(actual, base64.b64decode(digest))
    except (ValueError, TypeError):
        return False


class AccountStore:
    def __init__(self, db: sqlite3.Connection, lock: threading.Lock, secret: bytes):
        self.db, self.lock, self.secret = db, lock, secret
        self.failures: dict[str, list[float]] = {}
        with self.lock:
            self.db.execute("""CREATE TABLE IF NOT EXISTS accounts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                phone TEXT UNIQUE, password_hash TEXT, display_name TEXT NOT NULL DEFAULT '',
                note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active',
                subject TEXT NOT NULL UNIQUE, legacy_license_id TEXT UNIQUE,
                must_change_password INTEGER NOT NULL DEFAULT 1, expires_at REAL,
                active_install_id TEXT, device_digest BLOB, device_expires_at REAL,
                limits_json TEXT NOT NULL DEFAULT '{}',
                created_at REAL NOT NULL, last_login_at REAL)""")
            self.db.execute("""CREATE TABLE IF NOT EXISTS account_devices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                account_id INTEGER NOT NULL, install_id TEXT NOT NULL, digest BLOB NOT NULL UNIQUE,
                expires_at REAL NOT NULL, created_at REAL NOT NULL, last_seen_at REAL NOT NULL,
                UNIQUE(account_id, install_id))""")
            self._migrate_locked()
            self.db.commit()

    def _migrate_locked(self):
        columns = {row[1] for row in self.db.execute("PRAGMA table_info(accounts)")}
        if "is_admin" not in columns:
            self.db.execute("ALTER TABLE accounts ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0")
        if "parent_id" not in columns:
            self.db.execute("ALTER TABLE accounts ADD COLUMN parent_id INTEGER")
        if "quota_points" not in columns:
            self.db.execute("ALTER TABLE accounts ADD COLUMN quota_points INTEGER")
        self.db.execute("CREATE INDEX IF NOT EXISTS accounts_parent ON accounts(parent_id)")
        self.db.execute("""CREATE TABLE IF NOT EXISTS account_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT, at REAL NOT NULL, actor TEXT NOT NULL, actor_label TEXT NOT NULL,
            account_id INTEGER, owner_id INTEGER, action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '{}')""")
        self.db.execute("CREATE INDEX IF NOT EXISTS account_events_owner ON account_events(owner_id, id)")
        if "multi_device" in columns:
            return
        # Runs once, in one transaction: every account that exists now is a company account and
        # becomes shared; accounts created after this keep the single-computer default.
        self.db.commit()
        self.db.execute("BEGIN IMMEDIATE")
        try:
            now = time.time()
            self.db.execute("""INSERT OR IGNORE INTO account_devices (account_id, install_id, digest, expires_at, created_at, last_seen_at)
                SELECT id, active_install_id, device_digest, device_expires_at, ?, COALESCE(last_login_at, ?) FROM accounts
                WHERE device_digest IS NOT NULL AND active_install_id IS NOT NULL AND device_expires_at IS NOT NULL""", (now, now))
            self.db.execute("ALTER TABLE accounts ADD COLUMN multi_device INTEGER NOT NULL DEFAULT 0")
            self.db.execute("UPDATE accounts SET multi_device=1")
            self.db.commit()
        except BaseException:
            self.db.rollback()
            raise

    # ---- helpers -------------------------------------------------------------------
    def _digest(self, token: str) -> bytes:
        return hmac.new(self.secret, b"device:" + token.encode("utf-8"), hashlib.sha256).digest()

    def _row(self, where: str, args) -> dict | None:
        self.db.row_factory = sqlite3.Row
        try:
            row = self.db.execute(f"SELECT * FROM accounts WHERE {where}", args).fetchone()
        finally:
            self.db.row_factory = None
        return dict(row) if row else None

    def _usable(self, account: dict | None) -> dict:
        if account is None:
            raise AccountError("account_invalid", 401)
        if account["status"] != "active":
            raise AccountError("account_disabled", 403)
        if account["expires_at"] and account["expires_at"] <= time.time():
            raise AccountError("account_expired", 403)
        if account.get("parent_id"):
            # A sub-account stops with its main account: disabled, expired or gone.
            parent = self._row("id=?", (account["parent_id"],))
            if parent is None or parent["status"] != "active":
                raise AccountError("account_disabled", 403)
            if parent["expires_at"] and parent["expires_at"] <= time.time():
                raise AccountError("account_expired", 403)
        return account

    def usable_subject(self, subject: str) -> bool:
        """For sessions already issued: False once the account (or its main account) is disabled or expired.
        A subject with no account row (an old license session) is left to its own expiry."""
        with self.lock:
            account = self._row("subject=?", (subject,))
            if account is None:
                return True
            try:
                self._usable(account)
            except AccountError:
                return False
            return True

    # ---- audit trail ---------------------------------------------------------------------
    def _label(self, account: dict | None) -> str:
        if not account:
            return "服务器后台"
        return account["phone"] or account["display_name"] or account["subject"][:12]

    def _log_locked(self, actor: str, account: dict | None, action: str, detail: dict | None = None):
        actor_row = self._row("subject=?", (actor,)) if actor else None
        owner = (account.get("parent_id") or account["id"]) if account else None
        self.db.execute("""INSERT INTO account_events (at, actor, actor_label, account_id, owner_id, action, detail)
            VALUES (?,?,?,?,?,?,?)""", (time.time(), actor or "", self._label(actor_row) if actor else "服务器后台",
                                         account["id"] if account else None, owner, action,
                                         json.dumps(detail or {}, ensure_ascii=False)[:2000]))

    def log(self, actor: str, account_id: int | None, action: str, detail: dict | None = None):
        with self.lock:
            account = self._row("id=?", (account_id,)) if account_id else None
            self._log_locked(actor, account, action, detail)
            self.db.commit()

    def _log_login(self, account: dict, install_id: str, method: str, device_last_seen: float | None = None):
        if self.is_demo_account(account):
            return
        if method == "device" and device_last_seen and time.time() - device_last_seen < DEVICE_LOGIN_EVENT_SECONDS:
            return
        self._log_locked(account["subject"], account, "login", {"method": method, "computer": (install_id or "")[-4:].upper()})

    def events(self, subject: str, account_id: int | None = None, before: int | None = None) -> list[dict]:
        """The trail this person may see: everything for an administrator, their own team for a main account."""
        with self.lock:
            me = self._usable(self._row("subject=?", (subject,)))
            where, args = [], []
            if not me["is_admin"]:
                if me["parent_id"] or self.is_demo_account(me):
                    raise AccountError("manager_required", 403)
                where.append("owner_id=?"); args.append(me["id"])
            if account_id:
                where.append("account_id=?"); args.append(int(account_id))
            if before:
                where.append("id<?"); args.append(int(before))
            team = None if me["is_admin"] else {row[0] for row in self.db.execute(
                "SELECT subject FROM accounts WHERE id=? OR parent_id=?", (me["id"], me["id"]))}
            rows = self.db.execute("SELECT e.id, e.at, e.actor_label, e.account_id, e.action, e.detail, a.phone, a.display_name, e.actor "
                                   "FROM account_events e LEFT JOIN accounts a ON a.id=e.account_id"
                                   + (" WHERE " + " AND ".join("e." + part for part in where) if where else "")
                                   + " ORDER BY e.id DESC LIMIT ?", (*args, EVENT_PAGE)).fetchall()
        events = []
        for row in rows:
            actor, detail = row[2], json.loads(row[5] or "{}")
            if team is not None:
                # Customers see that an administrator acted, never who or the operator's own remarks.
                if row[8] not in team:
                    actor = "管理员"
                detail.pop("note", None)
            events.append({"id": row[0], "at": row[1], "actor": actor, "accountId": row[3], "action": row[4],
                           "detail": detail, "account": row[6] or row[7] or ""})
        return events

    # ---- teams -----------------------------------------------------------------------------
    def role(self, subject: str) -> str:
        with self.lock:
            account = self._row("subject=?", (subject,))
        if not account or self.is_demo_account(account):
            return "none"
        if account["is_admin"]:
            return "admin"
        return "member" if account["parent_id"] else "owner"

    def _managed_locked(self, actor: str, account_id: int) -> tuple[dict, dict]:
        """The acting manager and the account they may manage, or a refusal. An administrator manages every
        customer account; a main account manages itself (read-only here) and its own sub-accounts."""
        me = self._usable(self._row("subject=?", (actor,)))
        target = self._row("id=?", (account_id,))
        if target is None:
            raise AccountError("account_not_found", 404)
        if me["is_admin"]:
            return me, target
        if me["parent_id"] or self.is_demo_account(me):
            raise AccountError("manager_required", 403)
        if target["parent_id"] != me["id"]:
            # Someone else's account looks the same as one that does not exist.
            raise AccountError("account_not_found", 404)
        return me, target

    def ids_by_subject(self, subjects) -> dict:
        subjects = list(set(subjects))
        if not subjects:
            return {}
        with self.lock:
            return dict(self.db.execute("SELECT subject, id FROM accounts WHERE subject IN (" + ",".join("?" for _ in subjects) + ")", subjects).fetchall())

    def managed(self, actor: str, account_id: int) -> dict:
        with self.lock:
            return self._managed_locked(actor, int(account_id))[1]

    def team(self, subject: str, usable: bool = True) -> tuple[dict, list[dict]]:
        """A main account and its sub-accounts (for the main account itself, or for a sub-account's view of its pool)."""
        with self.lock:
            me = self._row("subject=?", (subject,))
            if usable:
                self._usable(me)  # an expired account can still be looked up to be topped up
            owner = self._row("id=?", (me["parent_id"],)) if me["parent_id"] else me
            self.db.row_factory = sqlite3.Row
            try:
                members = [dict(row) for row in self.db.execute("SELECT * FROM accounts WHERE parent_id=? ORDER BY created_at", (owner["id"],))]
            finally:
                self.db.row_factory = None
        return owner, members

    def _expiry_within_owner(self, owner: dict, expires_at):
        # None means "until the main account ends" (_usable stops it then), so a renewed main account carries its team.
        if owner["expires_at"] and expires_at is not None and expires_at > owner["expires_at"]:
            raise AccountError("expires_after_owner")

    def create_member(self, actor: str, owner_id: int, phone, password, display_name="", note="", expires_at=None, quota=None) -> dict:
        """A sub-account under a main account: by that main account, or by an administrator for any main account."""
        phone = str(phone or "").strip()
        if not PHONE.fullmatch(phone):
            raise AccountError("phone_invalid")
        problem = password_problem(password)
        if problem:
            raise AccountError(problem)
        quota = self._quota_value(quota)
        if expires_at is not None and (isinstance(expires_at, bool) or not isinstance(expires_at, (int, float)) or expires_at <= 0):
            raise AccountError("expires_invalid")
        with self.lock:
            me = self._usable(self._row("subject=?", (actor,)))
            owner = self._row("id=?", (owner_id,))
            if owner is None or owner["parent_id"] or owner["is_admin"] or self.is_demo_account(owner) or not owner["phone"]:
                raise AccountError("owner_invalid")
            if not me["is_admin"] and me["id"] != owner["id"]:
                raise AccountError("manager_required", 403)
            self._expiry_within_owner(owner, expires_at)
            if self.db.execute("SELECT COUNT(*) FROM accounts WHERE parent_id=?", (owner["id"],)).fetchone()[0] >= MEMBER_LIMIT:
                raise AccountError("member_limit")
            if self._row("phone=?", (phone,)):
                raise AccountError("phone_taken", 409)
            self.db.execute("""INSERT INTO accounts (phone, password_hash, display_name, note, subject, must_change_password, expires_at,
                parent_id, quota_points, created_at) VALUES (?,?,?,?,?,1,?,?,?,?)""",
                (phone, hash_password(password), str(display_name or "")[:40], str(note or "")[:200], "acct_" + uuid.uuid4().hex,
                 expires_at, owner["id"], quota, time.time()))
            account = self._row("phone=?", (phone,))
            self._log_locked(actor, account, "create_member", {"phone": phone, "quota": quota, "expiresAt": expires_at})
            self.db.commit()
            return account

    @staticmethod
    def _quota_value(quota):
        if quota is None:
            return None
        if isinstance(quota, bool) or not isinstance(quota, int) or not 0 <= quota <= MAX_QUOTA_POINTS:
            raise AccountError("quota_invalid")
        return quota

    def set_quota(self, actor: str, account_id: int, quota) -> dict:
        quota = self._quota_value(quota)
        with self.lock:
            _, target = self._managed_locked(actor, int(account_id))
            if not target["parent_id"]:
                raise AccountError("quota_members_only")
            self.db.execute("UPDATE accounts SET quota_points=? WHERE id=?", (quota, target["id"]))
            self._log_locked(actor, target, "quota", {"from": target["quota_points"], "to": quota})
            self.db.commit()
            return self._row("id=?", (target["id"],))

    def _throttled(self, key: str, limit: int = FAILED_LOGIN_LIMIT) -> bool:
        now = time.time()
        recent = [moment for moment in self.failures.get(key, []) if now - moment < FAILED_LOGIN_WINDOW]
        if recent:
            self.failures[key] = recent
        else:
            self.failures.pop(key, None)
        return len(recent) >= limit

    def _bind_device(self, account: dict, install_id: str) -> str:
        """A single-device account keeps only the newest computer; a shared one adds it to the list."""
        token, now = secrets.token_urlsafe(48), time.time()
        if account["multi_device"]:
            self.db.execute("DELETE FROM account_devices WHERE account_id=? AND (install_id=? OR expires_at<=?)", (account["id"], install_id, now))
        else:
            self.db.execute("DELETE FROM account_devices WHERE account_id=?", (account["id"],))
        self.db.execute("""INSERT INTO account_devices (account_id, install_id, digest, expires_at, created_at, last_seen_at)
            VALUES (?,?,?,?,?,?)""", (account["id"], install_id, self._digest(token), now + DEVICE_TTL_SECONDS, now, now))
        self.db.execute("UPDATE accounts SET last_login_at=? WHERE id=?", (now, account["id"]))
        self.db.commit()
        return token

    def _clear_devices(self, account_id: int):
        self.db.execute("DELETE FROM account_devices WHERE account_id=?", (account_id,))

    @staticmethod
    def is_demo_account(account: dict | None) -> bool:
        return bool(account) and account.get("subject") == DEMO_SUBJECT

    @staticmethod
    def public(account: dict) -> dict:
        # id is the identity the desktop keys local data on (a converted license keeps its license id).
        demo = AccountStore.is_demo_account(account)
        return {"id": account["subject"], "phone": account["phone"] or "", "displayName": account["display_name"],
                "mustChangePassword": bool(account["must_change_password"]) and not demo,
                "setupRequired": not account["phone"] and not demo,
                "expiresAt": account["expires_at"],
                "isAdmin": bool(account["is_admin"]),
                "isOwner": not demo and not account["is_admin"] and not account.get("parent_id") and bool(account["phone"]),
                "isMember": bool(account.get("parent_id")),
                "demo": demo}

    def is_demo(self, subject) -> bool:
        return subject == DEMO_SUBJECT

    def login_demo(self, install_id: str, client: str) -> tuple[dict, str]:
        """免费体验: no password. Limited per client address so the endpoint cannot be hammered."""
        with self.lock:
            key = "demo:" + client
            if self._throttled(key, DEMO_LOGINS_PER_CLIENT):
                raise AccountError("login_throttled", 429)
            self.failures.setdefault(key, []).append(time.time())
            account = self._row("subject=?", (DEMO_SUBJECT,))
            if account is None:
                now = time.time()
                self.db.execute("""INSERT INTO accounts (phone, password_hash, display_name, note, status, subject,
                    must_change_password, limits_json, multi_device, created_at)
                    VALUES (NULL, '', '体验账号', '登录页「免费体验」，只能看示例、不能用算力', 'active', ?, 0, '{"demo":true}', 1, ?)""",
                    (DEMO_SUBJECT, now))
                self.db.commit()
                account = self._row("subject=?", (DEMO_SUBJECT,))
            # An administrator can still switch the trial off by disabling this account.
            account = self._usable(account)
            now = time.time()
            known = self.db.execute("SELECT 1 FROM account_devices WHERE account_id=? AND install_id=?",
                                    (account["id"], install_id)).fetchone()
            if not known:
                self.db.execute("DELETE FROM account_devices WHERE account_id=? AND expires_at<=?", (account["id"], now))
                count = self.db.execute("SELECT COUNT(*) FROM account_devices WHERE account_id=?", (account["id"],)).fetchone()[0]
                if count >= DEMO_DEVICE_LIMIT:
                    self.db.execute("""DELETE FROM account_devices WHERE id IN (SELECT id FROM account_devices
                        WHERE account_id=? AND last_seen_at<? ORDER BY last_seen_at, id LIMIT ?)""",
                        (account["id"], now - DEMO_DEVICE_IDLE_SECONDS, count - DEMO_DEVICE_LIMIT + 1))
                    count = self.db.execute("SELECT COUNT(*) FROM account_devices WHERE account_id=?", (account["id"],)).fetchone()[0]
                    if count >= DEMO_DEVICE_LIMIT:
                        self.db.commit()
                        raise AccountError("login_throttled", 429)
            return account, self._bind_device(account, install_id)

    # ---- customer logins -------------------------------------------------------------
    def login_password(self, phone, password, install_id: str, client: str) -> tuple[dict, str]:
        phone = str(phone or "").strip()
        if not PHONE.fullmatch(phone) or not isinstance(password, str):
            raise AccountError("account_invalid", 401)
        with self.lock:
            if self._throttled("phone:" + phone) or self._throttled("client:" + client, FAILED_LOGIN_CLIENT_LIMIT):
                raise AccountError("login_throttled", 429)
            account = self._row("phone=?", (phone,))
            if account is None or not check_password(password, account["password_hash"]):
                for key in ("phone:" + phone, "client:" + client):
                    self.failures.setdefault(key, []).append(time.time())
                raise AccountError("account_invalid", 401)
            self.failures.pop("phone:" + phone, None)
            account = self._usable(account)
            self._log_login(account, install_id, "password")
            return account, self._bind_device(account, install_id)

    def login_device(self, token, install_id: str) -> dict:
        if not isinstance(token, str) or not DEVICE_TOKEN.fullmatch(token):
            raise AccountError("device_invalid", 401)
        with self.lock:
            device = self.db.execute("SELECT id, account_id, install_id, expires_at FROM account_devices WHERE digest=?",
                                     (self._digest(token),)).fetchone()
            if device is None:
                # The token was removed: another computer took over, or this one was signed out.
                raise AccountError("account_signed_in_elsewhere", 401)
            if device[2] != install_id or device[3] <= time.time():
                raise AccountError("device_invalid", 401)
            account = self._usable(self._row("id=?", (device[1],)))
            now = time.time()
            last_seen = self.db.execute("SELECT last_seen_at FROM account_devices WHERE id=?", (device[0],)).fetchone()[0]
            self._log_login(account, install_id, "device", last_seen)
            self.db.execute("UPDATE account_devices SET last_seen_at=? WHERE id=?", (now, device[0]))
            self.db.execute("UPDATE accounts SET last_login_at=? WHERE id=?", (now, account["id"]))
            self.db.commit()
            return account

    def login_license(self, license_id: str, license_expires: float, install_id: str, bind: bool = True) -> tuple[dict, str]:
        """Transition only: a license seen for the first time becomes an account to set up.
        Once the customer has chosen a phone and password, the license no longer logs in.
        bind=False is for clients older than accounts: they never keep a device token, so they
        must not take the binding away from an updated computer sharing the same license."""
        with self.lock:
            account = self._row("legacy_license_id=?", (license_id,))
            if account is None:
                self.db.execute("""INSERT INTO accounts (subject, legacy_license_id, must_change_password, expires_at, created_at)
                    VALUES (?,?,1,?,?)""", (license_id, license_id, license_expires, time.time()))
                self.db.commit()
                account = self._row("legacy_license_id=?", (license_id,))
            if account["phone"]:
                raise AccountError("account_use_password", 401)
            account = self._usable(account)
            return account, self._bind_device(account, install_id) if bind else ""

    def setup(self, subject: str, phone, password) -> dict:
        """A converted license chooses its phone and password once."""
        if self.is_demo(subject):
            raise AccountError("demo_account", 403)
        phone = str(phone or "").strip()
        if not PHONE.fullmatch(phone):
            raise AccountError("phone_invalid")
        problem = password_problem(password)
        if problem:
            raise AccountError(problem)
        with self.lock:
            account = self._usable(self._row("subject=?", (subject,)))
            if account["phone"]:
                raise AccountError("account_already_set_up", 409)
            if self._row("phone=?", (phone,)):
                raise AccountError("phone_taken", 409)
            self.db.execute("UPDATE accounts SET phone=?, password_hash=?, must_change_password=0 WHERE id=?",
                            (phone, hash_password(password), account["id"]))
            self.db.commit()
            return self._row("id=?", (account["id"],))

    def change_password(self, subject: str, current, new, keep_install: str = "") -> dict:
        if self.is_demo(subject):
            raise AccountError("demo_account", 403)
        problem = password_problem(new)
        if problem:
            raise AccountError(problem)
        with self.lock:
            account = self._usable(self._row("subject=?", (subject,)))
            if not account["phone"] or not check_password(current, account["password_hash"]):
                raise AccountError("password_wrong", 403)
            if check_password(new, account["password_hash"]):
                raise AccountError("password_unchanged")
            self.db.execute("UPDATE accounts SET password_hash=?, must_change_password=0 WHERE id=?",
                            (hash_password(new), account["id"]))
            # A new password also ends every other computer's sign-in; the one changing it stays.
            if keep_install:
                self.db.execute("DELETE FROM account_devices WHERE account_id=? AND install_id!=?", (account["id"], keep_install))
            self.db.commit()
            return self._row("id=?", (account["id"],))

    def by_subject(self, subject: str) -> dict | None:
        with self.lock:
            return self._row("subject=?", (subject,))

    def verify_admin_password(self, subject: str, password) -> dict:
        """Opening account management asks for the password again. Failures count per administrator:
        behind the proxy every client address is the same, so a shared bucket would lock out all customers."""
        with self.lock:
            account = self._usable(self._row("subject=?", (subject,)))
            # Administrators and main accounts (for their own team) unlock management with their password.
            if not account["is_admin"] and (account["parent_id"] or self.is_demo_account(account) or not account["phone"]):
                raise AccountError("admin_required", 403)
            key = "admin:" + subject
            if self._throttled(key):
                raise AccountError("login_throttled", 429)
            if not isinstance(password, str) or not check_password(password, account["password_hash"]):
                self.failures.setdefault(key, []).append(time.time())
                raise AccountError("password_wrong", 403)
            self.failures.pop(key, None)
            return account

    def is_admin(self, subject: str) -> bool:
        with self.lock:
            account = self._row("subject=?", (subject,))
        return bool(account and account["status"] == "active" and account["is_admin"]
                    and not (account["expires_at"] and account["expires_at"] <= time.time()))

    # ---- administration ------------------------------------------------------------------
    def admin_subject(self, account_id: int) -> str:
        with self.lock:
            account = self._row("id=?", (account_id,))
        if account is None:
            raise AccountError("account_not_found", 404)
        return account["subject"]

    def admin_list(self, usage, owner_id: int | None = None) -> list[dict]:
        """Every account, or (owner_id) one main account and its sub-accounts."""
        with self.lock:
            self.db.row_factory = sqlite3.Row
            try:
                rows = [dict(row) for row in (self.db.execute("SELECT * FROM accounts WHERE id=? OR parent_id=? ORDER BY parent_id IS NOT NULL, created_at",
                                                              (owner_id, owner_id)) if owner_id else
                                              self.db.execute("SELECT * FROM accounts ORDER BY created_at DESC"))]
            finally:
                self.db.row_factory = None
            devices: dict[int, list[dict]] = {}
            for device in self.db.execute("""SELECT id, account_id, install_id, created_at, last_seen_at FROM account_devices
                WHERE expires_at>? ORDER BY last_seen_at DESC""", (time.time(),)):
                devices.setdefault(device[1], []).append({"id": device[0], "label": device[2][-4:].upper(), "createdAt": device[3], "lastSeenAt": device[4]})
        return [{"id": row["id"], "phone": row["phone"] or "", "displayName": row["display_name"], "note": row["note"],
                 "status": row["status"], "converted": bool(row["legacy_license_id"]), "setUp": bool(row["phone"]),
                 "mustChangePassword": bool(row["must_change_password"]), "expiresAt": row["expires_at"],
                 "createdAt": row["created_at"], "lastLoginAt": row["last_login_at"],
                 "deviceActive": bool(devices.get(row["id"])), "devices": devices.get(row["id"], []),
                 "multiDevice": bool(row["multi_device"]), "isAdmin": bool(row["is_admin"]),
                 "parentId": row["parent_id"], "quotaPoints": row["quota_points"], "subject": row["subject"],
                 "limits": json.loads(row["limits_json"] or "{}"),
                 "usage": usage(row["subject"])} for row in rows]

    def admin_create(self, phone, password, display_name="", note="", expires_at=None) -> dict:
        phone = str(phone or "").strip()
        if not PHONE.fullmatch(phone):
            raise AccountError("phone_invalid")
        problem = password_problem(password)
        if problem:
            raise AccountError(problem)
        with self.lock:
            if self._row("phone=?", (phone,)):
                raise AccountError("phone_taken", 409)
            self.db.execute("""INSERT INTO accounts (phone, password_hash, display_name, note, subject, must_change_password, expires_at, created_at)
                VALUES (?,?,?,?,?,1,?,?)""", (phone, hash_password(password), str(display_name or "")[:40], str(note or "")[:200],
                                              "acct_" + uuid.uuid4().hex, expires_at, time.time()))
            self.db.commit()
            return self._row("phone=?", (phone,))

    def admin_reset_password(self, account_id: int, password) -> dict:
        problem = password_problem(password)
        if problem:
            raise AccountError(problem)
        with self.lock:
            account = self._row("id=?", (account_id,))
            if account is None or not account["phone"]:
                raise AccountError("account_not_found", 404)
            # A reset signs every device out; the customer must choose a new password at next login.
            self.db.execute("UPDATE accounts SET password_hash=?, must_change_password=1 WHERE id=?", (hash_password(password), account_id))
            self._clear_devices(account_id)
            self.db.commit()
            return self._row("id=?", (account_id,))

    def admin_set_status(self, account_id: int, status: str) -> dict:
        if status not in {"active", "disabled"}:
            raise AccountError("status_invalid")
        with self.lock:
            if self._row("id=?", (account_id,)) is None:
                raise AccountError("account_not_found", 404)
            self.db.execute("UPDATE accounts SET status=? WHERE id=?", (status, account_id))
            if status == "disabled":
                self._clear_devices(account_id)
            self.db.commit()
            return self._row("id=?", (account_id,))

    def admin_sign_out(self, account_id: int) -> dict:
        with self.lock:
            if self._row("id=?", (account_id,)) is None:
                raise AccountError("account_not_found", 404)
            self._clear_devices(account_id)
            self.db.commit()
            return self._row("id=?", (account_id,))

    def admin_set_multi_device(self, account_id: int, enabled) -> tuple[dict, str | None]:
        """Back to one computer: the most recently used one stays. Returns the install that stays."""
        if not isinstance(enabled, bool):
            raise AccountError("multi_device_invalid")
        with self.lock:
            if self._row("id=?", (account_id,)) is None:
                raise AccountError("account_not_found", 404)
            self.db.execute("UPDATE accounts SET multi_device=? WHERE id=?", (int(enabled), account_id))
            kept = None
            if not enabled:
                row = self.db.execute("""SELECT id, install_id FROM account_devices WHERE account_id=?
                    ORDER BY last_seen_at DESC, id DESC LIMIT 1""", (account_id,)).fetchone()
                self.db.execute("DELETE FROM account_devices WHERE account_id=? AND id!=?", (account_id, row[0] if row else -1))
                kept = row[1] if row else ""
            self.db.commit()
            return self._row("id=?", (account_id,)), kept

    def admin_remove_device(self, account_id: int, device_id) -> tuple[dict, str]:
        if type(device_id) is not int:
            raise AccountError("device_not_found", 404)
        with self.lock:
            row = self.db.execute("SELECT install_id FROM account_devices WHERE id=? AND account_id=?", (device_id, account_id)).fetchone()
            if row is None:
                raise AccountError("device_not_found", 404)
            self.db.execute("DELETE FROM account_devices WHERE id=?", (device_id,))
            self.db.commit()
            return self._row("id=?", (account_id,)), row[0]

    def admin_set_expiry(self, account_id: int, expires_at) -> dict:
        if expires_at is not None and (isinstance(expires_at, bool) or not isinstance(expires_at, (int, float)) or expires_at <= 0):
            raise AccountError("expires_invalid")
        with self.lock:
            account = self._row("id=?", (account_id,))
            if account is None:
                raise AccountError("account_not_found", 404)
            if account["parent_id"]:
                owner = self._row("id=?", (account["parent_id"],))
                if owner:
                    self._expiry_within_owner(owner, expires_at)
            self.db.execute("UPDATE accounts SET expires_at=? WHERE id=?", (expires_at, account_id))
            self.db.commit()
            return self._row("id=?", (account_id,))

    def admin_set_admin(self, account_id: int, enabled) -> dict:
        if not isinstance(enabled, bool):
            raise AccountError("admin_invalid")
        with self.lock:
            account = self._row("id=?", (account_id,))
            if account is None:
                raise AccountError("account_not_found", 404)
            if enabled and not account["phone"]:
                raise AccountError("admin_needs_phone")
            self.db.execute("UPDATE accounts SET is_admin=? WHERE id=?", (int(enabled), account_id))
            self.db.commit()
            return self._row("id=?", (account_id,))
