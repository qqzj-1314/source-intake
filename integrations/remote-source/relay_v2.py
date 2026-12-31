"""v2 multi-route ciphertext relay. Python stdlib + SQLite only; loopback listener behind HTTPS gateway; zero plaintext secrets."""
import argparse
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

ROOT = "/source-exchange/v2"
PUSH_RETENTION = "until_ack"
MAX_BODY = 24 * 1024 * 1024
MAX_META_LINE = 512 * 1024
HEX16_RE = re.compile(r"^[0-9a-f]{16}$")
HEX32_RE = re.compile(r"^[0-9a-f]{32}$")
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")
ADMIN_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{24,128}$")
HEX24_RE = re.compile(r"^[0-9a-f]{24}$")
APP_ID_RE = HEX24_RE
GRANT_ALG = "X25519-HKDF-SHA256-AESGCM"
APP_STATUSES = ("pending", "approved", "rejected", "expired", "cancelled")
APP_FORBIDDEN_KEYS = {
    "url", "baseUrl", "atelier", "atelierUrl", "dbUrl", "dbAddress", "user", "username",
    "password", "dbPassword", "routeKey", "privateKey", "xPriv", "sPriv", "signPriv", "devicePriv",
    "patterns", "files", "auditFiles", "source", "sourceCode", "plaintext", "adminToken",
}
APP_ALLOWED_FIELDS = {
    "appSecretHash", "hospital", "campus", "environment", "namespace", "deviceName",
    "devicePk", "signPk", "policySha256", "policySummary",
}
VCODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
NS_RE = re.compile(r"^[\w%\-]{1,100}$", re.UNICODE)
CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")

SCHEMA = """
CREATE TABLE IF NOT EXISTS routes (
    route_id TEXT PRIMARY KEY,
    hospital TEXT NOT NULL,
    campus TEXT NOT NULL,
    environment TEXT NOT NULL,
    namespace TEXT NOT NULL,
    label TEXT NOT NULL,
    policy_sha256 TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS route_tokens (
    token_hash TEXT PRIMARY KEY,
    route_id TEXT NOT NULL,
    role TEXT NOT NULL,
    label TEXT NOT NULL,
    created_at REAL NOT NULL,
    revoked_at REAL
);
CREATE INDEX IF NOT EXISTS idx_route_tokens_route ON route_tokens(route_id);
CREATE TABLE IF NOT EXISTS devices (
    device_id TEXT PRIMARY KEY,
    route_id TEXT NOT NULL,
    name TEXT NOT NULL,
    agent_token_hash TEXT NOT NULL UNIQUE,
    policy_sha256 TEXT NOT NULL,
    version TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL,
    last_seen REAL,
    disabled INTEGER NOT NULL DEFAULT 0,
    revoked_at REAL
);
CREATE INDEX IF NOT EXISTS idx_devices_route ON devices(route_id);
CREATE TABLE IF NOT EXISTS pairing_tickets (
    token_hash TEXT PRIMARY KEY,
    route_id TEXT NOT NULL,
    policy_sha256 TEXT NOT NULL,
    created_at REAL NOT NULL,
    expires_at REAL NOT NULL,
    used_at REAL,
    device_id TEXT
);
CREATE TABLE IF NOT EXISTS tasks (
    route_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at REAL NOT NULL,
    expires_at REAL NOT NULL,
    request_cipher BLOB,
    request_sha256 TEXT NOT NULL,
    lease_token_hash TEXT,
    lease_expires_at REAL,
    attempts INTEGER NOT NULL DEFAULT 0,
    outcome TEXT,
    result_cipher BLOB,
    result_sha256 TEXT,
    finished_at REAL,
    result_expires_at REAL,
    confirmed_at REAL,
    requester_hash TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (route_id, task_id)
);
CREATE INDEX IF NOT EXISTS idx_tasks_claim ON tasks(route_id, device_id, status, created_at);
CREATE TABLE IF NOT EXISTS push_receivers (
    device_id TEXT PRIMARY KEY REFERENCES devices(device_id) ON DELETE CASCADE,
    requester_hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS push_inbox (
    route_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    file_count INTEGER NOT NULL,
    total_bytes INTEGER NOT NULL,
    PRIMARY KEY (route_id, task_id),
    FOREIGN KEY(route_id,task_id) REFERENCES tasks(route_id,task_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    route_id TEXT,
    device_id TEXT,
    task_id TEXT,
    detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_route_ts ON audit(route_id, ts);
CREATE TABLE IF NOT EXISTS admin_identities (
    token_hash TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    created_at REAL NOT NULL,
    revoked_at REAL
);
CREATE INDEX IF NOT EXISTS idx_admin_identities_label ON admin_identities(label);
CREATE TABLE IF NOT EXISTS applications (
    app_id TEXT PRIMARY KEY,
    app_secret_hash TEXT NOT NULL UNIQUE,
    request_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    stage TEXT NOT NULL DEFAULT '',
    hospital TEXT NOT NULL,
    campus TEXT NOT NULL,
    environment TEXT NOT NULL,
    namespace TEXT NOT NULL,
    device_name TEXT NOT NULL,
    device_pk TEXT NOT NULL,
    sign_pk TEXT NOT NULL,
    device_fingerprint TEXT NOT NULL,
    policy_sha256 TEXT NOT NULL,
    policy_summary TEXT NOT NULL,
    verification_code TEXT NOT NULL,
    route_id TEXT,
    approved_device_id TEXT,
    standard_name TEXT NOT NULL DEFAULT '',
    identity_label TEXT NOT NULL DEFAULT '',
    decision_reason TEXT NOT NULL DEFAULT '',
    approval_id TEXT NOT NULL DEFAULT '',
    replaces_device_id TEXT NOT NULL DEFAULT '',
    pending_agent_token_hash TEXT NOT NULL DEFAULT '',
    pending_requester_token_hash TEXT NOT NULL DEFAULT '',
    pending_requester_label TEXT NOT NULL DEFAULT '',
    prepared_admin_token_hash TEXT NOT NULL DEFAULT '',
    grant_envelope TEXT,
    created_at REAL NOT NULL,
    expires_at REAL NOT NULL,
    reviewed_at REAL,
    completed_at REAL,
    last_poll_at REAL
);
CREATE INDEX IF NOT EXISTS idx_apps_status_created ON applications(status, created_at);
"""

SCHEMA_INDEXES = """
CREATE INDEX IF NOT EXISTS idx_devices_sign_pk ON devices(sign_pk);
CREATE INDEX IF NOT EXISTS idx_apps_device_fp ON applications(device_fingerprint, status);
"""


