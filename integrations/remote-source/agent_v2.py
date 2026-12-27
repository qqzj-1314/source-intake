"""Hospital v2 unattended agent core: local policy enforcement, read-only Atelier fetch, E2E crypto, SQLite outbox recovery."""
import base64
import hashlib
import json
import os
import sqlite3
import threading
import time
from pathlib import Path

import crypto_v2
import exchange
import net_v2
import scope_v2
import vault_v2

AGENT_VERSION = "2.1.0"
LEDGER_SCHEMA = """
CREATE TABLE IF NOT EXISTS outbox (
    route_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    response_cipher BLOB NOT NULL,
    result_sha256 TEXT NOT NULL,
    outcome TEXT NOT NULL,
    audit_files TEXT NOT NULL,
    status TEXT NOT NULL,
    updated_at REAL NOT NULL,
    PRIMARY KEY(route_id, task_id)
);
CREATE TABLE IF NOT EXISTS local_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL,
    route_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    namespace TEXT NOT NULL,
    patterns_json TEXT NOT NULL,
    outcome TEXT NOT NULL,
    error_code TEXT,
    error_text TEXT NOT NULL,
    files_json TEXT NOT NULL,
    file_count INTEGER NOT NULL,
    total_bytes INTEGER NOT NULL
);
"""


class ScopeError(ValueError):
    pass


class DisabledError(Exception):
    pass


def fetch_scoped(atelier_cfg, password, patterns, policy):
    p = scope_v2.validate_policy(policy)
    try:
        checked = scope_v2.check_request_patterns(p, patterns)
    except ValueError as exc:
        raise ScopeError(str(exc)) from None
    namespace = atelier_cfg.get("namespace", "")
    if not namespace:
        raise ValueError("未配置 Atelier 命名空间")
    files = {}
    with exchange._client(atelier_cfg, password, namespace) as api:
        api.info()
        expanded = api.expand(checked)
        try:
            scope_v2.check_expanded_names(p, expanded)
        except ValueError as exc:
            raise ScopeError(str(exc)) from None
        total = 0
        for name in expanded:
            data = api.doc(name)
            if len(data) > scope_v2.MAX_BYTES_LIMIT or total + len(data) > min(p["maxBytes"], 4 * exchange.LIMIT):
                raise ValueError(f"整批源码字节超过策略上限，拒绝本次任务")
            total += len(data)
            files[name] = data
    return files


class Ledger:
    def __init__(self, path):
        self.path = str(path)
        Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(self.path, timeout=10)
        try:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(LEDGER_SCHEMA)
            conn.commit()
        finally:
            conn.close()

    def _conn(self):
        conn = sqlite3.connect(self.path, timeout=10)
        conn.row_factory = sqlite3.Row
        return conn

    def get(self, route_id, task_id):
        conn = self._conn()
        try:
            row = conn.execute("SELECT * FROM outbox WHERE route_id=? AND task_id=?", (route_id, task_id)).fetchone()
            return dict(row) if row else None
        finally:
            conn.close()

    def put_ready(self, route_id, task_id, cipher, sha, outcome, audit_files):
        conn = self._conn()
        try:
            conn.execute("INSERT OR REPLACE INTO outbox VALUES(?,?,?,?,?,?,?,?)",
                         (route_id, task_id, cipher, sha, outcome, json.dumps(audit_files, ensure_ascii=False),
                          "ready", time.time()))
            conn.commit()
        finally:
            conn.close()

    def mark_sent(self, route_id, task_id, sha):
        conn = self._conn()
        try:
            conn.execute("UPDATE outbox SET status='sent', updated_at=? WHERE route_id=? AND task_id=? AND result_sha256=?",
                         (time.time(), route_id, task_id, sha))
            conn.commit()
        finally:
            conn.close()

    def prune(self, max_age=7200, max_rows=32):
        conn = self._conn()
        try:
            cutoff = time.time() - max_age
            conn.execute("DELETE FROM outbox WHERE updated_at<? OR (status='sent' AND updated_at<?)", (cutoff, time.time() - 1800))
            conn.execute("DELETE FROM outbox WHERE route_id<>'' AND (route_id, task_id) NOT IN (SELECT route_id, task_id FROM outbox ORDER BY updated_at DESC LIMIT ?)",
                         (int(max_rows),))
            conn.execute("DELETE FROM local_audit WHERE ts<?", (time.time() - 90 * 86400,))
            conn.commit()
        finally:
            conn.close()

    def record_local_audit(self, record):
        total_bytes = sum(int(f["size"]) for f in record["files"])
        conn = self._conn()
        try:
            conn.execute("INSERT INTO local_audit(ts,route_id,task_id,namespace,patterns_json,outcome,error_code,error_text,files_json,file_count,total_bytes) "
                         "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                         (time.time(), record["routeId"], record["taskId"], record["namespace"],
                          json.dumps(record["patterns"], ensure_ascii=False), record["outcome"],
                          record.get("errorCode") or "", record.get("error") or "",
                          json.dumps(record["files"], ensure_ascii=False), len(record["files"]), total_bytes))
            conn.commit()
        finally:
            conn.close()

    def query_local_audit(self, limit=50, task_id=None):
        conn = self._conn()
        try:
            if task_id:
                rows = conn.execute("SELECT * FROM local_audit WHERE task_id=? ORDER BY id DESC LIMIT ?", (task_id, int(limit))).fetchall()
            else:
                rows = conn.execute("SELECT * FROM local_audit ORDER BY id DESC LIMIT ?", (int(limit),)).fetchall()
            out = []
            for r in reversed(rows):
                d = dict(r)
                d["patterns"] = json.loads(d.pop("patterns_json"))
                d["files"] = json.loads(d.pop("files_json"))
                out.append(d)
            return out
        finally:
            conn.close()


def _safe_str(value, limit=200):
    text = str(value or "")
    return "".join(ch for ch in text if ch.isprintable())[:limit]


def enroll_from_pairing(bundle_bytes, pin, atelier_cfg, password, policy, state_dir=None, service_dir=None,
                        device_name="院内源码服务", restrict=True):
    pack = crypto_v2.unpack_pairing(bundle_bytes, pin)
    norm_policy = scope_v2.validate_policy(policy)
    digest = scope_v2.policy_sha256(norm_policy)
    if pack.get("policySha256") != digest:
        raise ValueError("本机白名单策略指纹与管理端配对包批准的策略不一致（默认拒绝开通）")
    if pack.get("policy") is not None and scope_v2.policy_sha256(pack["policy"]) != digest:
        raise ValueError("配对包内策略与策略指纹不一致，拒绝导入")

    # Strictly compare hospital-confirmed identity (hospital/campus/environment/namespace) with pairing bundle BEFORE
    # any network pre-check or one-time ticket consumption, preventing cross-environment mis-pairing on shared namespace.
    local_hospital = str(atelier_cfg.get("hospital") or atelier_cfg.get("project") or "").strip()
    local_campus = str(atelier_cfg.get("campus") or "").strip()
    local_env = str(atelier_cfg.get("environment") or "").strip()
    ns = str(atelier_cfg.get("namespace") or "").strip()
    for label, value in (("医院", local_hospital), ("院区", local_campus), ("环境", local_env), ("命名空间", ns)):
        if not value:
            raise ValueError(f"注册前必须由院方确认并填写{label}（不得留空）")
    for field_key, local_val, label in (
        ("hospital", local_hospital, "医院"), ("campus", local_campus, "院区"), ("environment", local_env, "环境"),
    ):
        if pack.get(field_key) != local_val:
            raise ValueError(f"{label}与配对包批准值不一致（本机：{local_val} / 配对包：{pack.get(field_key)}），拒绝配对")
    if ns.casefold() != str(pack.get("namespace", "")).casefold():
        raise ValueError(f"配对路由命名空间 ({pack.get('namespace')}) 与本机确认命名空间 ({ns}) 不一致")
    at_cfg = {
        "url": str(atelier_cfg.get("url", "")).strip(),
        "namespace": ns,
        "user": str(atelier_cfg.get("user", "")).strip(),
        "tls_pin": str(atelier_cfg.get("tls_pin", "") or ""),
        "tls_url": str(atelier_cfg.get("tls_url", "") or ""),
        "project": local_hospital, "campus": local_campus, "environment": local_env,
    }
    # Pre-check Atelier credentials & namespace and relay TLS reachability BEFORE consuming the one-time ticket.
    exchange.test_connection({**at_cfg, "namespace": ns}, password)
    base_url = pack["baseUrl"]
    relay_pin = str(pack.get("relayTlsPin") or "").upper()
    relay_url = base_url if relay_pin else ""
    net_v2.ping(base_url, tls_pin=relay_pin, tls_url=relay_url)

    status, data = net_v2.http_json(base_url, "POST", "/enroll", token=pack["pairingToken"],
                                   payload={"deviceName": device_name, "policySha256": digest, "agentVersion": AGENT_VERSION},
                                   tls_pin=relay_pin, tls_url=relay_url, timeout=20)
    if status != 201 or not data.get("deviceId") or not data.get("agentToken"):
        raise ValueError(data.get("message") or f"设备配对注册失败（HTTP {status}）")
    # Verify registration response routeId, identity metadata and policy before persisting any credential files.
    if (data.get("routeId") != pack["routeId"] or data.get("hospital") != pack["hospital"]
            or data.get("campus") != pack["campus"] or data.get("environment") != pack["environment"]
            or str(data.get("namespace", "")).casefold() != ns.casefold() or data.get("policySha256") != digest):
        raise ValueError("注册响应的 routeId、医院/院区/环境/命名空间或策略指纹与配对包不符，拒绝保存凭据")

    envelope = {
        "version": 2, "baseUrl": base_url, "relayTlsPin": relay_pin, "relayTlsUrl": relay_url,
        "routeId": pack["routeId"], "routeKey": pack["routeKey"], "deviceId": data["deviceId"],
        "agentToken": data["agentToken"], "namespace": ns,
        "hospital": local_hospital, "project": local_hospital,
        "campus": local_campus, "environment": local_env,
        "policySha256": digest, "policy": norm_policy,
        "atelier": {**at_cfg, "password": password},
    }
    vault_v2.validate_envelope(envelope)
    if service_dir is not None:
        vault_v2.save_service_credentials(service_dir, envelope, restrict=restrict)
    if state_dir is not None:
        vault_v2.save_user_credentials(state_dir, envelope)
    public = {k: v for k, v in envelope.items() if k not in ("routeKey", "agentToken")}
    public["atelier"] = {k: v for k, v in envelope["atelier"].items() if k != "password"}
    return public