class ApiError(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def new_token():
    return secrets.token_urlsafe(32)


def digest_text(value):
    return hashlib.sha256(value.encode("ascii")).hexdigest()


def _label(value, name, max_len=100):
    if not isinstance(value, str) or not value.strip() or value != value.strip() or len(value) > max_len or CONTROL_RE.search(value):
        raise ValueError(f"{name} 须为 1 至 {max_len} 字符的无首尾空格可见文本")
    return value


def grant_aad(app_id, route_id, device_id, policy_sha256, approval_id):
    return f"si-v21/grant/{app_id}/{route_id}/{device_id}/{policy_sha256}/{approval_id}"


def _b64_fixed(value, nbytes, name):
    if not isinstance(value, str):
        raise ValueError(f"{name} 格式无效")
    try:
        raw = base64.b64decode(value, validate=True)
    except Exception:
        raise ValueError(f"{name} Base64 编码无效") from None
    if len(raw) != nbytes or base64.b64encode(raw).decode("ascii") != value:
        raise ValueError(f"{name} 长度或编码无效（须为 {nbytes} 字节规范 Base64）")
    return raw


def _reason_text(value, name="原因", max_len=300, required=True):
    if not isinstance(value, str):
        raise ValueError(f"{name}格式无效")
    text = value.strip()
    if (required and not text) or len(text) > max_len or CONTROL_RE.search(text):
        raise ValueError(f"{name}须为 1 至 {max_len} 字符无控制字符文本" if required else f"{name}过长或含控制字符")
    return text


def _vcode_norm(value):
    return str(value or "").upper().replace("-", "").replace(" ", "")


class Store:
    def __init__(self, db_path, clock=None, online_window=45.0, lease_seconds=300.0, max_task_ttl=1800,
                 result_ttl=900.0, max_attempts=3, max_queue=64, max_req_cipher=512 * 1024,
                 max_res_cipher=23 * 1024 * 1024, retention_seconds=86400.0,
                 poll_min_interval=2.5, app_ttl_seconds=86400, app_rate_per_device=6, app_rate_per_ip=30,
                 app_rate_global=120, max_pending_apps=500):
        self.db_path = str(db_path)
        self.clock = clock or time.time
        self.online_window = float(online_window)
        self.lease_seconds = float(lease_seconds)
        self.max_task_ttl = int(max_task_ttl)
        self.result_ttl = float(result_ttl)
        self.max_attempts = int(max_attempts)
        self.max_queue = int(max_queue)
        self.max_req_cipher = int(max_req_cipher)
        self.max_res_cipher = int(max_res_cipher)
        self.retention_seconds = float(retention_seconds)
        self.poll_min_interval = float(poll_min_interval)
        self.app_ttl_seconds = int(app_ttl_seconds)
        self.app_rate_per_device = int(app_rate_per_device)
        self.app_rate_per_ip = int(app_rate_per_ip)
        self.app_rate_global = int(app_rate_global)
        self.max_pending_apps = int(max_pending_apps)
        self._rate_lock = threading.Lock()
        self._rate_buckets = {}
        self._init_lock = threading.Lock()
        self.init_schema()

    def now(self):
        return float(self.clock())

    def _connect(self):
        conn = sqlite3.connect(self.db_path, timeout=15, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA busy_timeout=15000")
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    def init_schema(self):
        with self._init_lock:
            Path(self.db_path).parent.mkdir(parents=True, exist_ok=True)
            conn = self._connect()
            try:
                conn.execute("PRAGMA journal_mode=WAL")
                conn.executescript(SCHEMA)
                cols = {r[1] for r in conn.execute("PRAGMA table_info(tasks)").fetchall()}
                if "requester_hash" not in cols:
                    conn.execute("ALTER TABLE tasks ADD COLUMN requester_hash TEXT NOT NULL DEFAULT ''")
                rcols = {r[1] for r in conn.execute("PRAGMA table_info(routes)").fetchall()}
                for name, decl in (("alias", "TEXT NOT NULL DEFAULT ''"), ("source", "TEXT NOT NULL DEFAULT 'admin'"),
                                   ("app_id", "TEXT NOT NULL DEFAULT ''")):
                    if name not in rcols:
                        conn.execute(f"ALTER TABLE routes ADD COLUMN {name} {decl}")
                dcols = {r[1] for r in conn.execute("PRAGMA table_info(devices)").fetchall()}
                for name, decl in (("sign_pk", "TEXT NOT NULL DEFAULT ''"), ("device_fingerprint", "TEXT NOT NULL DEFAULT ''"),
                                   ("app_id", "TEXT NOT NULL DEFAULT ''"), ("identity_label", "TEXT NOT NULL DEFAULT ''")):
                    if name not in dcols:
                        conn.execute(f"ALTER TABLE devices ADD COLUMN {name} {decl}")
                acols = {r[1] for r in conn.execute("PRAGMA table_info(applications)").fetchall()}
                for name, decl in (
                    ("pending_agent_token_hash", "TEXT NOT NULL DEFAULT ''"),
                    ("pending_requester_token_hash", "TEXT NOT NULL DEFAULT ''"),
                    ("pending_requester_label", "TEXT NOT NULL DEFAULT ''"),
                    ("prepared_admin_token_hash", "TEXT NOT NULL DEFAULT ''"),
                ):
                    if name not in acols:
                        conn.execute(f"ALTER TABLE applications ADD COLUMN {name} {decl}")
                # Scrub any legacy plaintext temp token columns from earlier dev builds and truncate WAL afterwards.
                legacy_set = [c for c in ("pending_agent_token", "pending_requester_token") if c in acols]
                if legacy_set:
                    conn.execute("UPDATE applications SET " + ", ".join(f"{c}=NULL" for c in legacy_set))
                # A device push is an inbox message, not a queued read. Retain
                # existing uncollected 2.2 messages as well as new ones until ACK.
                # Do not revive purged rows or extend ordinary pull results.
                conn.execute(
                    "UPDATE tasks SET result_expires_at=NULL WHERE status='succeeded' "
                    "AND result_cipher IS NOT NULL AND result_expires_at IS NOT NULL "
                    "AND (route_id,task_id) IN (SELECT route_id,task_id FROM push_inbox)")
                conn.executescript(SCHEMA_INDEXES)
                conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            finally:
                conn.close()

    @contextmanager
    def _tx(self, write=True):
        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield conn
            conn.execute("COMMIT")
        except Exception:
            try:
                conn.execute("ROLLBACK")
            except sqlite3.Error:
                pass
            raise
        finally:
            conn.close()

    def _audit(self, conn, action, actor, route_id=None, device_id=None, task_id=None, detail=None, now=None):
        payload = json.dumps(detail or {}, ensure_ascii=False, separators=(",", ":"))
        if len(payload.encode("utf-8")) > 65536:
            payload = json.dumps({"truncated": True}, separators=(",", ":"))
        conn.execute("INSERT INTO audit(ts,actor,action,route_id,device_id,task_id,detail) VALUES(?,?,?,?,?,?,?)",
                     (now if now is not None else self.now(), str(actor)[:120], action, route_id, device_id, task_id, payload))

    def _route_public(self, row):
        alias = row["alias"] if "alias" in row.keys() else ""
        return {
            "routeId": row["route_id"], "hospital": row["hospital"], "campus": row["campus"],
            "environment": row["environment"], "namespace": row["namespace"], "label": row["label"],
            "status": row["status"], "policySha256": row["policy_sha256"], "alias": alias or "",
            "standardName": alias or row["hospital"],
        }

    def create_route(self, hospital, campus, environment, namespace, label="", policy_sha256="", requester_label="default",
                     alias="", source="admin", app_id=""):
        for v, n in ((hospital, "医院"), (environment, "环境"), (campus, "院区")):
            _label(v, n)
        if campus is None:
            raise ValueError("院区不能为空")
        if not isinstance(namespace, str) or not NS_RE.fullmatch(namespace):
            raise ValueError("命名空间格式无效")
        if not HEX64_RE.fullmatch(policy_sha256 or ""):
            raise ValueError("策略指纹须为 64 位小写十六进制 SHA-256")
        label = _label(label or hospital, "路由名称")
        requester_label = _label(requester_label, "请求方标识")
        route_id = secrets.token_hex(8)
        token = new_token()
        now = self.now()
        with self._tx() as conn:
            conn.execute("INSERT INTO routes(route_id,hospital,campus,environment,namespace,label,policy_sha256,status,created_at,alias,source,app_id) "
                         "VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                         (route_id, hospital, campus or "-", environment, namespace, label, policy_sha256, "active", now,
                          alias or "", source, app_id or ""))
            conn.execute("INSERT INTO route_tokens VALUES(?,?,?,?,?,NULL)",
                         (digest_text(token), route_id, "requester", requester_label, now))
            self._audit(conn, "route.created", "admin", route_id=route_id, detail={"label": label, "requesterLabel": requester_label}, now=now)
        return {
            "routeId": route_id, "requesterToken": token, "requesterLabel": requester_label,
            "hospital": hospital, "campus": campus, "environment": environment,
            "namespace": namespace, "policySha256": policy_sha256,
        }

    def add_requester(self, route_id, label):
        label = _label(label, "请求方标识")
        token = new_token()
        now = self.now()
        with self._tx() as conn:
            route = conn.execute("SELECT route_id FROM routes WHERE route_id=?", (route_id,)).fetchone()
            if not route:
                raise ApiError(404, "ROUTE_NOT_FOUND", "路由不存在")
            conn.execute("INSERT INTO route_tokens VALUES(?,?,?,?,?,NULL)",
                         (digest_text(token), route_id, "requester", label, now))
            self._audit(conn, "requester.added", "admin", route_id=route_id, detail={"requesterLabel": label}, now=now)
        return token

    def _purge_tasks_tx(self, conn, where_sql, args, now, reason):
        rows = conn.execute(
            f"SELECT route_id, device_id, task_id FROM tasks WHERE ({where_sql}) AND status IN ('queued','leased','succeeded','failed')",
            args).fetchall()
        for r in rows:
            conn.execute("UPDATE tasks SET status='cancelled', request_cipher=NULL, result_cipher=NULL, lease_token_hash=NULL, lease_expires_at=NULL "
                         "WHERE route_id=? AND task_id=? AND status IN ('queued','leased','succeeded','failed')",
                         (r["route_id"], r["task_id"]))
            self._audit(conn, "task.purged", "admin", route_id=r["route_id"], device_id=r["device_id"], task_id=r["task_id"],
                        detail={"reason": reason, "outcome": "cancelled"}, now=now)
        return len(rows)

    def revoke_requester(self, route_id, label):
        now = self.now()
        with self._tx() as conn:
            rows = conn.execute("SELECT token_hash FROM route_tokens WHERE route_id=? AND label=? AND revoked_at IS NULL",
                                (route_id, label)).fetchall()
            if not rows:
                raise ApiError(404, "REQUESTER_NOT_FOUND", "未找到该请求方有效凭据")
            conn.execute("UPDATE route_tokens SET revoked_at=? WHERE route_id=? AND label=? AND revoked_at IS NULL",
                         (now, route_id, label))
            for r in rows:
                self._purge_tasks_tx(conn, "route_id=? AND requester_hash=?", (route_id, r["token_hash"]), now, "requester_revoked")
            self._audit(conn, "requester.revoked", "admin", route_id=route_id, detail={"requesterLabel": label}, now=now)
            return len(rows)

    def set_route_status(self, route_id, status, actor="admin"):
        if status not in ("active", "disabled", "revoked"):
            raise ValueError("路由状态无效")
        now = self.now()
        with self._tx() as conn:
            row = conn.execute("SELECT status FROM routes WHERE route_id=?", (route_id,)).fetchone()
            if not row:
                raise ApiError(404, "ROUTE_NOT_FOUND", "路由不存在")
            if row["status"] == "revoked" and status != "revoked":
                raise ApiError(409, "ROUTE_REVOKED", "路由已永久撤销，不能重新启用；请新建路由")
            conn.execute("UPDATE routes SET status=? WHERE route_id=?", (status, route_id))
            if status in ("disabled", "revoked"):
                self._purge_tasks_tx(conn, "route_id=?", (route_id,), now, "route_" + status)
                conn.execute("UPDATE applications SET grant_envelope=NULL WHERE route_id=? AND completed_at IS NULL", (route_id,))
            if status == "revoked":
                conn.execute("UPDATE route_tokens SET revoked_at=? WHERE route_id=? AND revoked_at IS NULL", (now, route_id))
                conn.execute("UPDATE devices SET disabled=1, revoked_at=COALESCE(revoked_at,?) WHERE route_id=?", (now, route_id))
                conn.execute("UPDATE pairing_tickets SET expires_at=? WHERE route_id=? AND used_at IS NULL", (now, route_id))
            self._audit(conn, "route.status", actor, route_id=route_id, detail={"from": row["status"], "to": status}, now=now)
        return {"routeId": route_id, "status": status}

    def set_device_status(self, device_id, action, actor="admin"):
        if action not in ("disable", "enable", "revoke"):
            raise ValueError("设备操作无效")
        now = self.now()
        with self._tx() as conn:
            row = conn.execute("SELECT device_id, route_id, disabled, revoked_at FROM devices WHERE device_id=?", (device_id,)).fetchone()
            if not row:
                raise ApiError(404, "DEVICE_NOT_FOUND", "设备不存在")
            if row["revoked_at"] is not None and action != "revoke":
                raise ApiError(409, "DEVICE_REVOKED", "设备已永久撤销，不能恢复")
            if action == "disable":
                conn.execute("UPDATE devices SET disabled=1 WHERE device_id=?", (device_id,))
            elif action == "enable":
                conn.execute("UPDATE devices SET disabled=0 WHERE device_id=?", (device_id,))
            else:
                conn.execute("UPDATE devices SET disabled=1, revoked_at=COALESCE(revoked_at,?) WHERE device_id=?", (now, device_id))
            if action in ("disable", "revoke"):
                self._purge_tasks_tx(conn, "route_id=? AND device_id=?", (row["route_id"], device_id), now, "device_" + action)
                conn.execute("UPDATE applications SET grant_envelope=NULL WHERE approved_device_id=? AND completed_at IS NULL", (device_id,))
            self._audit(conn, "device." + action, actor, route_id=row["route_id"], device_id=device_id, now=now)
            return {"deviceId": device_id, "disabled": action in ("disable", "revoke"),
                    "revoked": action == "revoke" or row["revoked_at"] is not None}

    def issue_ticket(self, route_id, policy_sha256, ttl_seconds=600):
        _label(str(ttl_seconds), "ttl")
        ttl = int(ttl_seconds)
        if not 60 <= ttl <= 86400:
            raise ValueError("配对票据有效期须为 60 至 86400 秒")
        if not HEX64_RE.fullmatch(policy_sha256 or ""):
            raise ValueError("策略指纹无效")
        token = new_token()
        now = self.now()
        with self._tx() as conn:
            route = conn.execute("SELECT * FROM routes WHERE route_id=?", (route_id,)).fetchone()
            if not route:
                raise ApiError(404, "ROUTE_NOT_FOUND", "路由不存在")
            if route["status"] != "active":
                raise ApiError(409, "ROUTE_DISABLED", "路由未处于启用状态")
            if route["policy_sha256"] != policy_sha256:
                raise ApiError(409, "POLICY_MISMATCH", "配对策略指纹与路由登记策略指纹不一致")
            conn.execute("INSERT INTO pairing_tickets VALUES(?,?,?,?,?,NULL,NULL)",
                         (digest_text(token), route_id, policy_sha256, now, now + ttl))
            self._audit(conn, "pairing.issued", "admin", route_id=route_id,
                        detail={"expiresAt": int(now + ttl), "policySha256": policy_sha256}, now=now)
        return {"pairingToken": token, "expiresAt": int(now + ttl), "routeId": route_id}

    def enroll(self, token, body):
        device_name = _label(body.get("deviceName", ""), "设备名称")
        policy_sha256 = body.get("policySha256", "")
        version = str(body.get("agentVersion", ""))[:50]
        if not HEX64_RE.fullmatch(policy_sha256):
            raise ApiError(400, "POLICY_INVALID", "策略指纹格式无效")
        if not isinstance(token, str) or not TOKEN_RE.fullmatch(token):
            raise ApiError(403, "PAIRING_INVALID", "一次性配对令牌无效")
        now = self.now()
        with self._tx() as conn:
            ticket = conn.execute("SELECT * FROM pairing_tickets WHERE token_hash=?", (digest_text(token),)).fetchone()
            if not ticket:
                raise ApiError(403, "PAIRING_INVALID", "一次性配对令牌无效或不存在")
            if ticket["used_at"] is not None:
                raise ApiError(409, "PAIRING_USED", "一次性配对凭证已使用，请向管理员重新申请")
            if ticket["expires_at"] <= now:
                raise ApiError(410, "PAIRING_EXPIRED", "一次性配对凭证已过期，请向管理员重新申请")
            route = conn.execute("SELECT * FROM routes WHERE route_id=?", (ticket["route_id"],)).fetchone()
            if not route or route["status"] != "active":
                raise ApiError(403, "ROUTE_DISABLED", "路由已停用或撤销，无法注册")
            if ticket["policy_sha256"] != policy_sha256:
                raise ApiError(409, "POLICY_MISMATCH", "本机策略指纹与管理员批准的策略指纹不一致，拒绝注册")
            device_id = secrets.token_hex(16)
            agent_token = new_token()
            conn.execute("INSERT INTO devices(device_id,route_id,name,agent_token_hash,policy_sha256,version,created_at,last_seen,disabled,revoked_at) "
                         "VALUES(?,?,?,?,?,?,?,?,0,NULL)",
                         (device_id, route["route_id"], device_name, digest_text(agent_token), policy_sha256, version, now, now))
            conn.execute("UPDATE pairing_tickets SET used_at=?, device_id=? WHERE token_hash=?", (now, device_id, ticket["token_hash"]))
            self._audit(conn, "device.enrolled", "admin-pairing", route_id=route["route_id"], device_id=device_id,
                        detail={"deviceName": device_name, "policySha256": policy_sha256}, now=now)
        info = self._route_public(route)
        return {
            "routeId": info["routeId"], "deviceId": device_id, "agentToken": agent_token,
            "hospital": info["hospital"], "campus": info["campus"], "environment": info["environment"],
            "namespace": info["namespace"], "label": info["label"], "policySha256": policy_sha256, "serverTime": now,
        }

    def _auth_agent_tx(self, conn, token, device_id=None, touch=True):
        if not isinstance(token, str) or not TOKEN_RE.fullmatch(token):
            raise ApiError(403, "AGENT_AUTH", "院内设备凭据无效")
        row = conn.execute("SELECT d.*, r.status AS route_status FROM devices d JOIN routes r ON r.route_id=d.route_id WHERE d.agent_token_hash=?",
                           (digest_text(token),)).fetchone()
        if not row or row["revoked_at"] is not None or row["disabled"]:
            raise ApiError(403, "DEVICE_DISABLED", "院内设备已停用或撤销")
        if row["route_status"] != "active":
            raise ApiError(403, "ROUTE_DISABLED", "路由已停用或撤销")
        if device_id is not None and (not isinstance(device_id, str) or device_id != row["device_id"]):
            raise ApiError(403, "DEVICE_MISMATCH", "目标设备标识与凭据绑定设备不符")
        now = self.now()
        if touch:
            conn.execute("UPDATE devices SET last_seen=? WHERE device_id=?", (now, row["device_id"]))
        return row, now

    def _auth_requester_tx(self, conn, token):
        if not isinstance(token, str) or not TOKEN_RE.fullmatch(token):
            raise ApiError(403, "REQUESTER_AUTH", "请求端凭据无效或已撤销")
        row = conn.execute(
            "SELECT t.token_hash AS token_hash, t.label AS token_label, t.revoked_at AS token_revoked, r.* FROM route_tokens t JOIN routes r ON r.route_id=t.route_id "
            "WHERE t.token_hash=? AND t.role='requester'", (digest_text(token),)).fetchone()
        if not row or row["token_revoked"] is not None:
            raise ApiError(403, "REQUESTER_AUTH", "请求端凭据无效或已撤销")
        if row["status"] != "active":
            raise ApiError(403, "ROUTE_DISABLED", "路由已停用或撤销")
        return row, self.now()

    def _device_online(self, dev, now):
        return bool(dev and not dev["disabled"] and dev["revoked_at"] is None and dev["last_seen"] is not None
                    and now - dev["last_seen"] <= self.online_window)

    def _sweep_tx(self, conn, now):
        expired_tasks = conn.execute("SELECT route_id, task_id FROM tasks WHERE status IN ('queued','leased') AND expires_at<=?", (now,)).fetchall()
        for row in expired_tasks:
            conn.execute("UPDATE tasks SET status='expired', request_cipher=NULL, result_cipher=NULL, lease_token_hash=NULL, lease_expires_at=NULL "
                         "WHERE route_id=? AND task_id=? AND status IN ('queued','leased')", (row["route_id"], row["task_id"]))
            self._audit(conn, "task.expired", "system", route_id=row["route_id"], task_id=row["task_id"], detail={"reason": "任务有效期届满未完成"}, now=now)
        stale_leases = conn.execute("SELECT * FROM tasks WHERE status='leased' AND lease_expires_at<=? AND expires_at>?", (now, now)).fetchall()
        for row in stale_leases:
            if row["attempts"] < self.max_attempts:
                conn.execute("UPDATE tasks SET status='queued', lease_token_hash=NULL, lease_expires_at=NULL WHERE route_id=? AND task_id=? AND status='leased'",
                             (row["route_id"], row["task_id"]))
                self._audit(conn, "task.requeued", "system", route_id=row["route_id"], task_id=row["task_id"], detail={"attempts": row["attempts"]}, now=now)
            else:
                conn.execute("UPDATE tasks SET status='expired', request_cipher=NULL, result_cipher=NULL, lease_token_hash=NULL, lease_expires_at=NULL "
                             "WHERE route_id=? AND task_id=?", (row["route_id"], row["task_id"]))
                self._audit(conn, "task.expired", "system", route_id=row["route_id"], task_id=row["task_id"],
                            detail={"reason": "租约多次超时未完成"}, now=now)
        stale_results = conn.execute(
            "SELECT route_id, task_id FROM tasks t WHERE status IN ('succeeded','failed') "
            "AND result_expires_at<=? AND NOT EXISTS (SELECT 1 FROM push_inbox i "
            "WHERE i.route_id=t.route_id AND i.task_id=t.task_id)", (now,)).fetchall()
        for row in stale_results:
            conn.execute("UPDATE tasks SET status='expired', request_cipher=NULL, result_cipher=NULL WHERE route_id=? AND task_id=? AND status IN ('succeeded','failed')",
                         (row["route_id"], row["task_id"]))
            self._audit(conn, "task.result_expired", "system", route_id=row["route_id"], task_id=row["task_id"], detail={"reason": "结果未及时领取确认"}, now=now)

    def _sweep_apps_tx(self, conn, now):
        # Pending applications past TTL, plus approved-but-never-completed grants past TTL (unclaimed grant expiry).
        rows = conn.execute(
            "SELECT app_id, route_id, approved_device_id, status FROM applications "
            "WHERE (status='pending' AND expires_at<=?) OR (status='approved' AND completed_at IS NULL AND expires_at<=?)",
            (now, now)).fetchall()
        for r in rows:
            if r["approved_device_id"] and r["status"] == "approved":
                conn.execute("UPDATE devices SET disabled=1, revoked_at=COALESCE(revoked_at,?) WHERE device_id=? AND revoked_at IS NULL",
                             (now, r["approved_device_id"]))
                self._purge_tasks_tx(conn, "route_id=? AND device_id=?", (r["route_id"], r["approved_device_id"]), now, "grant_expired")
            conn.execute(
                "UPDATE applications SET status='expired', stage='', decision_reason='申请或待领取发放已超过有效期', "
                "pending_agent_token_hash='', pending_requester_token_hash='', pending_requester_label='', "
                "prepared_admin_token_hash='', grant_envelope=NULL WHERE app_id=?", (r["app_id"],))
            self._audit(conn, "application.expired", "system", route_id=r["route_id"], device_id=r["approved_device_id"],
                        task_id=r["app_id"], detail={"reason": "grant_or_pending_expired"}, now=now)
        return len(rows)

    def sweep(self):
        now = self.now()
        with self._tx() as conn:
            self._sweep_tx(conn, now)
            self._sweep_apps_tx(conn, now)

    def heartbeat(self, token, body):
        with self._tx() as conn:
            dev, now = self._auth_agent_tx(conn, token, body.get("deviceId"))
            if body.get("policySha256") != dev["policy_sha256"]:
                self._audit(conn, "device.policy_mismatch", f"device:{dev['device_id']}", route_id=dev["route_id"],
                            device_id=dev["device_id"], detail={"reason": "policy_mismatch"}, now=now)
                raise ApiError(409, "POLICY_MISMATCH", "本机策略指纹与注册策略不一致，已停止下发任务")
            version = str(body.get("agentVersion", dev["version"]))[:50]
            conn.execute("UPDATE devices SET version=?, last_seen=? WHERE device_id=?", (version, now, dev["device_id"]))
            return {"ok": True, "deviceId": dev["device_id"], "routeId": dev["route_id"],
                    "policySha256": dev["policy_sha256"], "serverTime": now, "onlineWindow": self.online_window}

    def claim(self, token, body):
        lease_seconds = self.lease_seconds
        with self._tx() as conn:
            dev, now = self._auth_agent_tx(conn, token, body.get("deviceId"))
            if body.get("policySha256") is not None and body.get("policySha256") != dev["policy_sha256"]:
                raise ApiError(409, "POLICY_MISMATCH", "本机策略指纹与注册策略不一致")
            self._sweep_tx(conn, now)
            task = conn.execute(
                "SELECT * FROM tasks WHERE route_id=? AND device_id=? AND status='queued' AND expires_at>? "
                "ORDER BY created_at ASC, task_id ASC LIMIT 1", (dev["route_id"], dev["device_id"], now)).fetchone()
            if not task:
                return {"task": None, "serverTime": now}
            lease_token = new_token()
            attempts = task["attempts"] + 1
            lease_exp = min(float(task["expires_at"]), now + lease_seconds)
            cur = conn.execute("UPDATE tasks SET status='leased', lease_token_hash=?, lease_expires_at=?, attempts=? WHERE route_id=? AND task_id=? AND status='queued'",
                               (digest_text(lease_token), lease_exp, attempts, dev["route_id"], task["task_id"]))
            if cur.rowcount != 1:
                raise ApiError(409, "CLAIM_RACE", "任务领取冲突，请重试")
            self._audit(conn, "task.claimed", f"device:{dev['device_id']}", route_id=dev["route_id"], task_id=task["task_id"],
                        detail={"attempt": attempts, "leaseExpiresAt": int(lease_exp)}, now=now)
            return {
                "task": {
                    "taskId": task["task_id"], "routeId": task["route_id"], "deviceId": task["device_id"],
                    "leaseToken": lease_token, "leaseExpiresAt": lease_exp, "expiresAt": task["expires_at"],
                    "requestCipher": base64.b64encode(task["request_cipher"]).decode("ascii"),
                    "requestSha256": task["request_sha256"], "attempt": attempts,
                },
                "serverTime": now,
            }

    def submit_result(self, token, body, cipher):
        task_id = body.get("taskId", "")
        outcome = body.get("outcome", "")
        if not isinstance(task_id, str) or not HEX32_RE.fullmatch(task_id):
            raise ApiError(400, "TASK_ID_INVALID", "任务 ID 格式无效")
        if outcome not in ("ok", "failed"):
            raise ApiError(400, "OUTCOME_INVALID", "结果类型须为 ok 或 failed")
        result_sha = body.get("resultSha256", "")
        if not isinstance(result_sha, str) or not HEX64_RE.fullmatch(result_sha):
            raise ApiError(400, "DIGEST_INVALID", "结果摘要格式无效")
        if not isinstance(cipher, bytes) or not 28 < len(cipher) <= self.max_res_cipher:
            raise ApiError(413, "SIZE_EXCEEDED", "结果密文超过大小限制")
        if not hmac.compare_digest(hashlib.sha256(cipher).hexdigest(), result_sha):
            raise ApiError(400, "DIGEST_MISMATCH", "结果密文传输摘要校验失败")
        lease_token = body.get("leaseToken", "")
        if not isinstance(lease_token, str) or not TOKEN_RE.fullmatch(lease_token):
            raise ApiError(403, "LEASE_MISMATCH", "租约凭据无效")
        if body.get("auditFiles") or body.get("patterns"):
            raise ApiError(400, "PLAINTEXT_NAMES_FORBIDDEN", "云端不接收明文文件名或清单，明细仅留院内本地审计")
        file_count = body.get("fileCount")
        reported_bytes = body.get("totalBytes")
        if type(file_count) is not int or not 0 <= file_count <= 2000 or (outcome == "failed" and file_count != 0):
            raise ApiError(400, "AUDIT_META_INVALID", "结果文件计数无效")
        if type(reported_bytes) is not int or reported_bytes < 0 or reported_bytes > 4 * 1024 * 1024 * 1024 or (file_count == 0 and reported_bytes != 0):
            raise ApiError(400, "AUDIT_META_INVALID", "结果字节计数无效")

        with self._tx() as conn:
            dev, now = self._auth_agent_tx(conn, token, body.get("deviceId"))
            self._sweep_tx(conn, now)
            task = conn.execute("SELECT * FROM tasks WHERE route_id=? AND task_id=?", (dev["route_id"], task_id)).fetchone()
            if not task:
                raise ApiError(404, "TASK_NOT_FOUND", "任务不存在")
            if task["device_id"] != dev["device_id"]:
                raise ApiError(403, "DEVICE_MISMATCH", "任务不属于当前设备")
            if task["result_sha256"] is not None:
                if hmac.compare_digest(task["result_sha256"], result_sha):
                    return {"ok": True, "duplicate": True, "status": task["status"], "taskId": task_id}
                raise ApiError(409, "RESULT_CONFLICT", "同一任务已提交不同结果摘要，拒绝覆盖")
            if task["status"] != "leased":
                raise ApiError(409, "TASK_NOT_LEASED", "任务未处于可提交租约状态")
            if not hmac.compare_digest(task["lease_token_hash"] or "", digest_text(lease_token)):
                raise ApiError(403, "LEASE_MISMATCH", "租约凭据与任务不匹配")
            if task["lease_expires_at"] is None or now > task["lease_expires_at"]:
                raise ApiError(409, "LEASE_EXPIRED", "任务租约已过期，结果未入库")
            if now >= task["expires_at"]:
                raise ApiError(410, "TASK_EXPIRED", "任务已到期，迟到的结果已丢弃")
            status = "succeeded" if outcome == "ok" else "failed"
            conn.execute(
                "UPDATE tasks SET status=?, outcome=?, result_cipher=?, result_sha256=?, finished_at=?, result_expires_at=?, "
                "request_cipher=NULL, lease_token_hash=NULL, lease_expires_at=NULL WHERE route_id=? AND task_id=?",
                (status, outcome, cipher, result_sha, now, now + self.result_ttl, dev["route_id"], task_id))
            self._audit(conn, "task.result", f"device:{dev['device_id']}", route_id=dev["route_id"], task_id=task_id,
                        detail={"outcome": outcome, "fileCount": file_count, "totalBytes": reported_bytes}, now=now)
            return {"ok": True, "duplicate": False, "status": status, "taskId": task_id}

    def publish_push(self, token, body, cipher):
        """Store a device-initiated snapshot for the exact recipient of the grant.

        A push is a *finished* result, never an executable or claimable task.
        Reuse atomic ACK, per-requester isolation and revocation, without a result deadline.
        """
        if not isinstance(body, dict) or set(body) != {
                "deviceId", "pushId", "resultSha256", "fileCount", "totalBytes"}:
            raise ApiError(400, "PUSH_INVALID", "推送信息不完整")
        pid, device = body["pushId"], body["deviceId"]
        sha, count, size = body["resultSha256"], body["fileCount"], body["totalBytes"]
        if not all(isinstance(v, str) and HEX32_RE.fullmatch(v) for v in (pid, device)):
            raise ApiError(400, "PUSH_INVALID", "推送编号无效")
        if (type(count) is not int or not 1 <= count <= 2000 or type(size) is not int or
                not count <= size <= 16 * 1024 * 1024 or not isinstance(cipher, bytes) or
                not max(28, size) < len(cipher) <= self.max_res_cipher):
            raise ApiError(413, "SIZE_EXCEEDED", "单批代码请控制在 16 MiB 以内")
        if (not isinstance(sha, str) or not HEX64_RE.fullmatch(sha) or
                not hmac.compare_digest(hashlib.sha256(cipher).hexdigest(), sha)):
            raise ApiError(400, "DIGEST_MISMATCH", "推送内容校验失败")
        with self._tx() as conn:
            dev, now = self._auth_agent_tx(conn, token, device)
            route = dev["route_id"]
            target = conn.execute(
                "SELECT t.token_hash FROM push_receivers p JOIN route_tokens t ON t.token_hash=p.requester_hash "
                "WHERE p.device_id=? AND t.route_id=? AND t.role='requester' AND t.revoked_at IS NULL",
                (device, route)).fetchone()
            if not target:
                raise ApiError(409, "NO_RECEIVER", "未关联接收端，请使用新版重新配对")
            owner = target["token_hash"]
            self._sweep_tx(conn, now)
            old = conn.execute(
                "SELECT t.status,t.device_id,t.requester_hash,t.result_sha256,t.result_expires_at,"
                "i.file_count,i.total_bytes FROM tasks t LEFT JOIN push_inbox i USING(route_id,task_id) "
                "WHERE t.route_id=? AND t.task_id=?", (route, pid)).fetchone()
            if old:
                if (old["device_id"] != device or old["requester_hash"] != owner or old["result_sha256"] != sha
                        or old["file_count"] != count or old["total_bytes"] != size):
                    raise ApiError(409, "PUSH_CONFLICT", "相同编号已有另一批代码")
                if old["status"] not in ("succeeded", "confirmed"):
                    raise ApiError(410, "PUSH_EXPIRED", "本次推送已过期")
                return {"ok": True, "duplicate": True, "pushId": pid, "status": old["status"],
                        "expiresAt": None, "retention": PUSH_RETENTION}
            pending = conn.execute(
                "SELECT COUNT(*), COALESCE(SUM(length(t.result_cipher)),0) FROM push_inbox i "
                "JOIN tasks t USING(route_id,task_id) WHERE t.route_id=? AND t.status='succeeded'",
                (route,)).fetchone()
            if pending[0] >= self.max_queue or pending[1] + len(cipher) > 256 * 1024 * 1024:
                raise ApiError(429, "INBOX_FULL", "云端暂存已满，请先收取已有代码")
            # expires_at is NOT NULL for all tasks. There's no claim window for
            # an already finished push. Its independent result expiry stays NULL.
            conn.execute(
                "INSERT INTO tasks(route_id,task_id,device_id,status,created_at,expires_at,request_sha256,"
                "outcome,result_cipher,result_sha256,finished_at,result_expires_at,requester_hash) "
                "VALUES(?,?,?,'succeeded',?,?,?,'ok',?,?,?,?,?)",
                (route, pid, device, now, now, 'device-push', cipher, sha, now, None, owner))
            conn.execute("INSERT INTO push_inbox(route_id,task_id,file_count,total_bytes) VALUES(?,?,?,?)",
                         (route, pid, count, size))
            self._audit(conn, "push.received", "device:" + device, route_id=route, device_id=device,
                        task_id=pid, detail={"fileCount": count, "totalBytes": size}, now=now)
            return {"ok": True, "duplicate": False, "pushId": pid, "status": "succeeded",
                    "expiresAt": None, "retention": PUSH_RETENTION}

    def inbox(self, token):
        with self._tx(write=False) as conn:
            route, now = self._auth_requester_tx(conn, token)
            entries = conn.execute(
                "SELECT t.task_id AS pushId,t.device_id AS deviceId,t.created_at AS createdAt,"
                "NULL AS expiresAt,t.result_sha256 AS resultSha256,"
                "i.file_count AS fileCount,i.total_bytes AS totalBytes FROM tasks t "
                "JOIN push_inbox i USING(route_id,task_id) JOIN devices d ON d.device_id=t.device_id "
                "WHERE t.route_id=? AND t.requester_hash=? AND t.status='succeeded' "
                "AND d.disabled=0 AND d.revoked_at IS NULL "
                "AND t.result_cipher IS NOT NULL ORDER BY t.created_at, t.task_id",
                (route["route_id"], route["token_hash"])).fetchall()
            return {"route": self._route_public(route), "items": [dict(row, retention=PUSH_RETENTION) for row in entries],
                    "serverTime": now}

    def get_route(self, route_id):
        conn = self._connect()
        try:
            row = conn.execute("SELECT * FROM routes WHERE route_id=?", (route_id,)).fetchone()
            return self._route_public(row) if row else None
        finally:
            conn.close()

    def route_info(self, token):
        with self._tx(write=False) as conn:
            route, now = self._auth_requester_tx(conn, token)
            devs = conn.execute("SELECT * FROM devices WHERE route_id=? ORDER BY created_at ASC, device_id ASC", (route["route_id"],)).fetchall()
            devices = []
            for d in devs:
                if d["revoked_at"] is not None:
                    continue
                online = self._device_online(d, now)
                devices.append({
                    "deviceId": d["device_id"], "name": d["name"], "online": online,
                    "disabled": bool(d["disabled"]), "lastSeen": d["last_seen"], "version": d["version"],
                })
            info = self._route_public(route)
            return {"route": info, "devices": devices, "online": any(x["online"] for x in devices), "serverTime": now}

    def submit_task(self, token, task_id, body, cipher):
        if not isinstance(task_id, str) or not HEX32_RE.fullmatch(task_id):
            raise ApiError(400, "TASK_ID_INVALID", "任务 ID 格式无效")
        device_id = body.get("deviceId", "")
        if not isinstance(device_id, str) or not HEX32_RE.fullmatch(device_id):
            raise ApiError(400, "DEVICE_INVALID", "目标设备 ID 格式无效")
        expires_at = body.get("expiresAt")
        if type(expires_at) is not int:
            raise ApiError(400, "EXPIRES_INVALID", "expiresAt 必须为整数秒")
        req_sha = body.get("requestSha256", "")
        if not isinstance(req_sha, str) or not HEX64_RE.fullmatch(req_sha):
            raise ApiError(400, "DIGEST_INVALID", "请求摘要格式无效")
        if not isinstance(cipher, bytes) or not 28 < len(cipher) <= self.max_req_cipher:
            raise ApiError(413, "SIZE_EXCEEDED", "请求密文超过大小限制")
        if not hmac.compare_digest(hashlib.sha256(cipher).hexdigest(), req_sha):
            raise ApiError(400, "DIGEST_MISMATCH", "请求密文传输摘要校验失败")
        if body.get("patterns") or body.get("auditFiles"):
            raise ApiError(400, "PLAINTEXT_NAMES_FORBIDDEN", "云端不接收明文文件名或清单，明细仅留院内本地审计")

        with self._tx() as conn:
            route, now = self._auth_requester_tx(conn, token)
            self._sweep_tx(conn, now)
            if not now < expires_at <= now + self.max_task_ttl:
                raise ApiError(400, "EXPIRES_INVALID", f"任务有效期须在未来 1 秒至 {self.max_task_ttl} 秒之间")
            dev = conn.execute("SELECT * FROM devices WHERE route_id=? AND device_id=?", (route["route_id"], device_id)).fetchone()
            if not dev or dev["revoked_at"] is not None:
                raise ApiError(404, "DEVICE_NOT_FOUND", "目标设备不存在或已撤销")
            existing = conn.execute("SELECT * FROM tasks WHERE route_id=? AND task_id=?", (route["route_id"], task_id)).fetchone()
            if existing:
                if existing["requester_hash"] != route["token_hash"]:
                    raise ApiError(404, "TASK_NOT_FOUND", "任务不存在（不同提交凭据的任务互不可见或占用）")
                if existing["request_sha256"] == req_sha and existing["device_id"] == device_id:
                    return 200, {"taskId": task_id, "status": existing["status"], "expiresAt": existing["expires_at"],
                                 "duplicate": True, "serverTime": now}
                raise ApiError(409, "TASK_CONFLICT", "同一任务 ID 已绑定不同内容，拒绝覆盖")
            if dev["disabled"]:
                raise ApiError(409, "DEVICE_DISABLED", "目标院内设备已停用，不能提交任务")
            count = conn.execute("SELECT COUNT(*) AS c FROM tasks WHERE route_id=? AND status IN ('queued','leased')", (route["route_id"],)).fetchone()["c"]
            if count >= self.max_queue:
                raise ApiError(429, "QUEUE_FULL", "该路由活动队列已满，请稍后重试")
            conn.execute("INSERT INTO tasks(route_id,task_id,device_id,status,created_at,expires_at,request_cipher,request_sha256,attempts,requester_hash) "
                         "VALUES(?,?,?,?,?,?,?,?,0,?)",
                         (route["route_id"], task_id, device_id, "queued", now, expires_at, cipher, req_sha, route["token_hash"]))
            self._audit(conn, "task.submitted", route["token_label"], route_id=route["route_id"], device_id=device_id, task_id=task_id,
                        detail={"expiresAt": expires_at}, now=now)
            return 201, {"taskId": task_id, "status": "queued", "expiresAt": expires_at, "createdAt": now,
                         "duplicate": False, "deviceOnline": self._device_online(dev, now), "serverTime": now}

    def get_task(self, token, task_id):
        if not isinstance(task_id, str) or not HEX32_RE.fullmatch(task_id):
            raise ApiError(400, "TASK_ID_INVALID", "任务 ID 格式无效")
        with self._tx() as conn:
            route, now = self._auth_requester_tx(conn, token)
            self._sweep_tx(conn, now)
            task = conn.execute("SELECT * FROM tasks WHERE route_id=? AND task_id=? AND requester_hash=?",
                                (route["route_id"], task_id, route["token_hash"])).fetchone()
            if not task:
                raise ApiError(404, "TASK_NOT_FOUND", "任务不存在、已清理或不属于当前提交凭据")
            dev = conn.execute("SELECT * FROM devices WHERE route_id=? AND device_id=?", (route["route_id"], task["device_id"])).fetchone()
            include_result = task["status"] in ("succeeded", "failed") and task["result_cipher"] is not None
            return {
                "taskId": task["task_id"], "routeId": task["route_id"], "deviceId": task["device_id"],
                "status": task["status"], "outcome": task["outcome"] if include_result or task["status"] in ("confirmed", "expired") else None,
                "createdAt": task["created_at"], "finishedAt": task["finished_at"],
                "expiresAt": None if task["request_sha256"] == "device-push" else task["expires_at"],
                "resultExpiresAt": task["result_expires_at"], "attempts": task["attempts"],
                "hasResult": include_result,
                "resultSha256": task["result_sha256"] if include_result else None,
                "deviceOnline": self._device_online(dev, now), "serverTime": now,
            }

    def get_task_result_bytes(self, token, task_id):
        if not isinstance(task_id, str) or not HEX32_RE.fullmatch(task_id):
            raise ApiError(400, "TASK_ID_INVALID", "任务 ID 格式无效")
        with self._tx() as conn:
            route, now = self._auth_requester_tx(conn, token)
            self._sweep_tx(conn, now)
            task = conn.execute("SELECT status, result_cipher FROM tasks WHERE route_id=? AND task_id=? AND requester_hash=?",
                                (route["route_id"], task_id, route["token_hash"])).fetchone()
            if not task:
                raise ApiError(404, "TASK_NOT_FOUND", "任务不存在")
            if task["status"] not in ("succeeded", "failed") or task["result_cipher"] is None:
                raise ApiError(409, "RESULT_NOT_READY", "任务结果尚未就绪或已清理")
            return bytes(task["result_cipher"])

    def ack_task(self, token, task_id):
        if not isinstance(task_id, str) or not HEX32_RE.fullmatch(task_id):
            raise ApiError(400, "TASK_ID_INVALID", "任务 ID 格式无效")
        with self._tx() as conn:
            route, now = self._auth_requester_tx(conn, token)
            task = conn.execute("SELECT * FROM tasks WHERE route_id=? AND task_id=? AND requester_hash=?",
                                (route["route_id"], task_id, route["token_hash"])).fetchone()
            if not task:
                raise ApiError(404, "TASK_NOT_FOUND", "任务不存在或不属于当前提交凭据")
            if task["status"] == "confirmed":
                return {"taskId": task_id, "status": "confirmed", "outcome": task["outcome"], "duplicate": True}
            if task["status"] not in ("succeeded", "failed"):
                raise ApiError(409, "TASK_NOT_FINISHED", "任务尚未完成，不能确认清理")
            conn.execute("UPDATE tasks SET status='confirmed', request_cipher=NULL, result_cipher=NULL, lease_token_hash=NULL, confirmed_at=? "
                         "WHERE route_id=? AND task_id=?", (now, route["route_id"], task_id))
            self._audit(conn, "task.confirmed", route["token_label"], route_id=route["route_id"], task_id=task_id,
                        detail={"outcome": task["outcome"]}, now=now)
            return {"taskId": task_id, "status": "confirmed", "outcome": task["outcome"], "duplicate": False}

    def cancel_task(self, token, task_id):
        with self._tx() as conn:
            route, now = self._auth_requester_tx(conn, token)
            task = conn.execute("SELECT * FROM tasks WHERE route_id=? AND task_id=? AND requester_hash=?",
                                (route["route_id"], task_id, route["token_hash"])).fetchone()
            if not task:
                raise ApiError(404, "TASK_NOT_FOUND", "任务不存在或不属于当前提交凭据")
            if task["status"] in ("queued", "leased"):
                conn.execute("UPDATE tasks SET status='cancelled', request_cipher=NULL, result_cipher=NULL WHERE route_id=? AND task_id=?",
                             (route["route_id"], task_id))
                self._audit(conn, "task.cancelled", route["token_label"], route_id=route["route_id"], task_id=task_id, now=now)
            return {"taskId": task_id, "status": conn.execute("SELECT status FROM tasks WHERE route_id=? AND task_id=?", (route["route_id"], task_id)).fetchone()["status"]}

    # --- 2.1 admin identities (hash-only storage) ---

    def ensure_admin_identity(self, token, label="bootstrap-admin"):
        if not isinstance(token, str) or not ADMIN_TOKEN_RE.fullmatch(token):
            raise ValueError("管理员令牌须为 24 至 128 位字母数字、下划线或连字符")
        label = _label(label, "管理员标识", 80)
        now = self.now()
        with self._tx() as conn:
            conn.execute("INSERT OR IGNORE INTO admin_identities(token_hash,label,created_at,revoked_at) VALUES(?,?,?,NULL)",
                         (digest_text(token), label, now))
            self._audit(conn, "admin.identity_bootstrap", "system", detail={"label": label}, now=now)
        return {"label": label}

    def add_admin_identity(self, label):
        label = _label(label, "管理员标识", 80)
        token = new_token()
        now = self.now()
        with self._tx() as conn:
            conn.execute("INSERT INTO admin_identities(token_hash,label,created_at,revoked_at) VALUES(?,?,?,NULL)",
                         (digest_text(token), label, now))
            self._audit(conn, "admin.identity_added", "server-cli", detail={"label": label}, now=now)
        return token

    def revoke_admin_identity(self, label):
        label = _label(label, "管理员标识", 80)
        now = self.now()
        with self._tx() as conn:
            active = conn.execute("SELECT COUNT(*) AS c FROM admin_identities WHERE revoked_at IS NULL").fetchone()["c"]
            cur = conn.execute("UPDATE admin_identities SET revoked_at=? WHERE label=? AND revoked_at IS NULL", (now, label))
            remaining = conn.execute("SELECT COUNT(*) AS c FROM admin_identities WHERE revoked_at IS NULL").fetchone()["c"]
            if active > 0 and remaining == 0 and cur.rowcount > 0:
                raise ApiError(409, "LAST_ADMIN", "拒绝撤销最后一个有效管理员身份；请先新增替代管理员再撤销旧身份")
            self._audit(conn, "admin.identity_revoked", "server-cli", detail={"label": label, "count": cur.rowcount}, now=now)
            return cur.rowcount

    def list_admin_identities(self):
        conn = self._connect()
        try:
            rows = conn.execute("SELECT label, created_at, revoked_at FROM admin_identities ORDER BY created_at ASC").fetchall()
            return [{"label": r["label"], "createdAt": r["created_at"], "revokedAt": r["revoked_at"]} for r in rows]
        finally:
            conn.close()

    def _auth_admin_tx(self, conn, token):
        if not isinstance(token, str) or not ADMIN_TOKEN_RE.fullmatch(token):
            raise ApiError(403, "ADMIN_AUTH", "管理员凭据无效或已撤销")
        th = digest_text(token)
        row = conn.execute("SELECT * FROM admin_identities WHERE token_hash=? AND revoked_at IS NULL", (th,)).fetchone()
        if not row or not hmac.compare_digest(row["token_hash"], th):
            raise ApiError(403, "ADMIN_AUTH", "管理员凭据无效或已撤销")
        return row

    def _auth_admin_public(self, token):
        with self._tx() as conn:
            return self._auth_admin_tx(conn, token)["label"]

    def _rate_check(self, key, limit, window, now):
        if limit <= 0:
            return
        with self._rate_lock:
            cutoff = now - window
            if len(self._rate_buckets) > 20000:
                for k in list(self._rate_buckets.keys())[:5000]:
                    vals = [t for t in self._rate_buckets[k] if t > cutoff]
                    if vals:
                        self._rate_buckets[k] = vals
                    else:
                        self._rate_buckets.pop(k, None)
            vals = [t for t in self._rate_buckets.get(key, []) if t > cutoff]
            if len(vals) >= limit:
                raise ApiError(429, "RATE_LIMITED", "申请或查询过于频繁，请稍后重试")
            vals.append(now)
            self._rate_buckets[key] = vals

    # --- 2.1 hospital self-service applications (public endpoints, no DB url/password/keys/patterns accepted) ---

    def submit_application(self, body, peer_ip=""):
        if not isinstance(body, dict):
            raise ApiError(400, "JSON_OBJECT", "申请须为 JSON 对象")
        keys = set(body.keys())
        if keys & APP_FORBIDDEN_KEYS or keys != APP_ALLOWED_FIELDS:
            raise ApiError(400, "APPLICATION_FIELDS_INVALID", "申请字段不符或含禁止字段（禁止上传库地址、口令、私钥、源码或文件明细）")
        try:
            hospital = _label(body["hospital"], "医院")
            campus = _label(body["campus"], "院区")
            environment = _label(body["environment"], "环境")
            device_name = _label(body["deviceName"], "设备名称")
        except ValueError as exc:
            raise ApiError(400, "LABEL_INVALID", str(exc)) from None
        namespace = body["namespace"]
        if not isinstance(namespace, str) or not NS_RE.fullmatch(namespace):
            raise ApiError(400, "NS_INVALID", "命名空间格式无效")
        policy_sha = body["policySha256"]
        if not isinstance(policy_sha, str) or not HEX64_RE.fullmatch(policy_sha):
            raise ApiError(400, "POLICY_INVALID", "策略指纹须为 64 位小写十六进制")
        if not isinstance(body["appSecretHash"], str) or not HEX64_RE.fullmatch(body["appSecretHash"]):
            raise ApiError(400, "PROOF_INVALID", "一次性申请证明摘要无效")
        try:
            dpub = _b64_fixed(body["devicePk"], 32, "设备封装公钥")
            spub = _b64_fixed(body["signPk"], 32, "设备签名公钥")
        except ValueError as exc:
            raise ApiError(400, "DEVICE_KEY_INVALID", str(exc)) from None
        summary = body["policySummary"]
        if not isinstance(summary, dict) or set(summary) != {"classCount", "packageCount", "webDirCount", "maxFiles", "maxBytes"}:
            raise ApiError(400, "POLICY_SUMMARY_INVALID", "策略摘要字段无效（只允许数量与限额数字，不含类名或目录名）")
        vals = [summary[k] for k in ("classCount", "packageCount", "webDirCount", "maxFiles", "maxBytes")]
        if any(type(v) is not int for v in vals):
            raise ApiError(400, "POLICY_SUMMARY_INVALID", "策略摘要数值须为整数")
        if any(not 0 <= summary[k] <= 2000 for k in ("classCount", "packageCount", "webDirCount")):
            raise ApiError(400, "POLICY_SUMMARY_INVALID", "策略条目计数超出范围")
        if not 1 <= summary["maxFiles"] <= 2000 or not 1 <= summary["maxBytes"] <= 16 * 1024 * 1024:
            raise ApiError(400, "POLICY_SUMMARY_INVALID", "策略限额超出范围")

        app_secret_hash = body["appSecretHash"].lower()
        app_id = hashlib.sha256(bytes.fromhex(app_secret_hash)).hexdigest()[:24]
        device_pk = base64.b64encode(dpub).decode("ascii")
        sign_pk = base64.b64encode(spub).decode("ascii")
        fingerprint = hashlib.sha256(dpub + spub).hexdigest()
        canonical = {
            "hospital": hospital, "campus": campus, "environment": environment, "namespace": namespace,
            "deviceName": device_name, "devicePk": device_pk, "signPk": sign_pk,
            "policySha256": policy_sha, "policySummary": {k: summary[k] for k in sorted(summary)},
        }
        req_hash = hashlib.sha256(json.dumps(canonical, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()
        now = self.now()
        expires_at = now + max(300, min(259200, self.app_ttl_seconds))

        self._rate_check("app_submit:global", self.app_rate_global, 3600.0, now)
        self._rate_check(f"app_submit:fp:{fingerprint}", self.app_rate_per_device, 3600.0, now)
        if peer_ip:
            self._rate_check(f"app_submit:ip:{peer_ip}", self.app_rate_per_ip, 3600.0, now)

        with self._tx() as conn:
            self._sweep_apps_tx(conn, now)
            existing = conn.execute("SELECT * FROM applications WHERE app_id=?", (app_id,)).fetchone()
            if existing:
                if not hmac.compare_digest(existing["app_secret_hash"], app_secret_hash) or existing["request_hash"] != req_hash:
                    raise ApiError(409, "APPLICATION_CONFLICT", "相同申请证明对应不同内容，拒绝覆盖原申请")
                code, dup = 200, True
                row = existing
            else:
                dup_dev = conn.execute(
                    "SELECT app_id FROM applications WHERE device_fingerprint=? AND namespace=? AND hospital=? AND campus=? AND environment=? AND status='pending'",
                    (fingerprint, namespace, hospital, campus, environment)).fetchone()
                if dup_dev:
                    raise ApiError(409, "DUPLICATE_PENDING_APPLICATION", f"该设备对此医院/院区/环境已有待审申请 {dup_dev['app_id']}，请勿重复提交或先取消原申请")
                pending_count = conn.execute("SELECT COUNT(*) AS c FROM applications WHERE status='pending'").fetchone()["c"]
                if pending_count >= self.max_pending_apps:
                    raise ApiError(429, "APPLICATION_QUEUE_FULL", "待审核申请队列已满，请管理员处理后再提交")
                raw_code = "".join(secrets.choice(VCODE_ALPHABET) for _ in range(8))
                vcode = raw_code[:4] + "-" + raw_code[4:]
                conn.execute(
                    "INSERT INTO applications(app_id,app_secret_hash,request_hash,status,stage,hospital,campus,environment,namespace,"
                    "device_name,device_pk,sign_pk,device_fingerprint,policy_sha256,policy_summary,verification_code,created_at,expires_at) "
                    "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (app_id, app_secret_hash, req_hash, "pending", "", hospital, campus, environment, namespace, device_name,
                     device_pk, sign_pk, fingerprint, policy_sha, json.dumps(summary, separators=(",", ":")), vcode, now, expires_at))
                self._audit(conn, "application.submitted", "hospital-apply", task_id=app_id,
                            detail={"appId": app_id, "hospital": hospital, "campus": campus, "environment": environment,
                                    "namespace": namespace, "deviceFingerprint": fingerprint, "policySha256": policy_sha}, now=now)
                code, dup, row = 201, False, conn.execute("SELECT * FROM applications WHERE app_id=?", (app_id,)).fetchone()
        return code, {
            "appId": app_id, "status": row["status"], "stage": row["stage"], "verificationCode": row["verification_code"],
            "deviceFingerprint": row["device_fingerprint"], "createdAt": row["created_at"], "expiresAt": row["expires_at"],
            "serverTime": now, "duplicate": dup,
        }

    def _auth_app_row_tx(self, conn, app_id, token):
        if not isinstance(app_id, str) or not APP_ID_RE.fullmatch(app_id):
            raise ApiError(404, "APPLICATION_NOT_FOUND", "申请不存在")
        if not isinstance(token, str) or not TOKEN_RE.fullmatch(token):
            raise ApiError(403, "APPLICATION_AUTH", "申请证明无效")
        row = conn.execute("SELECT * FROM applications WHERE app_id=?", (app_id,)).fetchone()
        if not row or not hmac.compare_digest(row["app_secret_hash"], digest_text(token)):
            raise ApiError(403, "APPLICATION_AUTH", "申请证明与申请不匹配")
        return row

    def poll_application(self, app_id, token, peer_ip=""):
        delivery_paused_reason = ""
        with self._tx() as conn:
            now = self.now()
            self._sweep_apps_tx(conn, now)
            row = self._auth_app_row_tx(conn, app_id, token)
            if self.poll_min_interval > 0 and row["last_poll_at"] is not None and now - row["last_poll_at"] < self.poll_min_interval:
                retry_after = max(1, int(self.poll_min_interval - (now - row["last_poll_at"])) + 1)
                raise ApiError(429, "POLL_TOO_FAST", f"轮询过于频繁，请 {retry_after} 秒后重试")
            self._rate_check(f"app_poll:{app_id}", 40, 60.0, now)
            conn.execute("UPDATE applications SET last_poll_at=? WHERE app_id=?", (now, app_id))
            row = conn.execute("SELECT * FROM applications WHERE app_id=?", (app_id,)).fetchone()
            grant_out = None
            if row["status"] == "approved" and row["grant_envelope"] and not row["completed_at"]:
                # Never release a stored grant if its route or device was disabled/revoked meanwhile.
                route_ok = conn.execute("SELECT status FROM routes WHERE route_id=?", (row["route_id"],)).fetchone()
                dev_ok = conn.execute("SELECT disabled, revoked_at FROM devices WHERE device_id=?", (row["approved_device_id"],)).fetchone()
                if route_ok and route_ok["status"] == "active" and dev_ok and not dev_ok["disabled"] and dev_ok["revoked_at"] is None:
                    grant_out = json.loads(row["grant_envelope"])
                else:
                    delivery_paused_reason = "关联设备或路由已停用/撤销，旧发放包已停止下发"
        out = {
            "appId": row["app_id"], "status": row["status"], "stage": row["stage"],
            "verificationCode": row["verification_code"], "hospital": row["hospital"], "campus": row["campus"],
            "environment": row["environment"], "namespace": row["namespace"], "deviceName": row["device_name"],
            "deviceFingerprint": row["device_fingerprint"], "policySha256": row["policy_sha256"],
            "createdAt": row["created_at"], "expiresAt": row["expires_at"], "reviewedAt": row["reviewed_at"],
            "completedAt": row["completed_at"], "serverTime": self.now(),
            "reason": (row["decision_reason"] if row["status"] in ("rejected", "expired", "cancelled") else "") or delivery_paused_reason,
        }
        if row["status"] == "approved":
            out.update({
                "routeId": row["route_id"], "deviceId": row["approved_device_id"],
                "standardName": row["standard_name"], "identityLabel": row["identity_label"],
                "approvalId": row["approval_id"],
                "grant": grant_out,
            })
        return out

    def cancel_application(self, app_id, token, reason=""):
        reason = _reason_text(reason or "院方主动取消申请", "取消原因", 300, True)
        with self._tx() as conn:
            row = self._auth_app_row_tx(conn, app_id, token)
            now = self.now()
            if row["status"] == "cancelled":
                return {"appId": app_id, "status": "cancelled", "duplicate": True}
            # Allow cancelling pending OR approved-but-not-yet-completed (grant not yet activated by hospital).
            if row["status"] not in ("pending", "approved") or row["completed_at"] is not None:
                raise ApiError(409, "APPLICATION_CLOSED", "申请已结束或已完成上线，不能取消")
            revoked_dev = False
            if row["approved_device_id"]:
                cur = conn.execute("UPDATE devices SET disabled=1, revoked_at=COALESCE(revoked_at,?) WHERE device_id=? AND revoked_at IS NULL",
                                   (now, row["approved_device_id"]))
                revoked_dev = cur.rowcount > 0
                if revoked_dev:
                    self._purge_tasks_tx(conn, "route_id=? AND device_id=?", (row["route_id"], row["approved_device_id"]), now, "application_cancelled")
                    self._audit(conn, "device.revoked", "hospital-apply", route_id=row["route_id"], device_id=row["approved_device_id"],
                                detail={"reason": "application_cancelled"}, now=now)
            conn.execute(
                "UPDATE applications SET status='cancelled', stage='', decision_reason=?, reviewed_at=?, approved_device_id=NULL, "
                "pending_agent_token_hash='', pending_requester_token_hash='', pending_requester_label='', "
                "prepared_admin_token_hash='', grant_envelope=NULL WHERE app_id=?", (reason, now, app_id))
            self._audit(conn, "application.cancelled", "hospital-apply", task_id=app_id,
                        detail={"appId": app_id, "reason": reason, "revokedUndeliveredDevice": revoked_dev}, now=now)
            return {"appId": app_id, "status": "cancelled", "duplicate": False, "revokedUndeliveredDevice": revoked_dev}

    def complete_application(self, app_id, token):
        with self._tx() as conn:
            row = self._auth_app_row_tx(conn, app_id, token)
            now = self.now()
            if row["status"] != "approved":
                raise ApiError(409, "APPLICATION_NOT_APPROVED", "申请尚未批准，不能确认上线完成")
            if row["completed_at"] is not None:
                return {"appId": app_id, "status": "approved", "completed": True, "duplicate": True}
            conn.execute("UPDATE applications SET completed_at=?, grant_envelope=NULL, last_poll_at=? WHERE app_id=?", (now, now, app_id))
            self._audit(conn, "application.completed", "hospital-apply", route_id=row["route_id"], device_id=row["approved_device_id"],
                        task_id=app_id, detail={"appId": app_id}, now=now)
            return {"appId": app_id, "status": "approved", "completed": True, "duplicate": False}

    # --- 2.1 admin HTTP management methods (admin token hash verified on every call) ---

    def admin_overview(self, token):
        with self._tx() as conn:
            admin = self._auth_admin_tx(conn, token)
            now = self.now()
            self._sweep_apps_tx(conn, now)
            apps = conn.execute("SELECT * FROM applications ORDER BY created_at DESC, app_id DESC LIMIT 300").fetchall()
            pending_count = conn.execute("SELECT COUNT(*) AS c FROM applications WHERE status='pending'").fetchone()["c"]
            routes = conn.execute("SELECT * FROM routes ORDER BY created_at DESC, route_id LIMIT 500").fetchall()
            route_items = []
            for r in routes:
                item = self._route_public(r)
                item["source"] = r["source"] if "source" in r.keys() else "admin"
                devs = conn.execute("SELECT * FROM devices WHERE route_id=? ORDER BY created_at ASC, device_id ASC", (r["route_id"],)).fetchall()
                dlist = []
                for d in devs:
                    dlist.append({
                        "deviceId": d["device_id"], "name": d["name"], "online": self._device_online(d, now),
                        "disabled": bool(d["disabled"]), "revoked": d["revoked_at"] is not None,
                        "lastSeen": d["last_seen"], "version": d["version"],
                        "deviceFingerprint": d["device_fingerprint"] or "", "appId": d["app_id"] or "",
                        "identityLabel": d["identity_label"] or "",
                    })
                item["devices"] = dlist
                item["online"] = any(d["online"] for d in dlist)
                route_items.append(item)
            app_items = []
            for a in apps:
                dev = conn.execute("SELECT disabled, revoked_at, last_seen FROM devices WHERE device_id=?", (a["approved_device_id"],)).fetchone() \
                    if a["approved_device_id"] else None
                app_items.append({
                    "appId": a["app_id"], "status": a["status"], "stage": a["stage"],
                    "hospital": a["hospital"], "campus": a["campus"], "environment": a["environment"],
                    "namespace": a["namespace"], "deviceName": a["device_name"],
                    "devicePk": a["device_pk"], "signPk": a["sign_pk"], "deviceFingerprint": a["device_fingerprint"],
                    "policySha256": a["policy_sha256"], "policySummary": json.loads(a["policy_summary"]),
                    "verificationCode": a["verification_code"], "routeId": a["route_id"], "deviceId": a["approved_device_id"],
                    "standardName": a["standard_name"], "identityLabel": a["identity_label"], "reason": a["decision_reason"],
                    "approvalId": a["approval_id"] if a["status"] == "approved" else "",
                    "replacesDeviceId": a["replaces_device_id"], "grantReady": bool(a["grant_envelope"]),
                    "createdAt": a["created_at"], "expiresAt": a["expires_at"], "reviewedAt": a["reviewed_at"],
                    "completedAt": a["completed_at"],
                    "online": self._device_online({"disabled": dev["disabled"], "revoked_at": dev["revoked_at"], "last_seen": dev["last_seen"]}, now) if dev else False,
                    "deviceRevoked": bool(dev["revoked_at"] is not None) if dev else False,
                    "deviceDisabled": bool(dev["disabled"]) if dev else False,
                })
            self._audit(conn, "admin.overview", f"admin:{admin['label']}", detail={"pendingCount": pending_count}, now=now)
            return {
                "ok": True, "adminLabel": admin["label"], "pendingCount": pending_count,
                "applications": app_items, "routes": route_items, "serverTime": now,
            }

    def admin_approve(self, token, app_id, body):
        """Prepare approval (hash-only placeholders). Rotates temp agent/requester tokens and approvalId on EVERY prepare.

        Plaintext tokens exist ONLY in process memory and are returned once in this TLS response; never written to DB/WAL.
        devices and route_tokens rows are created/activated ONLY in admin_deliver.
        """
        if not isinstance(app_id, str) or not APP_ID_RE.fullmatch(app_id):
            raise ApiError(404, "APPLICATION_NOT_FOUND", "申请不存在")
        if not isinstance(body, dict):
            raise ApiError(400, "JSON_OBJECT", "审批请求须为 JSON 对象")
        allowed = {"verificationCode", "confirmedOnSite", "routeId", "standardName", "reason", "replaceDeviceId",
                   "existingRequesterToken", "requesterLabel", "reissue", "createNewRoute"}
        if set(body) - allowed:
            raise ApiError(400, "APPROVE_FIELDS_INVALID", "审批请求包含未声明字段")
        if body.get("confirmedOnSite") is not True:
            raise ApiError(400, "ONSITE_CONFIRM_REQUIRED", "必须显式确认已现场核对设备（confirmedOnSite=true）")
        reason = _reason_text(body.get("reason", ""), "审批备注", 300, False) if body.get("reason") else ""
        standard_in = body.get("standardName", "")
        standard_in = _label(standard_in, "标准名称", 100) if standard_in else ""

        # Pre-check verification code so mismatch audit commits independently of any later raise.
        with self._tx(write=False) as conn:
            adm_label = self._auth_admin_tx(conn, token)["label"]
            row0 = conn.execute("SELECT verification_code, route_id, status FROM applications WHERE app_id=?", (app_id,)).fetchone()
        if row0 and row0["status"] not in ("rejected", "expired", "cancelled"):
            if not hmac.compare_digest(_vcode_norm(body.get("verificationCode", "")), _vcode_norm(row0["verification_code"])):
                with self._tx() as conn:
                    self._audit(conn, "application.code_mismatch", f"admin:{adm_label}", route_id=row0["route_id"], task_id=app_id,
                                detail={"appId": app_id, "reason": "verification_code_mismatch"})
                raise ApiError(403, "VERIFICATION_CODE_MISMATCH", "核验码与申请不符，请与院方现场核对后重试")

        with self._tx() as conn:  # BEGIN IMMEDIATE serializes concurrent approvals on same application
            admin = self._auth_admin_tx(conn, token)
            admin_label = admin["label"]
            admin_th = admin["token_hash"]
            actor = f"admin:{admin_label}"
            now = self.now()
            self._sweep_apps_tx(conn, now)
            row = conn.execute("SELECT * FROM applications WHERE app_id=?", (app_id,)).fetchone()
            if not row:
                raise ApiError(404, "APPLICATION_NOT_FOUND", "申请不存在")
            if row["status"] in ("rejected", "expired", "cancelled"):
                raise ApiError(409, "APPLICATION_CLOSED", "申请已被拒绝、取消或过期，不能发放凭据")
            if row["status"] == "approved" and row["completed_at"] is not None:
                raise ApiError(409, "APPLICATION_COMPLETED", "申请已完成上线，禁止对已完成设备重复发放；请院端重新提交新申请")

            reissue = bool(body.get("reissue")) and row["status"] == "approved"
            if row["status"] == "approved" and not reissue:
                raise ApiError(409, "APPLICATION_ALREADY_APPROVED", "申请已批准且尚未完成上线；重复点击请按幂等处理，勿隐式轮换令牌")

            # Route selection: never create a second route for a retry of the same application.
            explicit_route_id = body.get("routeId") or ""
            if reissue:
                target_route_id = row["route_id"] or ""
                if explicit_route_id and explicit_route_id != target_route_id:
                    raise ApiError(409, "ROUTE_IDENTITY_MISMATCH", "恢复下发不能变更已绑定的路由")
            else:
                target_route_id = explicit_route_id or (row["route_id"] if row["stage"] == "preparing" and row["route_id"] else "")
            if target_route_id and not HEX16_RE.fullmatch(target_route_id):
                raise ApiError(400, "ROUTE_ID_INVALID", "routeId 格式无效")
            standard_name = standard_in or row["standard_name"] or ""
            route_created = False

            if target_route_id:
                route = conn.execute("SELECT * FROM routes WHERE route_id=?", (target_route_id,)).fetchone()
                if not route:
                    raise ApiError(404, "ROUTE_NOT_FOUND", "目标路由不存在")
                if route["status"] != "active":
                    raise ApiError(409, "ROUTE_DISABLED", "目标路由已停用或撤销")
                if (route["hospital"] != row["hospital"] or route["campus"] != row["campus"]
                        or route["environment"] != row["environment"] or route["namespace"].casefold() != row["namespace"].casefold()):
                    raise ApiError(409, "ROUTE_IDENTITY_MISMATCH", "目标路由医院/院区/环境/命名空间与申请不一致，禁止跨院复用路由")
                if route["policy_sha256"] != row["policy_sha256"]:
                    raise ApiError(409, "POLICY_MISMATCH", "目标路由策略指纹与本申请策略不一致，请新建独立路由")
            else:
                existing_route = None
                if not body.get("createNewRoute"):
                    existing_route = conn.execute(
                        "SELECT * FROM routes WHERE hospital=? AND campus=? AND environment=? AND namespace=? AND policy_sha256=? AND status='active' "
                        "ORDER BY created_at ASC LIMIT 1",
                        (row["hospital"], row["campus"], row["environment"], row["namespace"], row["policy_sha256"])).fetchone()
                if existing_route:
                    route = existing_route
                    target_route_id = route["route_id"]
                else:
                    target_route_id = secrets.token_hex(8)
                    label = standard_name or _label(f"{row['hospital']}-{row['campus']}-{row['environment']}", "路由名称", 100)
                    conn.execute("INSERT INTO routes(route_id,hospital,campus,environment,namespace,label,policy_sha256,status,created_at,alias,source,app_id) "
                                 "VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                                 (target_route_id, row["hospital"], row["campus"], row["environment"], row["namespace"],
                                  label, row["policy_sha256"], "active", now, standard_name, "approval", app_id))
                    route_created = True
                    route = conn.execute("SELECT * FROM routes WHERE route_id=?", (target_route_id,)).fetchone()

            if standard_name and route["alias"] != standard_name:
                conn.execute("UPDATE routes SET alias=?, label=?, source='approval' WHERE route_id=?",
                             (standard_name, standard_name, target_route_id))
            elif route["source"] == "admin":
                conn.execute("UPDATE routes SET source='approval', app_id=? WHERE route_id=? AND app_id=''", (app_id, target_route_id))

            device_id = row["approved_device_id"] or ""
            if reissue and device_id:
                dev_cur = conn.execute("SELECT revoked_at, route_id FROM devices WHERE device_id=?", (device_id,)).fetchone()
                if dev_cur and dev_cur["revoked_at"] is not None:
                    raise ApiError(409, "DEVICE_REVOKED", "原发放设备已撤销，禁止重新发放；请由院端提交新设备申请并显式选择替换")
            elif not reissue and device_id:
                dev_old = conn.execute("SELECT route_id, revoked_at FROM devices WHERE device_id=?", (device_id,)).fetchone()
                if dev_old and (dev_old["route_id"] != target_route_id or dev_old["revoked_at"] is not None):
                    device_id = ""
            if not device_id:
                device_id = secrets.token_hex(16)

            replace_device_id = (row["replaces_device_id"] or "") if reissue and "replaceDeviceId" not in body else (body.get("replaceDeviceId") or "")
            if replace_device_id:
                if not HEX32_RE.fullmatch(replace_device_id) or replace_device_id == device_id:
                    raise ApiError(400, "REPLACE_TARGET_INVALID", "替换目标设备 ID 无效或与新设备相同")
                old_dev = conn.execute("SELECT * FROM devices WHERE device_id=?", (replace_device_id,)).fetchone()
                if not old_dev or old_dev["route_id"] != target_route_id:
                    raise ApiError(409, "REPLACEMENT_ROUTE_MISMATCH", "替换目标设备不属于本路由（拒绝跨院替换）")

            # Rotate temporary agent token and approvalId on every prepare; store ONLY SHA-256 hashes.
            agent_token = new_token()
            agent_th = digest_text(agent_token)
            approval_id = secrets.token_hex(8)

            existing_rt = body.get("existingRequesterToken") or ""
            rt_to_return = None
            req_label = ""
            if existing_rt and not route_created:
                if not isinstance(existing_rt, str) or not TOKEN_RE.fullmatch(existing_rt):
                    raise ApiError(403, "REQUESTER_TOKEN_INVALID", "existingRequesterToken 格式无效")
                tk = digest_text(existing_rt)
                rt_row = conn.execute("SELECT * FROM route_tokens WHERE token_hash=? AND route_id=? AND role='requester'",
                                      (tk, target_route_id)).fetchone()
                if not rt_row or rt_row["revoked_at"] is not None or not hmac.compare_digest(rt_row["token_hash"], tk):
                    raise ApiError(403, "REQUESTER_TOKEN_INVALID", "请求端令牌不属于目标路由或已被撤销")
                rt_hash = tk  # already active hash on an existing route; hash-only reference here
                rt_to_return = None  # plugin already holds this token locally; do not echo it back unnecessarily
            else:
                rt_to_return = new_token()
                rt_hash = digest_text(rt_to_return)
                req_label = _label(body.get("requesterLabel") or f"plugin-{admin_label[:70]}", "请求方标识", 100)

            conn.execute(
                "UPDATE applications SET status='pending', stage='preparing', route_id=?, approved_device_id=?, standard_name=?, identity_label=?, "
                "decision_reason=?, approval_id=?, replaces_device_id=?, pending_agent_token_hash=?, pending_requester_token_hash=?, "
                "pending_requester_label=?, prepared_admin_token_hash=?, grant_envelope=NULL, reviewed_at=?, completed_at=NULL WHERE app_id=?",
                (target_route_id, device_id, standard_name, admin_label, reason, approval_id, replace_device_id,
                 agent_th, rt_hash, req_label, admin_th, now, app_id))
            self._audit(conn, "application.approve_prepared", actor, route_id=target_route_id, device_id=device_id, task_id=app_id,
                        detail={"appId": app_id, "approvalId": approval_id, "identityLabel": admin_label,
                                "standardName": standard_name, "replacesDeviceId": replace_device_id,
                                "routeCreated": route_created, "reissue": reissue}, now=now)
            return {
                "ok": True, "appId": app_id, "approvalId": approval_id, "routeId": target_route_id,
                "deviceId": device_id, "routeCreated": route_created,
                "agentToken": agent_token, "requesterToken": rt_to_return,
                "agentTokenSha256": agent_th, "policySha256": row["policy_sha256"],
                "hospital": row["hospital"], "campus": row["campus"],
                "environment": row["environment"], "namespace": row["namespace"], "identityLabel": admin_label,
                "standardName": standard_name, "reissue": reissue, "expiresAt": row["expires_at"],
            }

    def admin_deliver(self, token, app_id, body):
        if not isinstance(app_id, str) or not APP_ID_RE.fullmatch(app_id) or not isinstance(body, dict):
            raise ApiError(400, "DELIVERY_INVALID", "发放请求格式无效")
        approval_id = body.get("approvalId", "")
        grant = body.get("grant")
        agent_version = str(body.get("agentVersion", ""))[:50]
        if not isinstance(grant, dict) or set(grant) != {"alg", "epk", "cipher", "sig", "issuerPk", "aad", "agentTokenSha256"}:
            raise ApiError(400, "GRANT_FORMAT_INVALID", "发放封装字段不完整或含多余字段")
        if grant["alg"] != GRANT_ALG:
            raise ApiError(400, "GRANT_ALG_INVALID", "发放封装算法标识不支持")
        try:
            _b64_fixed(grant["epk"], 32, "临时公钥")
            _b64_fixed(grant["issuerPk"], 32, "签发方公钥")
            _b64_fixed(grant["sig"], 64, "签发签名")
            c_raw = base64.b64decode(grant["cipher"], validate=True) if isinstance(grant["cipher"], str) else b""
            if base64.b64encode(c_raw).decode("ascii") != grant["cipher"]:
                raise ValueError("发放密文 Base64 非规范编码")
        except ValueError as exc:
            raise ApiError(400, "GRANT_FORMAT_INVALID", str(exc) if str(exc) else "发放密文 Base64 无效") from None
        if (not 28 < len(c_raw) <= 65536 or not isinstance(grant["aad"], str) or len(grant["aad"]) > 512
                or not isinstance(grant["agentTokenSha256"], str) or not HEX64_RE.fullmatch(grant["agentTokenSha256"])):
            raise ApiError(400, "GRANT_FORMAT_INVALID", "发放密文长度、AAD 或设备令牌摘要无效")

        with self._tx() as conn:
            admin = self._auth_admin_tx(conn, token)
            actor = f"admin:{admin['label']}"
            now = self.now()
            row = conn.execute("SELECT * FROM applications WHERE app_id=?", (app_id,)).fetchone()
            if not row:
                raise ApiError(404, "APPLICATION_NOT_FOUND", "申请不存在")
            if row["status"] == "approved" and row["approval_id"] == approval_id:
                if row["grant_envelope"] and json.loads(row["grant_envelope"]).get("cipher") == grant["cipher"]:
                    return {"ok": True, "appId": app_id, "status": "approved", "routeId": row["route_id"],
                            "deviceId": row["approved_device_id"], "duplicate": True}
            if (row["status"] != "pending" or row["stage"] != "preparing"
                    or not isinstance(approval_id, str) or not row["approval_id"]
                    or not hmac.compare_digest(row["approval_id"], approval_id)
                    or not row["pending_agent_token_hash"] or not row["pending_requester_token_hash"]):
                raise ApiError(409, "DELIVERY_STATE_CONFLICT", "申请不在待发放状态或发放编号已过期（防止旧发放覆盖新审批）")
            if now >= row["expires_at"]:
                raise ApiError(410, "APPLICATION_EXPIRED", "申请已过期，禁止发放凭据")
            # Bound to the exact admin identity token hash that prepared this approval.
            if (not row["prepared_admin_token_hash"]
                    or not hmac.compare_digest(row["prepared_admin_token_hash"], admin["token_hash"])):
                raise ApiError(403, "ADMIN_BINDING_MISMATCH", "发放请求的管理员身份与准备阶段绑定的管理员不一致，拒绝交叉发放")

            route = conn.execute("SELECT status, policy_sha256 FROM routes WHERE route_id=?", (row["route_id"],)).fetchone()
            if not route or route["status"] != "active":
                raise ApiError(409, "ROUTE_DISABLED", "目标路由已停用、撤销或不存在，取消本次发放")
            if route["policy_sha256"] != row["policy_sha256"]:
                raise ApiError(409, "POLICY_MISMATCH", "路由当前策略指纹与准备审批策略不一致，拒绝发放")

            if not hmac.compare_digest(row["pending_agent_token_hash"], grant["agentTokenSha256"]):
                raise ApiError(409, "GRANT_TOKEN_HASH_MISMATCH", "发放包对应的设备令牌摘要与本次准备不一致（疑似旧轮换令牌）")
            expected_aad = grant_aad(app_id, row["route_id"] or "", row["approved_device_id"] or "", row["policy_sha256"], row["approval_id"])
            if not hmac.compare_digest(grant["aad"], expected_aad):
                raise ApiError(409, "GRANT_AAD_MISMATCH", "发放封装 AAD 与申请、设备、策略或发放编号绑定不符")
            if not HEX64_RE.fullmatch(row["pending_requester_token_hash"]):
                raise ApiError(409, "DELIVERY_STATE_CONFLICT", "临时请求令牌摘要无效")

            replaces_id = row["replaces_device_id"] or ""
            if replaces_id and replaces_id != row["approved_device_id"]:
                old_dev = conn.execute("SELECT * FROM devices WHERE device_id=?", (replaces_id,)).fetchone()
                if not old_dev or old_dev["route_id"] != row["route_id"]:
                    raise ApiError(409, "REPLACEMENT_ROUTE_MISMATCH", "替换目标设备不属于本路由")
                conn.execute("UPDATE devices SET disabled=1, revoked_at=COALESCE(revoked_at,?) WHERE device_id=?", (now, replaces_id))
                self._purge_tasks_tx(conn, "route_id=? AND device_id=?", (row["route_id"], replaces_id), now, "device_replaced")
                # Suppress any undelivered old grant envelopes for the replaced device as well.
                conn.execute("UPDATE applications SET grant_envelope=NULL WHERE approved_device_id=? AND completed_at IS NULL AND app_id<>?",
                             (replaces_id, app_id))
                self._audit(conn, "device.revoked", actor, route_id=row["route_id"], device_id=replaces_id,
                            detail={"reason": "replaced", "newDeviceId": row["approved_device_id"]}, now=now)

            prior_dev = conn.execute("SELECT route_id, revoked_at FROM devices WHERE device_id=?", (row["approved_device_id"],)).fetchone()
            if prior_dev and prior_dev["route_id"] != row["route_id"]:
                raise ApiError(409, "DEVICE_ROUTE_CONFLICT", "设备标识与路由归属冲突，拒绝覆盖其他路由设备")
            if prior_dev and prior_dev["revoked_at"] is not None:
                raise ApiError(409, "DEVICE_REVOKED", "目标设备在审批准备后已被撤销，取消本次发放")

            # Activate devices row and requester route_tokens row in the SAME commit, using hash-only values from DB.
            conn.execute(
                "INSERT INTO devices(device_id,route_id,name,agent_token_hash,policy_sha256,version,created_at,last_seen,disabled,revoked_at,"
                "sign_pk,device_fingerprint,app_id,identity_label) VALUES(?,?,?,?,?,?,?,NULL,0,NULL,?,?,?,?) "
                "ON CONFLICT(device_id) DO UPDATE SET agent_token_hash=excluded.agent_token_hash, sign_pk=excluded.sign_pk, "
                "device_fingerprint=excluded.device_fingerprint, app_id=excluded.app_id, identity_label=excluded.identity_label, "
                "policy_sha256=excluded.policy_sha256, version=excluded.version",
                (row["approved_device_id"], row["route_id"], row["device_name"], row["pending_agent_token_hash"],
                 row["policy_sha256"], agent_version or "2.1.0", now, row["sign_pk"], row["device_fingerprint"], app_id, row["identity_label"]))
            req_label = row["pending_requester_label"] or f"plugin-{admin['label'][:70]}"
            conn.execute(
                "INSERT OR IGNORE INTO route_tokens(token_hash,route_id,role,label,created_at,revoked_at) VALUES(?,?, 'requester', ?, ?, NULL)",
                (row["pending_requester_token_hash"], row["route_id"], req_label[:100], now))
            # The grant pins the receiving identity. Never infer it from another
            # requester on the route or accept a recipient chosen by the sender.
            conn.execute("INSERT INTO push_receivers(device_id,requester_hash) VALUES(?,?) "
                         "ON CONFLICT(device_id) DO UPDATE SET requester_hash=excluded.requester_hash",
                         (row["approved_device_id"], row["pending_requester_token_hash"]))
            conn.execute(
                "UPDATE applications SET status='approved', stage='approved', grant_envelope=?, pending_agent_token_hash='', "
                "pending_requester_token_hash='', pending_requester_label='', replaces_device_id='' WHERE app_id=?",
                (json.dumps(grant, separators=(",", ":")), app_id))
            self._audit(conn, "application.approved", actor, route_id=row["route_id"], device_id=row["approved_device_id"], task_id=app_id,
                        detail={"appId": app_id, "approvalId": approval_id, "identityLabel": row["identity_label"],
                                "standardName": row["standard_name"], "replacesDeviceId": replaces_id,
                                "preparedByAdmin": admin["label"],
                                "originalHospital": row["hospital"], "namespace": row["namespace"]}, now=now)
            return {"ok": True, "appId": app_id, "status": "approved", "routeId": row["route_id"],
                    "deviceId": row["approved_device_id"], "duplicate": False}

    def admin_reject(self, token, app_id, body):
        if not isinstance(app_id, str) or not APP_ID_RE.fullmatch(app_id) or not isinstance(body, dict):
            raise ApiError(400, "REJECT_INVALID", "拒绝请求格式无效")
        if set(body) - {"reason"}:
            raise ApiError(400, "REJECT_INVALID", "拒绝请求包含未声明字段")
        try:
            reason = _reason_text(body.get("reason", ""), "拒绝原因", 300, True)
        except ValueError as exc:
            raise ApiError(400, "REASON_REQUIRED", str(exc)) from None
        with self._tx() as conn:
            admin = self._auth_admin_tx(conn, token)
            now = self.now()
            row = conn.execute("SELECT * FROM applications WHERE app_id=?", (app_id,)).fetchone()
            if not row:
                raise ApiError(404, "APPLICATION_NOT_FOUND", "申请不存在")
            if row["status"] == "rejected":
                return {"ok": True, "appId": app_id, "status": "rejected", "reason": row["decision_reason"], "duplicate": True}
            if row["status"] != "pending":
                raise ApiError(409, "APPLICATION_NOT_PENDING", "仅待审核申请可拒绝；已批准未上线设备请用取消/停用或撤销")
            conn.execute("UPDATE applications SET status='rejected', stage='', decision_reason=?, identity_label=?, reviewed_at=?, "
                         "approved_device_id=NULL, route_id=NULL, "
                         "pending_agent_token_hash='', pending_requester_token_hash='', pending_requester_label='', "
                         "prepared_admin_token_hash='', grant_envelope=NULL WHERE app_id=?",
                         (reason, admin["label"], now, app_id))
            self._audit(conn, "application.rejected", f"admin:{admin['label']}", route_id=row["route_id"], task_id=app_id,
                        detail={"appId": app_id, "reason": reason}, now=now)
            return {"ok": True, "appId": app_id, "status": "rejected", "reason": reason, "duplicate": False}

    def audit_query(self, route_id=None, task_id=None, limit=200):
        limit = max(1, min(2000, int(limit)))
        clauses, args = [], []
        if route_id:
            clauses.append("route_id=?")
            args.append(route_id)
        if task_id:
            clauses.append("task_id=?")
            args.append(task_id)
        where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        conn = self._connect()
        try:
            rows = conn.execute(f"SELECT * FROM audit{where} ORDER BY id DESC LIMIT ?", (*args, limit)).fetchall()
        finally:
            conn.close()
        out = []
        for r in reversed(rows):
            out.append({
                "id": r["id"], "time": datetime.fromtimestamp(r["ts"], timezone.utc).isoformat(), "ts": r["ts"],
                "actor": r["actor"], "action": r["action"], "routeId": r["route_id"],
                "deviceId": r["device_id"], "taskId": r["task_id"], "detail": json.loads(r["detail"]),
            })
        return out

    def cleanup(self, audit_days=90):
        now = self.now()
        with self._tx() as conn:
            self._sweep_tx(conn, now)
            c1 = conn.execute("DELETE FROM audit WHERE ts<?", (now - max(1, int(audit_days)) * 86400,)).rowcount
            c2 = conn.execute("DELETE FROM pairing_tickets WHERE expires_at<? OR (used_at IS NOT NULL AND used_at<?)",
                              (now - 86400, now - 86400)).rowcount
            c3 = conn.execute("DELETE FROM tasks WHERE status IN ('confirmed','expired','cancelled') AND COALESCE(confirmed_at, result_expires_at, expires_at)<?",
                              (now - self.retention_seconds,)).rowcount
            c4 = conn.execute("DELETE FROM applications WHERE status IN ('rejected','expired','cancelled') AND created_at<?",
                              (now - max(7, int(audit_days)) * 86400,)).rowcount
        return {"auditDeleted": c1, "ticketsDeleted": c2, "tasksDeleted": c3, "applicationsDeleted": c4}


class RelayHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, handler, store):
        super().__init__(address, handler)
        self.store = store
        self._last_cleanup = time.time()

    def service_actions(self):
        now = time.time()
        if now - self._last_cleanup >= 10:
            self._last_cleanup = now
            try:
                self.store.sweep()
            except sqlite3.Error:
                pass

    def handle_error(self, request, client_address):
        pass


class Handler(BaseHTTPRequestHandler):
    timeout = 20
    server_version = "SIRelayV2"
    sys_version = ""

    def log_message(self, *args):
        pass

    def reply(self, status, obj):
        raw = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.reply_raw(status, raw, "application/json; charset=utf-8")

    def _drain_unread_body(self):
        if getattr(self, "_body_consumed", False):
            return
        try:
            n = int(self.headers.get("Content-Length", "0") or "0")
            if 0 < n <= 1024 * 1024:
                remaining = n
                while remaining > 0:
                    chunk = self.rfile.read(min(65536, remaining))
                    if not chunk:
                        break
                    remaining -= len(chunk)
            self._body_consumed = True
        except Exception:
            pass

    def reply_raw(self, status, raw, content_type):
        self._drain_unread_body()
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass

    def bearer(self):
        auth = self.headers.get("Authorization", "")
        if not auth.startswith("Bearer "):
            return None
        return auth[7:]

    def _read_raw(self):
        self._body_consumed = True
        if "Transfer-Encoding" in self.headers:
            raise ApiError(400, "TRANSFER_INVALID", "不支持分块传输编码")
        cl = self.headers.get("Content-Length")
        if cl is None:
            raise ApiError(411, "LENGTH_REQUIRED", "缺少 Content-Length")
        try:
            n = int(cl)
        except ValueError:
            raise ApiError(400, "LENGTH_INVALID", "Content-Length 无效") from None
        if n <= 0 or n > MAX_BODY:
            raise ApiError(413, "BODY_SIZE", "请求体大小不合法")
        raw = self.rfile.read(n)
        if len(raw) != n:
            raise ApiError(400, "BODY_SHORT", "请求体未完整接收")
        return raw

    def read_envelope(self):
        raw = self._read_raw()
        head_raw, sep, cipher = raw.partition(b"\n")
        if not sep or not head_raw or len(head_raw) > MAX_META_LINE or not cipher:
            raise ApiError(400, "ENVELOPE_INVALID", "密文封装须为首行 JSON 元数据加换行后接二进制密文")
        try:
            meta = json.loads(head_raw.decode("utf-8"))
        except (ValueError, UnicodeError):
            raise ApiError(400, "JSON_INVALID", "封装首行元数据无效") from None
        if not isinstance(meta, dict):
            raise ApiError(400, "JSON_OBJECT", "封装首行元数据须为对象")
        return meta, cipher

    def read_json(self, allow_empty=False):
        self._body_consumed = True
        if "Transfer-Encoding" in self.headers:
            raise ApiError(400, "TRANSFER_INVALID", "不支持分块传输编码")
        cl = self.headers.get("Content-Length")
        if cl is None:
            if allow_empty:
                return {}
            raise ApiError(411, "LENGTH_REQUIRED", "缺少 Content-Length")
        try:
            n = int(cl)
        except ValueError:
            raise ApiError(400, "LENGTH_INVALID", "Content-Length 无效") from None
        if allow_empty and n == 0:
            return {}
        if n <= 0 or n > MAX_BODY:
            raise ApiError(413, "BODY_SIZE", "请求体大小不合法")
        raw = self.rfile.read(n)
        if len(raw) != n:
            raise ApiError(400, "BODY_SHORT", "请求体未完整接收")
        try:
            obj = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeError, RecursionError):
            raise ApiError(400, "JSON_INVALID", "请求体不是有效 JSON") from None
        if not isinstance(obj, dict):
            raise ApiError(400, "JSON_OBJECT", "请求体必须为 JSON 对象")
        return obj

    def dispatch(self, method):
        try:
            self.server.service_actions()
            if "?" in self.path or "#" in self.path or urlsplit(self.path).query:
                raise ApiError(400, "QUERY_FORBIDDEN", "v2 接口不接受 URL 查询参数")
            path = self.path
            store = self.server.store
            if method == "GET" and path == ROOT + "/ping":
                return self.reply(200, {"ok": True, "service": "si-exchange-v2", "version": 2, "release": "2.3.0",
                                        "pushTtl": None, "pushRetention": PUSH_RETENTION})
            if method == "POST" and path == ROOT + "/applications":
                peer = self.client_address[0] if isinstance(self.client_address, tuple) else ""
                real_ip = self.headers.get("X-Real-IP", "") if peer in ("127.0.0.1", "::1") else ""
                peer = real_ip[:64] if re.fullmatch(r"[0-9a-fA-F:.]{3,45}", real_ip or "") else peer
                code, obj = store.submit_application(self.read_json(), peer_ip=peer)
                return self.reply(code, obj)
            m_app = re.fullmatch(re.escape(ROOT) + r"/applications/([0-9a-f]{24})(/(cancel|complete))?", path)
            if m_app:
                app_id, sub = m_app.group(1), m_app.group(3)
                if method == "GET" and not sub:
                    return self.reply(200, store.poll_application(app_id, self.bearer()))
                if method == "POST" and sub == "cancel":
                    body = self.read_json(allow_empty=True)
                    return self.reply(200, store.cancel_application(app_id, self.bearer(), str(body.get("reason", ""))[:300]))
                if method == "POST" and sub == "complete":
                    self.read_json(allow_empty=True)
                    return self.reply(200, store.complete_application(app_id, self.bearer()))
            if method == "GET" and path == ROOT + "/admin/overview":
                return self.reply(200, store.admin_overview(self.bearer()))
            m_adm_app = re.fullmatch(re.escape(ROOT) + r"/admin/applications/([0-9a-f]{24})/(approve|grant|reject)", path)
            if m_adm_app and method == "POST":
                app_id, sub = m_adm_app.group(1), m_adm_app.group(2)
                if sub == "approve":
                    return self.reply(200, store.admin_approve(self.bearer(), app_id, self.read_json()))
                if sub == "grant":
                    return self.reply(200, store.admin_deliver(self.bearer(), app_id, self.read_json()))
                return self.reply(200, store.admin_reject(self.bearer(), app_id, self.read_json()))
            if method == "POST" and path == ROOT + "/admin/devices/status":
                body = self.read_json()
                if set(body) - {"deviceId", "action"} or not isinstance(body.get("deviceId"), str) or not HEX32_RE.fullmatch(body["deviceId"]):
                    raise ApiError(400, "DEVICE_INVALID", "设备状态请求参数无效")
                try:
                    adm = store._auth_admin_public(self.bearer())
                    out = store.set_device_status(body["deviceId"], body.get("action"), actor=f"admin:{adm}")
                    return self.reply(200, {"ok": True, **out})
                except ValueError as exc:
                    raise ApiError(400, "ACTION_INVALID", str(exc)) from None
            if method == "POST" and path == ROOT + "/admin/routes/status":
                body = self.read_json()
                if set(body) - {"routeId", "status"} or not isinstance(body.get("routeId"), str) or not HEX16_RE.fullmatch(body["routeId"]):
                    raise ApiError(400, "ROUTE_INVALID", "路由状态请求参数无效")
                try:
                    adm = store._auth_admin_public(self.bearer())
                    out = store.set_route_status(body["routeId"], body.get("status"), actor=f"admin:{adm}")
                    return self.reply(200, {"ok": True, **out})
                except ValueError as exc:
                    raise ApiError(400, "STATUS_INVALID", str(exc)) from None
            if method == "POST" and path == ROOT + "/enroll":
                return self.reply(201, store.enroll(self.bearer(), self.read_json()))
            if method == "POST" and path == ROOT + "/agent/heartbeat":
                return self.reply(200, store.heartbeat(self.bearer(), self.read_json()))
            if method == "POST" and path == ROOT + "/agent/claim":
                return self.reply(200, store.claim(self.bearer(), self.read_json()))
            if method == "POST" and path == ROOT + "/agent/result":
                meta, cipher = self.read_envelope()
                return self.reply(200, store.submit_result(self.bearer(), meta, cipher))
            if method == "POST" and path == ROOT + "/agent/push":
                meta, cipher = self.read_envelope()
                return self.reply(200, store.publish_push(self.bearer(), meta, cipher))
            if method == "GET" and path == ROOT + "/inbox":
                return self.reply(200, store.inbox(self.bearer()))
            if method == "GET" and path == ROOT + "/route":
                return self.reply(200, store.route_info(self.bearer()))
            m = re.fullmatch(re.escape(ROOT) + r"/tasks/([0-9a-f]{32})(/(ack|cancel|result))?", path)
            if m:
                task_id, sub = m.group(1), m.group(3)
                if method == "PUT" and not sub:
                    meta, cipher = self.read_envelope()
                    code, obj = store.submit_task(self.bearer(), task_id, meta, cipher)
                    return self.reply(code, obj)
                if method == "GET" and not sub:
                    return self.reply(200, store.get_task(self.bearer(), task_id))
                if method == "GET" and sub == "result":
                    cipher = store.get_task_result_bytes(self.bearer(), task_id)
                    return self.reply_raw(200, cipher, "application/octet-stream")
                if method == "POST" and sub == "ack":
                    self.read_json(allow_empty=True)
                    return self.reply(200, store.ack_task(self.bearer(), task_id))
                if method == "POST" and sub == "cancel":
                    self.read_json(allow_empty=True)
                    return self.reply(200, store.cancel_task(self.bearer(), task_id))
            raise ApiError(404, "NOT_FOUND", "接口或资源不存在")
        except ApiError as exc:
            return self.reply(exc.status, {"error": exc.code, "message": exc.message})
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception:
            return self.reply(500, {"error": "INTERNAL", "message": "服务内部处理失败"})

    def do_GET(self):
        self.dispatch("GET")

    def do_POST(self):
        self.dispatch("POST")

    def do_PUT(self):
        self.dispatch("PUT")


def create(port, db_path, clock=None, **options):
    store = Store(db_path, clock=clock, **options)
    server = RelayHTTPServer(("127.0.0.1", int(port)), Handler, store)
    return server


def main():
    parser = argparse.ArgumentParser(description="源码交换中转服务 v2（仅监听 127.0.0.1，由前置 HTTPS 网关转发）")
    parser.add_argument("--port", type=int, default=int(os.environ.get("RELAY_V2_PORT", "18795")))
    parser.add_argument("--db", default=os.environ.get("RELAY_V2_DB") or str(Path(os.environ.get("STATE_DIRECTORY", ".")) / "relay-v2.sqlite3"))
    args = parser.parse_args()
    if not (0 <= args.port <= 65535):
        raise SystemExit("端口无效")
    server = create(args.port, args.db)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