class HospitalAgent:
    def __init__(self, envelope, state_dir, heartbeat_interval=10.0, claim_interval=2.0,
                 retry_initial=2.0, retry_max=30.0, sleep=time.sleep):
        self.env = vault_v2.validate_envelope(dict(envelope))
        self.state_dir = Path(state_dir)
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.ledger = Ledger(self.state_dir / "agent-outbox.sqlite3")
        self.policy = self.env["policy"]
        self.namespace = self.env["namespace"]
        self.base_url = self.env["baseUrl"]
        self.route_id = self.env["routeId"]
        self.device_id = self.env["deviceId"]
        self.relay_pin = self.env.get("relayTlsPin", "")
        self.relay_url = self.env.get("relayTlsUrl", "")
        self.route_key = crypto_v2.decode_key32(self.env["routeKey"])
        self.req_key = crypto_v2.derive_key(self.route_key, "req")
        self.res_key = crypto_v2.derive_key(self.route_key, "res")
        self.heartbeat_interval = float(heartbeat_interval)
        self.claim_interval = float(claim_interval)
        self.retry_initial = float(retry_initial)
        self.retry_max = float(retry_max)
        self.sleep = sleep
        self._last_hb = 0.0
        self._backoff = self.retry_initial
        self._status_lock = threading.Lock()
        self._status = {
            "state": "starting", "online": False, "lastHeartbeat": None, "lastError": "", "lastTaskError": "",
            "processedTasks": 0, "failedTasks": 0, "activeTask": None, "routeId": self.route_id,
            "deviceId": self.device_id, "namespace": self.namespace, "policySha256": self.env["policySha256"],
            "updatedAt": time.time(),
        }
        self.status_path = self.state_dir / "agent-status.json"

    def get_status(self):
        with self._status_lock:
            return dict(self._status)

    def _set_status(self, **kw):
        with self._status_lock:
            self._status.update(kw)
            self._status["updatedAt"] = time.time()
            snapshot = dict(self._status)
        tmp = self.status_path.with_suffix(".tmp")
        try:
            tmp.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(tmp, self.status_path)
        except OSError:
            pass

    def _http(self, method, suffix, payload, timeout=20, auth=True):
        token = self.env["agentToken"] if auth else None
        status, data = net_v2.http_json(self.base_url, method, suffix, token=token, payload=payload,
                                       timeout=timeout, tls_pin=self.relay_pin, tls_url=self.relay_url)
        if status == 403 and data.get("error") in ("DEVICE_DISABLED", "ROUTE_DISABLED", "AGENT_AUTH"):
            raise DisabledError(data.get("message") or "设备或路由已停用/撤销")
        return status, data

    def _post_envelope(self, suffix, meta, cipher):
        status, data = net_v2.http_envelope(self.base_url, suffix, self.env["agentToken"], meta, cipher,
                                            timeout=30, tls_pin=self.relay_pin, tls_url=self.relay_url)
        if status == 403 and data.get("error") in ("DEVICE_DISABLED", "ROUTE_DISABLED", "AGENT_AUTH"):
            raise DisabledError(data.get("message") or "设备或路由已停用/撤销")
        return status, data

    def _build_failure(self, task_id, code, message):
        plain = {
            "version": 2, "kind": "result", "routeId": self.route_id, "deviceId": self.device_id,
            "taskId": task_id, "namespace": self.namespace, "ok": False, "errorCode": code,
            "error": _safe_str(message, 300), "files": [],
        }
        raw = json.dumps(plain, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        return crypto_v2.seal(self.res_key, crypto_v2.aad_result(self.route_id, self.device_id, task_id), raw), "failed", []

    def _fail(self, task_id, code, message, patterns=None):
        cipher, outcome, audit_files = self._build_failure(task_id, code, message)
        local = {"routeId": self.route_id, "taskId": task_id, "namespace": self.namespace, "patterns": patterns or [],
                 "outcome": "failed", "errorCode": code, "error": _safe_str(message, 300), "files": []}
        return cipher, outcome, audit_files, False, local

    def _execute_task(self, task):
        task_id = task["taskId"]
        if task.get("deviceId") != self.device_id or task.get("routeId") != self.route_id:
            return self._fail(task_id, "TARGET_MISMATCH", "任务目标设备或路由与当前凭据不符")
        try:
            req_cipher = crypto_v2.unb64(task.get("requestCipher", ""), self.req_key_len)
        except ValueError as exc:
            return self._fail(task_id, "CIPHER_INVALID", str(exc))
        try:
            plain = crypto_v2.open_sealed(self.req_key, crypto_v2.aad_request(self.route_id, self.device_id, task_id),
                                          req_cipher, max_len=512 * 1024)
            req = json.loads(plain.decode("utf-8"))
            if (not isinstance(req, dict) or req.get("version") != 2 or req.get("kind") != "request"
                    or req.get("routeId") != self.route_id or req.get("deviceId") != self.device_id
                    or req.get("taskId") != task_id):
                raise ValueError("请求明文来源/目标/任务绑定不符")
            if str(req.get("namespace", "")).casefold() != self.namespace.casefold():
                raise ValueError("请求命名空间与本机绑定命名空间不符")
            exp = req.get("expiresAt")
            if type(exp) is not int or exp != int(task["expiresAt"]):
                raise ValueError("请求有效期与云端任务截止时间不一致，疑似被篡改")
            if time.time() >= exp:
                return self._fail(task_id, "REQUEST_INVALID", "请求已过期，拒绝读取 Atelier", req.get("patterns") or [])
        except (ValueError, UnicodeError, json.JSONDecodeError, RecursionError) as exc:
            return self._fail(task_id, "REQUEST_INVALID", str(exc))

        req_patterns = req.get("patterns") if isinstance(req.get("patterns"), list) else []
        req_patterns = [p for p in req_patterns if isinstance(p, str)][:100]
        try:
            files = fetch_scoped(self.env["atelier"], self.env["atelier"]["password"], req.get("patterns"), self.policy)
        except ScopeError as exc:
            return self._fail(task_id, "SCOPE_DENIED", str(exc), req_patterns)
        except ValueError as exc:
            return self._fail(task_id, "ATELIER_ERROR", str(exc), req_patterns)
        except Exception as exc:
            return self._fail(task_id, "ATELIER_ERROR", f"Atelier 读取失败（{type(exc).__name__}）", req_patterns)

        entries = []
        audit_files = []
        for name, data in files.items():
            sha = hashlib.sha256(data).hexdigest()
            entries.append({"name": name, "size": len(data), "sha256": sha, "data": crypto_v2.b64(data)})
            audit_files.append({"name": name, "size": len(data), "sha256": sha})
        plain = {
            "version": 2, "kind": "result", "routeId": self.route_id, "deviceId": self.device_id,
            "taskId": task_id, "namespace": self.namespace, "ok": True, "errorCode": None, "error": None,
            "files": entries,
        }
        raw = json.dumps(plain, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if len(raw) > 23 * 1024 * 1024:
            return self._fail(task_id, "SIZE_EXCEEDED", "加密前结果体积超限", req_patterns)
        local = {"routeId": self.route_id, "taskId": task_id, "namespace": self.namespace, "patterns": req_patterns,
                 "outcome": "ok", "errorCode": "", "error": "", "files": audit_files}
        return crypto_v2.seal(self.res_key, crypto_v2.aad_result(self.route_id, self.device_id, task_id), raw), "ok", audit_files, True, local

    req_key_len = 512 * 1024

    def process_claimed(self, task):
        task_id = task["taskId"]
        self._set_status(activeTask=task_id)
        try:
            cached = self.ledger.get(self.route_id, task_id)
            if cached:
                cipher = cached["response_cipher"]
                sha = cached["result_sha256"]
                outcome = cached["outcome"]
                audit_files = json.loads(cached["audit_files"])
            else:
                cipher, outcome, audit_files, _, local_record = self._execute_task(task)
                self.ledger.record_local_audit(local_record)
                sha = hashlib.sha256(cipher).hexdigest()
                # Persist outbox BEFORE first network upload for crash/restart recovery and idempotent submit.
                self.ledger.put_ready(self.route_id, task_id, cipher, sha, outcome, audit_files)
                self.ledger.prune()

            attempts = 3
            for i in range(attempts):
                try:
                    # Only counts/status go to cloud; filename details stay in hospital local audit.
                    meta = {
                        "deviceId": self.device_id, "taskId": task_id, "leaseToken": task["leaseToken"],
                        "outcome": outcome, "resultSha256": sha,
                        "fileCount": len(audit_files), "totalBytes": sum(f["size"] for f in audit_files),
                    }
                    status, data = self._post_envelope("/agent/result", meta, cipher)
                    if status == 200 and data.get("ok"):
                        self.ledger.mark_sent(self.route_id, task_id, sha)
                        if outcome == "ok":
                            self._set_status(processedTasks=self.get_status()["processedTasks"] + 1)
                        else:
                            self._set_status(failedTasks=self.get_status()["failedTasks"] + 1)
                        return True
                    if data.get("error") in ("LEASE_EXPIRED", "TASK_EXPIRED", "TASK_NOT_FOUND", "TASK_NOT_LEASED"):
                        return False
                    if status in (403, 404, 409) and data.get("error") not in ("LEASE_MISMATCH",):
                        return False
                except DisabledError:
                    raise
                except net_v2.NetError:
                    if i + 1 < attempts:
                        self.sleep(0.2 * (i + 1))
                        continue
            return False
        finally:
            self._set_status(activeTask=None)

    def step(self):
        """One heartbeat + one task claim cycle. Raises DisabledError on revoked/disabled; NetError on network failure."""
        now = time.time()
        if now - self._last_hb >= self.heartbeat_interval or not self.get_status()["online"]:
            status, hb = self._http("POST", "/agent/heartbeat", {
                "deviceId": self.device_id, "policySha256": self.env["policySha256"], "agentVersion": AGENT_VERSION,
            }, timeout=15)
            if status != 200 or not hb.get("ok") or hb.get("policySha256") != self.env["policySha256"]:
                self._set_status(online=False, state="policy_mismatch", lastError=hb.get("message") or "策略指纹校验未通过")
                return False
            self._last_hb = now
            self._backoff = self.retry_initial
            self._set_status(online=True, state="online", lastHeartbeat=now, lastError="")

        status, data = self._http("POST", "/agent/claim", {
            "deviceId": self.device_id, "policySha256": self.env["policySha256"],
        }, timeout=20)
        if status != 200:
            self._set_status(online=False, lastError=data.get("message") or f"领取任务失败（HTTP {status}）")
            return False
        task = data.get("task")
        if not task:
            return False
        return self.process_claimed(task)

    def run_forever(self, stop_event):
        self._set_status(state="starting", online=False, lastError="")
        while not stop_event.is_set():
            try:
                processed = self.step()
            except DisabledError as exc:
                self._set_status(online=False, state="disabled", lastError=_safe_str(exc, 200))
                stop_event.wait(min(10.0, max(1.0, self.claim_interval * 4)))
                continue
            except (net_v2.NetError, OSError) as exc:
                self._set_status(online=False, state="reconnecting", lastError=_safe_str(exc, 200))
                delay = self._backoff
                self._backoff = min(self.retry_max, self._backoff * 2)
                stop_event.wait(delay)
                continue
            except Exception as exc:
                self._set_status(lastTaskError=_safe_str(f"{type(exc).__name__}: {exc}", 200))
                stop_event.wait(self.claim_interval)
                continue
            if not processed:
                stop_event.wait(self.claim_interval)
        self._set_status(state="stopped", online=False)
