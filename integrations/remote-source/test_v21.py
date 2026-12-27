"""2.1 unit & loopback integration tests. Stdlib unittest + local cryptography; loopback only, synthetic data."""
import hashlib
import http.client
import json
import os
import secrets
import sqlite3
import tempfile
import threading
import time
import unittest
from pathlib import Path

import admin_v2
import agent_v2
import crypto_v2
import enroll_v21
import net_v2
import relay_v2
import scope_v2
import service_v2
import vault_v2
from test_v2 import Clock, make_atelier, running

POLICY = {
    "version": 1, "classes": ["Exact.One.cls", "web.Sub.cls"], "packages": [],
    "webDirs": ["/csp/app/"], "maxFiles": 20, "maxBytes": 16 * 1024 * 1024,
}
ADMIN_TOKEN = "Adm1nToken_for_v21_tests_0123456789abcdefXYZ"  # 40 chars
ISSUER_KP = crypto_v2.gen_device_keypair()
ISSUER_PRIV_B64 = crypto_v2.b64(ISSUER_KP["signPriv"])
ISSUER_PUB_B64 = crypto_v2.b64(ISSUER_KP["signPub"])


def api(base, method, suffix, token=None, body=None):
    return net_v2.http_json(base, method, suffix, token=token, payload=body, timeout=15)


def seal_test_grant(app_id, route_id, device_id, policy_sha, approval_id, device_pk_b64, route_key_bytes, agent_token,
                    hospital, campus, environment, namespace, standard_name="", identity_label="ops"):
    aad = relay_v2.grant_aad(app_id, route_id, device_id, policy_sha, approval_id)
    payload = {
        "version": 1, "kind": "si-v21-grant", "appId": app_id, "routeId": route_id, "deviceId": device_id,
        "approvalId": approval_id, "routeKey": crypto_v2.b64(route_key_bytes), "agentToken": agent_token,
        "policySha256": policy_sha, "hospital": hospital, "campus": campus, "environment": environment,
        "namespace": namespace, "standardName": standard_name, "identityLabel": identity_label,
        "baseUrl": "http://127.0.0.1/source-exchange/v2", "issuedAt": int(time.time()),
    }
    return crypto_v2.seal_grant_for_device(device_pk_b64, ISSUER_PRIV_B64, aad, payload)


def provision_grant_for_app(store, admin_token, app_id, verification_code, **approve_extra):
    code, _ = None, None
    ap = store.admin_approve(admin_token, app_id, {"verificationCode": verification_code, "confirmedOnSite": True, **approve_extra})
    conn = store._connect()
    try:
        row = conn.execute("SELECT device_pk, policy_sha256 FROM applications WHERE app_id=?", (app_id,)).fetchone()
    finally:
        conn.close()
    rk = secrets.token_bytes(32)
    # For repeated approve during preparing, reuse same stored routeKey if previously saved by test harness via map.
    key = (row["device_pk"], ap["routeId"])
    if not hasattr(store, "_test_route_keys"):
        store._test_route_keys = {}
    if key in store._test_route_keys:
        rk = store._test_route_keys[key]
    else:
        store._test_route_keys[key] = rk
    grant = seal_test_grant(app_id, ap["routeId"], ap["deviceId"], ap["policySha256"], ap["approvalId"],
                            row["device_pk"], rk, ap["agentToken"], ap["hospital"], ap["campus"],
                            ap["environment"], ap["namespace"], ap["standardName"], ap["identityLabel"])
    store.admin_deliver(admin_token, app_id, {"approvalId": ap["approvalId"], "grant": grant, "agentVersion": "2.1.0"})
    return ap, rk, grant


class Relay21Base(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory(prefix="si21-test-", ignore_cleanup_errors=True)
        self.db_path = Path(self.td.name) / "relay.sqlite3"
        self.server = relay_v2.create(0, self.db_path, poll_min_interval=0.0)
        self.store = self.server.store
        self.store.ensure_admin_identity(ADMIN_TOKEN, "ops-main")
        self.http_thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.http_thread.start()
        self.base = f"http://127.0.0.1:{self.server.server_port}/source-exchange/v2"
        self.atelier = make_atelier({
            "Exact.One.cls": b"Class Exact.One\n{\n/// HOSP_MARKER_21\n}\n",
            "web.Sub.cls": b"Class web.Sub\n{\n/// SUB_MARKER_21\n}\n",
        })
        self.atelier_thread = threading.Thread(target=self.atelier.serve_forever, daemon=True)
        self.atelier_thread.start()
        self.atelier_url = f"http://127.0.0.1:{self.atelier.server_port}"
        self.pdigest = scope_v2.policy_sha256(POLICY)

    def tearDown(self):
        self.atelier.shutdown()
        self.atelier.server_close()
        self.atelier_thread.join(timeout=5)
        self.server.shutdown()
        self.server.server_close()
        self.http_thread.join(timeout=5)
        self.td.cleanup()

    def app_payload(self, hospital="示例医院", campus="本部", env="生产", ns="HIS", kp=None):
        kp = kp or crypto_v2.gen_device_keypair()
        secret = secrets.token_urlsafe(32)
        body = {
            "appSecretHash": relay_v2.digest_text(secret), "hospital": hospital, "campus": campus, "environment": env,
            "namespace": ns, "deviceName": "测试终端A", **crypto_v2.device_keys_public_b64(kp),
            "policySha256": self.pdigest,
            "policySummary": {"classCount": 2, "packageCount": 0, "webDirCount": 1, "maxFiles": 20, "maxBytes": 16 * 1024 * 1024},
        }
        return body, secret, kp


class MigrationAndAdminTests(Relay21Base):
    def test_sqlite_idempotent_migration_preserves_2_0_routes_and_tasks(self):
        # Simulate a pre-existing 2.0 DB without new columns/tables and with one live 2.0 route+task.
        legacy_path = Path(self.td.name) / "legacy20.sqlite3"
        conn = sqlite3.connect(legacy_path)
        conn.executescript(relay_v2.SCHEMA.split("CREATE TABLE IF NOT EXISTS admin_identities")[0])
        # Force legacy tables lacking 2.1 columns.
        conn.executescript("DROP TABLE routes; DROP TABLE devices;")
        conn.executescript("""
        CREATE TABLE routes (route_id TEXT PRIMARY KEY, hospital TEXT NOT NULL, campus TEXT NOT NULL,
            environment TEXT NOT NULL, namespace TEXT NOT NULL, label TEXT NOT NULL,
            policy_sha256 TEXT NOT NULL, status TEXT NOT NULL, created_at REAL NOT NULL);
        CREATE TABLE devices (device_id TEXT PRIMARY KEY, route_id TEXT NOT NULL, name TEXT NOT NULL,
            agent_token_hash TEXT NOT NULL UNIQUE, policy_sha256 TEXT NOT NULL, version TEXT NOT NULL DEFAULT '',
            created_at REAL NOT NULL, last_seen REAL, disabled INTEGER NOT NULL DEFAULT 0, revoked_at REAL);
        """)
        conn.execute("INSERT INTO routes VALUES('0123456789abcdef','旧医院','本部','生产','HIS','旧路由',?,'active',1.0)", (self.pdigest,))
        conn.commit()
        conn.close()

        s1 = relay_v2.Store(legacy_path, poll_min_interval=0)
        s2 = relay_v2.Store(legacy_path, poll_min_interval=0)  # second init must be a no-op
        created = s1.create_route("新院", "东院", "测试", "HIS", policy_sha256=self.pdigest)
        self.assertTrue(s1.get_route("0123456789abcdef"))
        c_ro = sqlite3.connect(legacy_path)
        try:
            cols_r = {r[1] for r in c_ro.execute("PRAGMA table_info(routes)").fetchall()}
        finally:
            c_ro.close()
        self.assertIn("alias", cols_r)
        # Old 2.0 pairing ticket & enroll still work end-to-end.
        ticket = s1.issue_ticket("0123456789abcdef", self.pdigest, 600)
        en = s1.enroll(ticket["pairingToken"], {"deviceName": "2.0老设备", "policySha256": self.pdigest})
        self.assertTrue(s1.heartbeat(en["agentToken"], {"deviceId": en["deviceId"], "policySha256": self.pdigest})["ok"])

    def test_admin_identity_hash_only_no_public_registration_and_revocation_rules(self):
        # Inspect SQLite file raw bytes: plaintext admin token must not appear anywhere on disk.
        raw_db = self.db_path.read_bytes()
        self.assertNotIn(ADMIN_TOKEN.encode(), raw_db)
        self.assertIn(hashlib.sha256(ADMIN_TOKEN.encode()).hexdigest().encode(), raw_db)

        # Public unauthenticated calls to admin endpoints rejected; no HTTP admin creation route exists.
        st, d = api(self.base, "GET", "/admin/overview")
        self.assertEqual(st, 403)
        self.assertEqual(d["error"], "ADMIN_AUTH")
        for fake_path in ("/admin/register", "/admin/add-admin", "/admin/create"):
            st, _ = api(self.base, "POST", fake_path, body={"label": "hacker", "adminToken": "x"})
            self.assertEqual(st, 404)
        st, d = api(self.base, "GET", "/admin/overview", token=secrets.token_urlsafe(32))
        self.assertEqual(st, 403)

        # Valid admin via HTTP works and overview never leaks token hash or secrets.
        st, ov = api(self.base, "GET", "/admin/overview", token=ADMIN_TOKEN)
        self.assertEqual(st, 200)
        self.assertEqual(ov["adminLabel"], "ops-main")
        self.assertNotIn("token_hash", json.dumps(ov))
        self.assertNotIn(ADMIN_TOKEN, json.dumps(ov))

        # Refuse revoking last admin, then allow after adding second admin.
        with self.assertRaises(relay_v2.ApiError) as ctx:
            self.store.revoke_admin_identity("ops-main")
        self.assertEqual(ctx.exception.code, "LAST_ADMIN")
        second = self.store.add_admin_identity("ops-second")
        revoked = self.store.revoke_admin_identity("ops-main")
        self.assertEqual(revoked, 1)
        self.assertRaises(relay_v2.ApiError, self.store.admin_overview, ADMIN_TOKEN)
        self.assertTrue(self.store.admin_overview(second)["ok"])
        actions = [e["action"] for e in self.store.audit_query(limit=200)]
        self.assertIn("admin.identity_added", actions)
        self.assertIn("admin.identity_revoked", actions)


class ApplicationSecurityTests(Relay21Base):
    def test_forbidden_fields_rate_limit_idempotency_poll_restrictions_and_expiry(self):
        body, secret, kp = self.app_payload()
        for bad_key, bad_val in [("url", "https://secret-atelier:443"), ("password", "pw"), ("user", "admin"),
                                 ("privateKey", "xxx"), ("patterns", ["A.cls"]), ("files", [{"name": "A.cls"}]),
                                 ("routeKey", crypto_v2.b64(b"r" * 32)), ("adminToken", "t" * 40), ("extra", 1)]:
            bad = dict(body, **{bad_key: bad_val})
            st, d = api(self.base, "POST", "/applications", body=bad)
            self.assertEqual(st, 400, (bad_key, d))
            self.assertEqual(d["error"], "APPLICATION_FIELDS_INVALID")
        # policySummary must not carry names/paths
        bad = json.loads(json.dumps(body))
        bad["policySummary"]["classes"] = ["Exact.One.cls"]
        st, _ = api(self.base, "POST", "/applications", body=bad)
        self.assertEqual(st, 400)

        # Valid submit + idempotent retry + conflicting content.
        st, r1 = api(self.base, "POST", "/applications", body=body)
        self.assertEqual(st, 201)
        st, r2 = api(self.base, "POST", "/applications", body=body)
        self.assertEqual(st, 200)
        self.assertTrue(r2["duplicate"] and r1["appId"] == r2["appId"])
        body_diff = dict(body, deviceName="改名设备")
        st, d = api(self.base, "POST", "/applications", body=body_diff)
        self.assertEqual(st, 409)
        self.assertEqual(d["error"], "APPLICATION_CONFLICT")

        # Duplicate pending for same fingerprint+identity rejected, but same fingerprint different env allowed.
        dup_body = dict(body, appSecretHash=relay_v2.digest_text(secrets.token_urlsafe(32)))
        st, d = api(self.base, "POST", "/applications", body=dup_body)
        self.assertEqual(st, 409)
        self.assertEqual(d["error"], "DUPLICATE_PENDING_APPLICATION")
        env2_body, env2_secret, _ = self.app_payload(env="测试", kp=kp)
        st, r_env2 = api(self.base, "POST", "/applications", body=env2_body)
        self.assertEqual(st, 201)

        # Restricted polling: other appSecret / admin token / wrong app cannot read application; cannot access route/tasks.
        app_id = r1["appId"]
        st, _ = api(self.base, "GET", f"/applications/{app_id}", token=env2_secret)
        self.assertEqual(st, 403)
        st, _ = api(self.base, "GET", f"/applications/{app_id}", token=ADMIN_TOKEN)
        self.assertEqual(st, 403)
        st, _ = api(self.base, "GET", "/admin/overview", token=secret)
        self.assertEqual(st, 403)
        st, _ = api(self.base, "GET", "/route", token=secret)
        self.assertEqual(st, 403)
        # URL query parameters rejected by HTTP layer.
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=10)
        conn.request("GET", f"/source-exchange/v2/applications/{app_id}?full=1", headers={"Authorization": "Bearer " + secret})
        resp = conn.getresponse()
        self.assertEqual(resp.status, 400)
        resp.read()
        conn.close()

        # Separate Store with strict poll interval & rate limits + fake clock for deterministic expiry.
        clk = Clock()
        limited = relay_v2.Store(Path(self.td.name) / "limits.sqlite3", clock=clk, poll_min_interval=10.0,
                                 app_ttl_seconds=3600, app_rate_per_ip=2, app_rate_global=10, app_rate_per_device=10)
        limited.ensure_admin_identity(ADMIN_TOKEN, "ops-main")
        b1, s1_, _ = self.app_payload(hospital="限流A")
        b2, s2_, _ = self.app_payload(hospital="限流B")
        b3, s3_, _ = self.app_payload(hospital="限流C")
        self.assertEqual(limited.submit_application(b1, "1.2.3.4")[0], 201)
        self.assertEqual(limited.submit_application(b2, "1.2.3.4")[0], 201)
        with self.assertRaises(relay_v2.ApiError) as ctx:
            limited.submit_application(b3, "1.2.3.4")
        self.assertEqual(ctx.exception.status, 429)

        app_limited = self.app_id_of(limited, b1)
        limited.poll_application(app_limited, s1_)
        with self.assertRaises(relay_v2.ApiError) as ctx:
            limited.poll_application(app_limited, s1_)
        self.assertEqual(ctx.exception.code, "POLL_TOO_FAST")
        clk.advance(11)
        self.assertEqual(limited.poll_application(app_limited, s1_)["status"], "pending")
        clk.advance(3601)
        limited.sweep()
        expired = limited.poll_application(app_limited, s1_)
        self.assertEqual(expired["status"], "expired")
        with self.assertRaises(relay_v2.ApiError) as ctx:
            limited.admin_approve(ADMIN_TOKEN, app_limited,
                                  {"verificationCode": expired["verificationCode"], "confirmedOnSite": True})
        self.assertEqual(ctx.exception.code, "APPLICATION_CLOSED")

    @staticmethod
    def app_id_of(store, body):
        return hashlib.sha256(bytes.fromhex(body["appSecretHash"])).hexdigest()[:24]


class StateMachineAndCryptoTests(Relay21Base):
    def test_approval_verification_code_pending_preparing_leak_free_and_rejection(self):
        body, secret, _ = self.app_payload()
        _, sub = self.store.submit_application(body)
        app_id = sub["appId"]
        vcode = sub["verificationCode"]

        # Wrong admin token, missing onsite confirmation, wrong verification code all rejected and audited.
        with self.assertRaises(relay_v2.ApiError):
            self.store.admin_approve("wrong-" + "x" * 30, app_id, {"verificationCode": vcode, "confirmedOnSite": True})
        with self.assertRaises(relay_v2.ApiError) as c1:
            self.store.admin_approve(ADMIN_TOKEN, app_id, {"verificationCode": vcode, "confirmedOnSite": False})
        self.assertEqual(c1.exception.code, "ONSITE_CONFIRM_REQUIRED")
        with self.assertRaises(relay_v2.ApiError) as c2:
            self.store.admin_approve(ADMIN_TOKEN, app_id, {"verificationCode": "AAAA-AAAA", "confirmedOnSite": True})
        self.assertEqual(c2.exception.code, "VERIFICATION_CODE_MISMATCH")

        # Approve to preparing (before deliver): poll must still be pending and contain NO tokens/credentials, devices table empty.
        ap1 = self.store.admin_approve(ADMIN_TOKEN, app_id, {"verificationCode": vcode, "confirmedOnSite": True})
        poll = self.store.poll_application(app_id, secret)
        self.assertEqual(poll["status"], "pending")
        self.assertEqual(poll["stage"], "preparing")
        blob = json.dumps(poll, ensure_ascii=False)
        self.assertNotIn(ap1["agentToken"], blob)
        self.assertNotIn(ap1.get("requesterToken") or "___none___", blob)
        self.assertNotIn("grant", poll)
        conn = self.store._connect()
        dev_count = conn.execute("SELECT COUNT(*) AS c FROM devices").fetchone()["c"]
        rt_before = conn.execute("SELECT COUNT(*) AS c FROM route_tokens").fetchone()["c"]
        conn.close()
        self.assertEqual(dev_count, 0, "devices must NOT exist before sealed grant delivery")

        # Repeat approve during preparing keeps ONE routeId/deviceId but ROTATES temporary tokens and approvalId; still hash-only.
        ap2 = self.store.admin_approve(ADMIN_TOKEN, app_id, {"verificationCode": vcode.lower().replace("-", ""), "confirmedOnSite": True})
        self.assertEqual((ap1["routeId"], ap1["deviceId"]), (ap2["routeId"], ap2["deviceId"]))
        self.assertNotEqual(ap1["approvalId"], ap2["approvalId"])
        self.assertNotEqual(ap1["agentToken"], ap2["agentToken"])
        self.assertTrue(ap2["requesterToken"])
        self.assertNotEqual(ap1["requesterToken"], ap2["requesterToken"])
        c_chk = self.store._connect()
        try:
            rt_route_count = c_chk.execute("SELECT COUNT(*) AS c FROM route_tokens WHERE route_id=?", (ap1["routeId"],)).fetchone()["c"]
            dev_route_count = c_chk.execute("SELECT COUNT(*) AS c FROM devices WHERE route_id=?", (ap1["routeId"],)).fetchone()["c"]
            row_hashes = c_chk.execute("SELECT pending_agent_token, pending_requester_token FROM applications WHERE app_id=?", (app_id,)).fetchone() \
                if "pending_agent_token" in {r[1] for r in c_chk.execute("PRAGMA table_info(applications)").fetchall()} else None
            row_hash_only = c_chk.execute("SELECT pending_agent_token_hash, pending_requester_token_hash FROM applications WHERE app_id=?", (app_id,)).fetchone()
        finally:
            c_chk.close()
        self.assertEqual(rt_route_count, 0, "route_tokens must NOT be active before deliver")
        self.assertEqual(dev_route_count, 0, "devices must NOT exist before deliver")
        self.assertEqual(row_hash_only[0], relay_v2.digest_text(ap2["agentToken"]))
        self.assertEqual(row_hash_only[1], relay_v2.digest_text(ap2["requesterToken"]))
        if row_hashes:
            self.assertIsNone(row_hashes[0])
            self.assertIsNone(row_hashes[1])
        # Check main DB AND WAL files contain NO plaintext token values at all.
        db_files = [p for p in (Path(self.store.db_path), Path(self.store.db_path + "-wal")) if p.exists()]
        self.assertTrue(len(db_files) >= 1)
        for f in db_files:
            raw = f.read_bytes()
            for tok in (ap1["agentToken"], ap2["agentToken"], ap1["requesterToken"], ap2["requesterToken"]):
                self.assertNotIn(tok.encode(), raw, f"{f.name} must not contain plaintext token")
        # Late deliver from the rotated-away first prepare fails cleanly.
        late_grant = seal_test_grant(app_id, ap1["routeId"], ap1["deviceId"], self.pdigest, ap1["approvalId"],
                                     body["devicePk"], secrets.token_bytes(32), ap1["agentToken"], "示例医院", "本部", "生产", "HIS")
        with self.assertRaises(relay_v2.ApiError) as cl:
            self.store.admin_deliver(ADMIN_TOKEN, app_id, {"approvalId": ap1["approvalId"], "grant": late_grant})
        self.assertEqual(cl.exception.code, "DELIVERY_STATE_CONFLICT")

        # Reject requires reason; after reject no grant, temp tokens wiped, cannot later deliver or approve.
        with self.assertRaises(relay_v2.ApiError):
            self.store.admin_reject(ADMIN_TOKEN, app_id, {"reason": "   "})
        rej = self.store.admin_reject(ADMIN_TOKEN, app_id, {"reason": "现场未找到该终端负责人"})
        self.assertEqual(rej["status"], "rejected")
        poll2 = self.store.poll_application(app_id, secret)
        self.assertEqual(poll2["status"], "rejected")
        self.assertEqual(poll2["reason"], "现场未找到该终端负责人")
        self.assertIsNone(poll2.get("grant"))
        with self.assertRaises(relay_v2.ApiError):
            self.store.admin_deliver(ADMIN_TOKEN, app_id, {"approvalId": ap2["approvalId"], "grant": {}})
        with self.assertRaises(relay_v2.ApiError):
            self.store.admin_approve(ADMIN_TOKEN, app_id, {"verificationCode": vcode, "confirmedOnSite": True})

    def test_replay_of_old_grant_rejected_after_reissue_and_cross_site_isolation(self):
        body, secret, kp = self.app_payload(hospital="甲院", env="生产")
        _, sub = self.store.submit_application(body)
        app_id = sub["appId"]
        ap, rk1, grant1 = provision_grant_for_app(self.store, ADMIN_TOKEN, app_id, sub["verificationCode"], standardName="标准甲院")
        p1 = self.store.poll_application(app_id, secret)
        opened = crypto_v2.open_grant_envelope(p1["grant"], kp["xPriv"], p1["grant"]["aad"], ISSUER_PUB_B64)
        self.assertEqual(opened["routeKey"], crypto_v2.b64(rk1))
        self.assertEqual(opened["standardName"], "标准甲院")
        # Route alias & original hospital preserved.
        route_pub = self.store.get_route(ap["routeId"])
        self.assertEqual(route_pub["alias"], "标准甲院")
        self.assertEqual(route_pub["hospital"], "甲院")
        # NOT completed yet -> interrupted uncompleted delivery allows explicit reissue recovery.
        ap_r = self.store.admin_approve(ADMIN_TOKEN, app_id, {
            "verificationCode": sub["verificationCode"], "confirmedOnSite": True, "reissue": True, "routeId": ap["routeId"]})
        self.assertNotEqual(ap_r["approvalId"], ap["approvalId"])
        self.assertNotEqual(ap_r["agentToken"], ap["agentToken"])
        grant_r = seal_test_grant(app_id, ap_r["routeId"], ap_r["deviceId"], ap_r["policySha256"], ap_r["approvalId"],
                                  body["devicePk"], rk1, ap_r["agentToken"], "甲院", "本部", "生产", "HIS", "标准甲院", "ops-main")
        # Try delivering with OLD approvalId -> rejected, protects from late overwrite.
        with self.assertRaises(relay_v2.ApiError) as c:
            self.store.admin_deliver(ADMIN_TOKEN, app_id, {"approvalId": ap["approvalId"], "grant": grant1})
        self.assertEqual(c.exception.code, "DELIVERY_STATE_CONFLICT")
        self.store.admin_deliver(ADMIN_TOKEN, app_id, {"approvalId": ap_r["approvalId"], "grant": grant_r})
        p_new = self.store.poll_application(app_id, secret)
        # Replaying OLD grant into new response context is rejected because inner approvalId differs from new poll approvalId.
        opened_old = crypto_v2.open_grant_envelope(p1["grant"], kp["xPriv"], p1["grant"]["aad"], ISSUER_PUB_B64)
        self.assertNotEqual(opened_old["approvalId"], p_new["approvalId"])
        # Old agentToken is no longer valid; new one works.
        self.assertRaises(relay_v2.ApiError, self.store.heartbeat, ap["agentToken"], {"deviceId": ap["deviceId"], "policySha256": self.pdigest})
        self.assertTrue(self.store.heartbeat(ap_r["agentToken"], {"deviceId": ap_r["deviceId"], "policySha256": self.pdigest})["ok"])
        # Once completed, further reissue is refused (no silent reissue of completed device).
        self.store.complete_application(app_id, secret)
        self.assertIsNone(self.store.poll_application(app_id, secret)["grant"])
        with self.assertRaises(relay_v2.ApiError) as cc:
            self.store.admin_approve(ADMIN_TOKEN, app_id, {
                "verificationCode": sub["verificationCode"], "confirmedOnSite": True, "reissue": True, "routeId": ap["routeId"]})
        self.assertEqual(cc.exception.code, "APPLICATION_COMPLETED")

        # Standard name mismatch AAD / tampered signature / wrong issuer key all rejected locally.
        bad_sig_grant = dict(p_new["grant"], sig=crypto_v2.b64(b"z" * 64))
        self.assertRaises(ValueError, crypto_v2.open_grant_envelope, bad_sig_grant, kp["xPriv"], p_new["grant"]["aad"], ISSUER_PUB_B64)
        other_issuer = crypto_v2.gen_device_keypair()
        self.assertRaises(ValueError, crypto_v2.open_grant_envelope, p_new["grant"], kp["xPriv"], p_new["grant"]["aad"],
                          crypto_v2.b64(other_issuer["signPub"]))

    def test_explicit_replacement_deferred_until_deliver_revokes_old_only_on_same_route(self):
        body1, secret1, kp1 = self.app_payload(hospital="同院", env="生产")
        _, sub1 = self.store.submit_application(body1)
        ap1, rk1, _ = provision_grant_for_app(self.store, ADMIN_TOKEN, sub1["appId"], sub1["verificationCode"])
        d1 = ap1["deviceId"]
        old_agent_token = ap1["agentToken"]

        # Also create a second unrelated hospital route+device whose tasks must NOT be touched by replacement.
        body_b, _, _ = self.app_payload(hospital="别院", campus="西院", env="测试")
        _, sub_b = self.store.submit_application(body_b)
        ap_b, _, _ = provision_grant_for_app(self.store, ADMIN_TOKEN, sub_b["appId"], sub_b["verificationCode"])
        other_dev = ap_b["deviceId"]

        # Insert one queued task on old device and one on unrelated route/device directly to verify scoped purge.
        conn = sqlite3.connect(self.store.db_path)
        conn.execute("INSERT INTO tasks(route_id,task_id,device_id,status,created_at,expires_at,request_cipher,request_sha256,attempts,requester_hash) "
                     "VALUES(?,?,?,?,?,?,?,?,0,?)", (ap1["routeId"], "3" * 32, d1, "queued", time.time(), time.time() + 300, b"x" * 40, "h", "seed"))
        conn.execute("INSERT INTO tasks(route_id,task_id,device_id,status,created_at,expires_at,request_cipher,request_sha256,attempts,requester_hash) "
                     "VALUES(?,?,?,?,?,?,?,?,0,?)", (ap_b["routeId"], "4" * 32, other_dev, "queued", time.time(), time.time() + 300, b"y" * 40, "h", "seed"))
        conn.commit()
        conn.close()

        # New device application for SAME 4-tuple with replaceDeviceId=d1. Also test cross-route replace rejection first.
        body2, secret2, kp2 = self.app_payload(hospital="同院", env="生产")
        _, sub2 = self.store.submit_application(body2)
        with self.assertRaises(relay_v2.ApiError) as cm:
            self.store.admin_approve(ADMIN_TOKEN, sub2["appId"], {
                "verificationCode": sub2["verificationCode"], "confirmedOnSite": True,
                "routeId": ap_b["routeId"], "replaceDeviceId": other_dev})
        self.assertEqual(cm.exception.code, "ROUTE_IDENTITY_MISMATCH")

        ap_new = self.store.admin_approve(ADMIN_TOKEN, sub2["appId"], {
            "verificationCode": sub2["verificationCode"], "confirmedOnSite": True, "replaceDeviceId": d1})
        # Before deliver, old device still active (not revoked prematurely).
        c_q1 = self.store._connect()
        try:
            row_old = c_q1.execute("SELECT revoked_at FROM devices WHERE device_id=?", (d1,)).fetchone()
            self.assertIsNone(row_old["revoked_at"])
            dpub = c_q1.execute("SELECT device_pk FROM applications WHERE app_id=?", (sub2["appId"],)).fetchone()["device_pk"]
        finally:
            c_q1.close()
        aad = relay_v2.grant_aad(sub2["appId"], ap_new["routeId"], ap_new["deviceId"], self.pdigest, ap_new["approvalId"])
        grant2 = crypto_v2.seal_grant_for_device(dpub, ISSUER_PRIV_B64, aad, {
            "version": 1, "kind": "si-v21-grant", "appId": sub2["appId"], "routeId": ap_new["routeId"],
            "deviceId": ap_new["deviceId"], "approvalId": ap_new["approvalId"],
            "routeKey": crypto_v2.b64(rk1), "agentToken": ap_new["agentToken"], "policySha256": self.pdigest,
            "hospital": "同院", "campus": "本部", "environment": "生产", "namespace": "HIS",
            "standardName": "", "identityLabel": "ops-main",
        })
        self.store.admin_deliver(ADMIN_TOKEN, sub2["appId"], {"approvalId": ap_new["approvalId"], "grant": grant2})

        conn = self.store._connect()
        old_dev = conn.execute("SELECT disabled, revoked_at FROM devices WHERE device_id=?", (d1,)).fetchone()
        t_old_row = conn.execute("SELECT status, request_cipher FROM tasks WHERE task_id=?", ("3" * 32,)).fetchone()
        t_keep_row = conn.execute("SELECT status, request_cipher FROM tasks WHERE task_id=?", ("4" * 32,)).fetchone()
        conn.close()
        self.assertIsNotNone(old_dev["revoked_at"])
        self.assertEqual(old_dev["disabled"], 1)
        self.assertEqual(t_old_row["status"], "cancelled")
        self.assertIsNone(t_old_row["request_cipher"])
        self.assertEqual(t_keep_row["status"], "queued")
        self.assertIsNotNone(t_keep_row["request_cipher"])
        self.assertRaises(relay_v2.ApiError, self.store.heartbeat, old_agent_token, {"deviceId": d1, "policySha256": self.pdigest})
        # Cross-route replaceDeviceId directly -> rejected.
        with self.assertRaises(relay_v2.ApiError) as cr:
            self.store.admin_approve(ADMIN_TOKEN, sub2["appId"], {
                "verificationCode": sub2["verificationCode"], "confirmedOnSite": True,
                "reissue": True, "replaceDeviceId": other_dev})
        self.assertEqual(cr.exception.code, "REPLACEMENT_ROUTE_MISMATCH")

    def _raw_http(self, method, path, token, body, ctype):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=15)
        conn.request(method, path, body=body, headers={"Authorization": "Bearer " + token, "Content-Type": ctype})
        resp = conn.getresponse()
        raw = resp.read()
        code = resp.status
        conn.close()
        return code, raw


class HashOnlyAndConcurrentApprovalTests(Relay21Base):
    def test_systemd_uses_2_0_unit_and_cli_only_add_admin(self):
        unit_text = (Path(__file__).resolve().parent / "si-exchange-v2.service").read_text(encoding="utf-8")
        self.assertNotIn("LoadCredential", unit_text)
        self.assertNotIn("admin-token", unit_text)
        self.assertNotIn("RELAY_V2_ADMIN_TOKEN", unit_text)
        import argparse as _ap
        names = next(a for a in admin_v2.build_parser()._actions if isinstance(a, _ap._SubParsersAction)).choices
        self.assertIn("add-admin", names)
        self.assertNotIn("bootstrap-admin", names)
        # Service startup must not read plaintext token env/files automatically.
        import inspect
        self.assertNotIn("_bootstrap_admin_from_env", inspect.getsource(relay_v2.main))

    def test_legacy_plaintext_temp_columns_scrubbed_on_init_and_wal(self):
        body, _, _ = self.app_payload(hospital="旧列擦除院")
        _, sub = self.store.submit_application(body)
        secret_plain = "LegacyPlainToken_ABCDEFGH_1234567890abcdefghijkl"
        conn = sqlite3.connect(self.store.db_path)
        cols = {r[1] for r in conn.execute("PRAGMA table_info(applications)").fetchall()}
        for col in ("pending_agent_token", "pending_requester_token"):
            if col not in cols:
                conn.execute(f"ALTER TABLE applications ADD COLUMN {col} TEXT")
        conn.execute("UPDATE applications SET pending_agent_token=?, pending_requester_token=? WHERE app_id=?",
                     (secret_plain, "LegacyPlainReqToken_9876543210_zyxwvutsrqponmlk", sub["appId"]))
        conn.commit()
        wal_before = Path(self.store.db_path + "-wal")
        self.assertTrue(wal_before.exists() and secret_plain.encode() in wal_before.read_bytes(), "test setup must place plaintext in WAL first")
        conn.close()
        # Re-init Store runs idempotent migration: scrubs legacy columns to NULL and truncates WAL.
        relay_v2.Store(self.store.db_path, poll_min_interval=0.0)
        c2 = sqlite3.connect(self.store.db_path)
        row = c2.execute("SELECT pending_agent_token, pending_requester_token FROM applications WHERE app_id=?", (sub["appId"],)).fetchone()
        c2.close()
        self.assertEqual(row, (None, None))
        for p in (Path(self.store.db_path), wal_before):
            if p.exists():
                self.assertNotIn(secret_plain.encode(), p.read_bytes())

    def test_concurrent_approvals_create_one_route_rotate_and_only_winner_delivers(self):
        from concurrent.futures import ThreadPoolExecutor
        body, secret, kp = self.app_payload(hospital="并发医院", env="生产")
        st, sub = api(self.base, "POST", "/applications", body=body)
        self.assertEqual(st, 201)
        app_id = sub["appId"]
        vcode = sub["verificationCode"]

        def worker(i):
            return api(self.base, "POST", f"/admin/applications/{app_id}/approve", token=ADMIN_TOKEN,
                       body={"verificationCode": vcode, "confirmedOnSite": True})

        with ThreadPoolExecutor(max_workers=6) as ex:
            results = list(ex.map(worker, range(6)))
        self.assertTrue(all(st == 200 for st, _ in results), results)
        aps = [d for _, d in results]
        self.assertEqual(len({a["routeId"] for a in aps}), 1, "concurrent approves must produce exactly one routeId")
        self.assertEqual(len({a["approvalId"] for a in aps}), 6, "each prepare must rotate approvalId")
        self.assertEqual(len({a["agentToken"] for a in aps}), 6)
        self.assertEqual(len({a["requesterToken"] for a in aps}), 6)

        route_id = aps[0]["routeId"]
        conn = self.store._connect()
        try:
            route_rows = conn.execute("SELECT COUNT(*) AS c FROM routes WHERE hospital='并发医院'").fetchone()["c"]
            active_devs = conn.execute("SELECT COUNT(*) AS c FROM devices WHERE route_id=?", (route_id,)).fetchone()["c"]
            active_rts = conn.execute("SELECT COUNT(*) AS c FROM route_tokens WHERE route_id=?", (route_id,)).fetchone()["c"]
            current_ap_id = conn.execute("SELECT approval_id FROM applications WHERE app_id=?", (app_id,)).fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(route_rows, 1)
        self.assertEqual(active_devs, 0)
        self.assertEqual(active_rts, 0, "no route_tokens rows active before deliver")

        # Neither DB nor WAL contains any of the 6 agentToken/requesterToken plaintexts.
        for p in (Path(self.store.db_path), Path(self.store.db_path + "-wal")):
            if p.exists():
                raw = p.read_bytes()
                for a in aps:
                    self.assertNotIn(a["agentToken"].encode(), raw)
                    self.assertNotIn(a["requesterToken"].encode(), raw)

        winners = [a for a in aps if a["approvalId"] == current_ap_id]
        self.assertEqual(len(winners), 1)
        win = winners[0]
        losers = [a for a in aps if a["approvalId"] != current_ap_id]
        loser = losers[0]

        # Loser deliver (old rotated approval) is rejected; winner deliver activates hashes from DB only.
        rk = secrets.token_bytes(32)
        loser_grant = seal_test_grant(app_id, loser["routeId"], loser["deviceId"], self.pdigest, loser["approvalId"],
                                      body["devicePk"], rk, loser["agentToken"], "并发医院", "本部", "生产", "HIS")
        st, d = api(self.base, "POST", f"/admin/applications/{app_id}/grant", token=ADMIN_TOKEN,
                    body={"approvalId": loser["approvalId"], "grant": loser_grant})
        self.assertEqual(st, 409)
        self.assertEqual(d["error"], "DELIVERY_STATE_CONFLICT")

        win_grant = seal_test_grant(app_id, win["routeId"], win["deviceId"], self.pdigest, win["approvalId"],
                                    body["devicePk"], rk, win["agentToken"], "并发医院", "本部", "生产", "HIS")
        st, d = api(self.base, "POST", f"/admin/applications/{app_id}/grant", token=ADMIN_TOKEN,
                    body={"approvalId": win["approvalId"], "grant": win_grant})
        self.assertEqual(st, 200, d)
        self.assertTrue(self.store.heartbeat(win["agentToken"], {"deviceId": win["deviceId"], "policySha256": self.pdigest})["ok"])
        with self.assertRaises(relay_v2.ApiError):
            self.store.heartbeat(loser["agentToken"], {"deviceId": win["deviceId"], "policySha256": self.pdigest})

    def test_deliver_admin_route_policy_expiry_tokenhash_checks_and_cancel_revoke_invalidation(self):
        body, secret, kp = self.app_payload(hospital="校验院", env="生产")
        _, sub = self.store.submit_application(body)
        app_id = sub["appId"]
        vcode = sub["verificationCode"]
        admin2_token = self.store.add_admin_identity("ops-second")

        ap = self.store.admin_approve(ADMIN_TOKEN, app_id, {"verificationCode": vcode, "confirmedOnSite": True})
        rk = secrets.token_bytes(32)

        def mk_grant(agent_tok, approval_id=None):
            return seal_test_grant(app_id, ap["routeId"], ap["deviceId"], self.pdigest, approval_id or ap["approvalId"],
                                   body["devicePk"], rk, agent_tok, "校验院", "本部", "生产", "HIS")

        # 1) Different admin cannot deliver another admin's prepared grant.
        st, d = api(self.base, "POST", f"/admin/applications/{app_id}/grant", token=admin2_token,
                    body={"approvalId": ap["approvalId"], "grant": mk_grant(ap["agentToken"])})
        self.assertEqual(st, 403)
        self.assertEqual(d["error"], "ADMIN_BINDING_MISMATCH")

        # 2) Policy mismatch on route after prepare -> 409 POLICY_MISMATCH.
        conn = sqlite3.connect(self.store.db_path)
        conn.execute("UPDATE routes SET policy_sha256=? WHERE route_id=?", ("f" * 64, ap["routeId"]))
        conn.commit()
        conn.close()
        st, d = api(self.base, "POST", f"/admin/applications/{app_id}/grant", token=ADMIN_TOKEN,
                    body={"approvalId": ap["approvalId"], "grant": mk_grant(ap["agentToken"])})
        self.assertEqual(st, 409)
        self.assertEqual(d["error"], "POLICY_MISMATCH")
        conn = sqlite3.connect(self.store.db_path)
        conn.execute("UPDATE routes SET policy_sha256=? WHERE route_id=?", (self.pdigest, ap["routeId"]))
        conn.commit()
        conn.close()

        # 3) Route disabled after prepare -> deliver 409 ROUTE_DISABLED.
        self.store.set_route_status(ap["routeId"], "disabled")
        st, d = api(self.base, "POST", f"/admin/applications/{app_id}/grant", token=ADMIN_TOKEN,
                    body={"approvalId": ap["approvalId"], "grant": mk_grant(ap["agentToken"])})
        self.assertEqual(st, 409)
        self.assertEqual(d["error"], "ROUTE_DISABLED")
        self.store.set_route_status(ap["routeId"], "active")

        # 4) Grant sealed for a different (old) agentToken -> agentTokenSha256 mismatch 409.
        st, d = api(self.base, "POST", f"/admin/applications/{app_id}/grant", token=ADMIN_TOKEN,
                    body={"approvalId": ap["approvalId"], "grant": mk_grant("X" * 43)})
        self.assertEqual(st, 409)
        self.assertEqual(d["error"], "GRANT_TOKEN_HASH_MISMATCH")

        # 5) Valid bound deliver works; then hospital cancel of uncompleted approved grant revokes device and kills old token.
        st, d = api(self.base, "POST", f"/admin/applications/{app_id}/grant", token=ADMIN_TOKEN,
                    body={"approvalId": ap["approvalId"], "grant": mk_grant(ap["agentToken"])})
        self.assertEqual(st, 200, d)
        self.assertTrue(self.store.heartbeat(ap["agentToken"], {"deviceId": ap["deviceId"], "policySha256": self.pdigest})["ok"])
        cres = self.store.cancel_application(app_id, secret)
        self.assertTrue(cres["revokedUndeliveredDevice"])
        poll_c = self.store.poll_application(app_id, secret)
        self.assertEqual(poll_c["status"], "cancelled")
        self.assertNotIn("grant", poll_c)
        with self.assertRaises(relay_v2.ApiError):
            self.store.heartbeat(ap["agentToken"], {"deviceId": ap["deviceId"], "policySha256": self.pdigest})

        # 6) Revoked device after approved-uncompleted deliver: reissue refused AND old grant wiped from poll.
        body2, secret2, _ = self.app_payload(hospital="撤销院", env="测试")
        _, sub2 = self.store.submit_application(body2)
        ap2, _, _ = provision_grant_for_app(self.store, ADMIN_TOKEN, sub2["appId"], sub2["verificationCode"])
        self.store.set_device_status(ap2["deviceId"], "revoke")
        self.assertIsNone(self.store.poll_application(sub2["appId"], secret2)["grant"])
        with self.assertRaises(relay_v2.ApiError) as cr:
            self.store.admin_approve(ADMIN_TOKEN, sub2["appId"], {
                "verificationCode": sub2["verificationCode"], "confirmedOnSite": True, "reissue": True})
        self.assertEqual(cr.exception.code, "DEVICE_REVOKED")

        # 7) Unexpired expiry check at deliver: expire row directly and deliver -> 410 APPLICATION_EXPIRED.
        body3, _, _ = self.app_payload(hospital="过期发放院", env="生产")
        _, sub3 = self.store.submit_application(body3)
        ap3 = self.store.admin_approve(ADMIN_TOKEN, sub3["appId"], {"verificationCode": sub3["verificationCode"], "confirmedOnSite": True})
        conn = sqlite3.connect(self.store.db_path)
        conn.execute("UPDATE applications SET expires_at=? WHERE app_id=?", (self.store.now() - 1, sub3["appId"]))
        conn.commit()
        conn.close()
        g3 = seal_test_grant(sub3["appId"], ap3["routeId"], ap3["deviceId"], self.pdigest, ap3["approvalId"],
                             body3["devicePk"], secrets.token_bytes(32), ap3["agentToken"], "过期发放院", "本部", "生产", "HIS")
        with self.assertRaises(relay_v2.ApiError) as ce:
            self.store.admin_deliver(ADMIN_TOKEN, sub3["appId"], {"approvalId": ap3["approvalId"], "grant": g3})
        self.assertEqual(ce.exception.code, "APPLICATION_EXPIRED")

    def test_activated_foreground_restart_resumes_agent_via_idempotent_starter(self):
        sd = Path(self.td.name) / "fg-resume-state"
        sub = enroll_v21.submit_enrollment(
            sd, self.base, ISSUER_PUB_B64,
            {"hospital": "前台恢复院", "campus": "本部", "environment": "生产"},
            {"url": self.atelier_url, "namespace": "HIS", "user": "demo"}, "local-only", POLICY)
        ap = self.store.admin_approve(ADMIN_TOKEN, sub["appId"], {
            "verificationCode": sub["verificationCode"], "confirmedOnSite": True})
        bundle = enroll_v21.load_pending_bundle(sd)
        rk = secrets.token_bytes(32)
        grant = seal_test_grant(sub["appId"], ap["routeId"], ap["deviceId"], ap["policySha256"], ap["approvalId"],
                                bundle["devicePk"], rk, ap["agentToken"], "前台恢复院", "本部", "生产", "HIS")
        self.store.admin_deliver(ADMIN_TOKEN, sub["appId"], {"approvalId": ap["approvalId"], "grant": grant})

        state = {"running": False, "starts": 0}

        def starter(env):
            if state["running"]:
                return {"mode": "foreground", "alreadyRunning": True}
            state["running"] = True
            state["starts"] += 1
            return {"mode": "foreground"}

        r1 = enroll_v21.poll_once(sd, foreground_starter=starter)
        self.assertTrue(r1["activated"])
        self.assertEqual(state["starts"], 1)
        # Window closed -> foreground agent stopped; hospital restarts GUI -> poll_once auto-resumes foreground agent.
        state["running"] = False
        r2 = enroll_v21.poll_once(sd, foreground_starter=starter)
        self.assertTrue(r2["activated"])
        self.assertEqual(state["starts"], 2)
        self.assertTrue(state["running"])
        # Further poll while running does not spawn duplicate agent.
        enroll_v21.poll_once(sd, foreground_starter=starter)
        self.assertEqual(state["starts"], 2)


class EndToEndEnrollmentTests(Relay21Base):
    def submit_via_gui_module(self, state_dir, auto_service=False, hospital="自主医院", env="生产", policy=None):
        pol = policy or POLICY
        return enroll_v21.submit_enrollment(
            state_dir, self.base, ISSUER_PUB_B64,
            {"hospital": hospital, "campus": "本部", "environment": env},
            {"url": self.atelier_url, "namespace": "HIS", "user": "demo"},
            "local-only", pol, auto_service=auto_service, device_name="GUI-终端")

    def test_full_pending_resume_approve_auto_activate_foreground_and_real_pull(self):
        state_dir = Path(self.td.name) / "hospital-state"
        sub = self.submit_via_gui_module(state_dir)
        self.assertEqual(sub["status"], "pending")
        self.assertTrue((state_dir / "user-credential.bin").exists() is False)
        # Password never stored plaintext anywhere on hospital disk (check raw files in state_dir).
        for f in state_dir.iterdir():
            self.assertNotIn(b"local-only", f.read_bytes(), f.name)
        # Also cloud DB has no Atelier password/url/file names.
        self.assertNotIn(b"local-only", Path(self.server.store.db_path).read_bytes())
        self.assertNotIn(self.atelier_url.encode(), Path(self.server.store.db_path).read_bytes())

        # Simulate hospital restart during pending: new call to poll_once reads DPAPI bundle from disk and continues.
        p_restart = enroll_v21.poll_once(state_dir)
        self.assertEqual(p_restart["status"], "pending")
        self.assertEqual(p_restart["verificationCode"], sub["verificationCode"])

        # Admin overview shows pending application with verification code; approve via admin HTTP using sub's appId.
        st, ov = api(self.base, "GET", "/admin/overview", token=ADMIN_TOKEN)
        self.assertEqual(ov["pendingCount"], 1)
        ap = self.store  # use HTTP server store so plugin/hospital hit the SAME DB over HTTP
        http_store = self.server.store
        admin_resp = None
        st, ap = api(self.base, "POST", f"/admin/applications/{sub['appId']}/approve", token=ADMIN_TOKEN, body={
            "verificationCode": sub["verificationCode"], "confirmedOnSite": True,
        })
        self.assertEqual(st, 200)
        aad = relay_v2.grant_aad(sub["appId"], ap["routeId"], ap["deviceId"], ap["policySha256"], ap["approvalId"])
        rk = secrets.token_bytes(32)
        grant = crypto_v2.seal_grant_for_device(
            [a for a in ov["applications"] if a["appId"] == sub["appId"]][0]["devicePk"], ISSUER_PRIV_B64, aad, {
                "version": 1, "kind": "si-v21-grant", "appId": sub["appId"], "routeId": ap["routeId"],
                "deviceId": ap["deviceId"], "approvalId": ap["approvalId"],
                "routeKey": crypto_v2.b64(rk), "agentToken": ap["agentToken"], "policySha256": ap["policySha256"],
                "hospital": "自主医院", "campus": "本部", "environment": "生产", "namespace": "HIS",
                "standardName": "标准自主医院", "identityLabel": ap["identityLabel"],
            })
        st, deliv = api(self.base, "POST", f"/admin/applications/{sub['appId']}/grant", token=ADMIN_TOKEN,
                        body={"approvalId": ap["approvalId"], "grant": grant, "agentVersion": "2.1.0"})
        self.assertEqual(st, 200, deliv)

        # Foreground auto-start via real HospitalAgent loop thread; poll_once persists & starts without second click.
        stop_ev = threading.Event()
        agents = []

        def fg_start(envelope):
            ag = agent_v2.HospitalAgent(envelope, state_dir, heartbeat_interval=0.3, claim_interval=0.1)
            th = threading.Thread(target=ag.run_forever, args=(stop_ev,), daemon=True)
            th.start()
            agents.append((ag, th))
            return {"mode": "foreground"}

        active = enroll_v21.poll_once(state_dir, foreground_starter=fg_start)
        self.assertEqual(active["status"], "approved")
        self.assertTrue(active["activated"])
        self.assertEqual(active["standardName"], "标准自主医院")
        try:
            saved = vault_v2.load_user_credentials(state_dir)
            self.assertEqual(saved["routeId"], ap["routeId"])
            self.assertEqual(crypto_v2.decode_key32(saved["routeKey"]), rk)
            # Local pending bundle secrets wiped after completion; cloud grant wiped too.
            local_bundle = enroll_v21.load_pending_bundle(state_dir)
            self.assertNotIn("xPriv", local_bundle)
            self.assertNotIn("appSecret", local_bundle)
            st, _ = api(self.base, "GET", f"/applications/{sub['appId']}", token="")
            self.assertEqual(st, 403)
            conn = http_store._connect()
            self.assertIsNone(conn.execute("SELECT grant_envelope FROM applications WHERE app_id=?", (sub["appId"],)).fetchone()[0])
            conn.close()

            # Requester submits task using routeKey and pulls encrypted result from real HospitalAgent reading MockAtelier.
            req_key = crypto_v2.derive_key(rk, "req")
            res_key = crypto_v2.derive_key(rk, "res")
            task_id = secrets.token_hex(16)
            exp = int(time.time()) + 120
            plain = {"version": 2, "kind": "request", "routeId": ap["routeId"], "deviceId": ap["deviceId"],
                     "taskId": task_id, "namespace": "HIS", "patterns": ["Exact.One.cls"], "expiresAt": exp}
            ct = crypto_v2.seal(req_key, crypto_v2.aad_request(ap["routeId"], ap["deviceId"], task_id),
                                json.dumps(plain).encode("utf-8"))
            import http.client as hc
            line = json.dumps({"deviceId": ap["deviceId"], "expiresAt": exp, "requestSha256": hashlib.sha256(ct).hexdigest()}).encode() + b"\n" + ct
            # requesterToken: use admin overview? Requester token was returned only at approve -> use ap's requesterToken from HTTP response above.
            rtok = ap["requesterToken"]
            self.assertTrue(rtok)
            c1 = hc.HTTPConnection("127.0.0.1", self.server.server_port, timeout=10)
            c1.request("PUT", f"/source-exchange/v2/tasks/{task_id}", body=line, headers={
                "Authorization": "Bearer " + rtok, "Content-Type": "application/octet-stream"})
            r1 = c1.getresponse()
            self.assertEqual(r1.status, 201, r1.read())
            r1.read()
            c1.close()

            deadline = time.time() + 10
            result_plain = None
            while time.time() < deadline:
                st, info = api(self.base, "GET", f"/tasks/{task_id}", token=rtok)
                if st == 200 and info.get("status") == "succeeded":
                    c2 = hc.HTTPConnection("127.0.0.1", self.server.server_port, timeout=10)
                    c2.request("GET", f"/source-exchange/v2/tasks/{task_id}/result", headers={"Authorization": "Bearer " + rtok})
                    rr = c2.getresponse()
                    rcipher = rr.read()
                    c2.close()
                    result_plain = json.loads(crypto_v2.open_sealed(
                        res_key, crypto_v2.aad_result(ap["routeId"], ap["deviceId"], task_id), rcipher).decode("utf-8"))
                    break
                time.sleep(0.2)
            self.assertIsNotNone(result_plain, "hospital agent should auto-fetch after approval")
            self.assertTrue(result_plain["ok"])
            self.assertIn("HOSP_MARKER_21", base64_decode_to_str(result_plain["files"][0]["data"]))
            # Cloud DB contains no plaintext source marker or file name (only inside ciphertext + local hospital audit).
            db_bytes = Path(http_store.db_path).read_bytes()
            self.assertNotIn(b"HOSP_MARKER_21", db_bytes)
            self.assertNotIn(b"Exact.One.cls", db_bytes)
        finally:
            stop_ev.set()
            for _, th in agents:
                th.join(timeout=5)

    def test_rejection_never_stores_hospital_credentials_and_auto_service_activation_path(self):
        # Rejection path.
        sd_rej = Path(self.td.name) / "rej-state"
        sub = self.submit_via_gui_module(sd_rej)
        st, _ = api(self.base, "POST", f"/admin/applications/{sub['appId']}/reject", token=ADMIN_TOKEN, body={"reason": "命名空间归属需核实"})
        self.assertEqual(st, 200)
        stp = enroll_v21.poll_once(sd_rej)
        self.assertEqual(stp["status"], "rejected")
        self.assertEqual(stp["reason"], "命名空间归属需核实")
        self.assertFalse((sd_rej / "user-credential.bin").exists())
        # Reject does not let admin approve later.
        with self.assertRaises(relay_v2.ApiError):
            self.server.store.admin_approve(ADMIN_TOKEN, sub["appId"], {"verificationCode": sub["verificationCode"], "confirmedOnSite": True})

        # Auto-service path (injected service_activator receives validated envelope, no plaintext password on cloud).
        sd_svc = Path(self.td.name) / "svc-state"
        sub2 = self.submit_via_gui_module(sd_svc, auto_service=True, hospital="服务自启医院", env="测试")
        st, ap = api(self.base, "POST", f"/admin/applications/{sub2['appId']}/approve", token=ADMIN_TOKEN, body={
            "verificationCode": sub2["verificationCode"], "confirmedOnSite": True, "standardName": "标准服务医院"})
        self.assertEqual(st, 200)
        # While preparing, poll_once must NOT activate.
        early = enroll_v21.poll_once(sd_svc)
        self.assertEqual(early["status"], "pending")
        self.assertFalse((sd_svc / "user-credential.bin").exists())

        ov_st, ov = api(self.base, "GET", "/admin/overview", token=ADMIN_TOKEN)
        app_item = [a for a in ov["applications"] if a["appId"] == sub2["appId"]][0]
        rk = secrets.token_bytes(32)
        aad = relay_v2.grant_aad(sub2["appId"], ap["routeId"], ap["deviceId"], ap["policySha256"], ap["approvalId"])
        grant = crypto_v2.seal_grant_for_device(app_item["devicePk"], ISSUER_PRIV_B64, aad, {
            "version": 1, "kind": "si-v21-grant", "appId": sub2["appId"], "routeId": ap["routeId"],
            "deviceId": ap["deviceId"], "approvalId": ap["approvalId"],
            "routeKey": crypto_v2.b64(rk), "agentToken": ap["agentToken"], "policySha256": ap["policySha256"],
            "hospital": "服务自启医院", "campus": "本部", "environment": "测试", "namespace": "HIS",
            "standardName": "标准服务医院", "identityLabel": ap["identityLabel"],
        })
        st, _ = api(self.base, "POST", f"/admin/applications/{sub2['appId']}/grant", token=ADMIN_TOKEN,
                    body={"approvalId": ap["approvalId"], "grant": grant})
        self.assertEqual(st, 200)

        calls = []

        def svc_activate(service_dir, envelope, bundle):
            calls.append((str(service_dir), envelope["routeId"]))
            return {"mode": "service", "service": {"state": "running", "autoStart": True}}

        res = enroll_v21.poll_once(sd_svc, service_dir=Path(self.td.name) / "svc-dir", service_activator=svc_activate)
        self.assertTrue(res["activated"])
        self.assertEqual(res["activation"]["mode"], "service")
        self.assertEqual(len(calls), 1)
        # Simulate crash/restart after activation: next poll_once is idempotent and does not re-run service installer.
        res2 = enroll_v21.poll_once(sd_svc, service_dir=Path(self.td.name) / "svc-dir", service_activator=svc_activate)
        self.assertTrue(res2["activated"])
        self.assertEqual(len(calls), 1)
        _ = (ov_st, service_v2, vault_v2, admin_v2, net_v2, agent_v2)


def base64_decode_to_str(b64s):
    import base64
    return base64.b64decode(b64s).decode("utf-8")


class HospitalGui21Tests(Relay21Base):
    def test_gui_admin_elevation_precondition_submit_and_auto_activation_plus_restart_resume(self):
        import tkinter as tk
        import hospital_v2

        # 1) Non-elevated auto-service request is blocked BEFORE submitting anything to cloud.
        root1 = tk.Tk()
        root1.withdraw()
        sd1 = Path(self.td.name) / "gui1"
        app1 = hospital_v2.App(root1, smoke=True, state_dir=sd1, service_dir=Path(self.td.name) / "svc1",
                               is_admin_fn=lambda: False, enroll_poll_interval=0.1, auto_resume=False)
        app1.fields["project"].set("GUI医院")
        app1.fields["campus"].set("本部")
        app1.fields["environment"].set("生产")
        app1.fields["url"].set(self.atelier_url)
        app1.fields["namespace"].set("HIS")
        app1.fields["user"].set("demo")
        app1.fields["password"].set("local-only")
        app1.policy = scope_v2.validate_policy(POLICY)
        app1.issuer_pk_var.set(ISSUER_PUB_B64)
        app1.relay_base_var.set(self.base)
        app1.consent.set(True)
        app1.scope_ok.set(True)
        app1.auto_service_var.set(True)
        try:
            app1.submit_enrollment()
            self.assertIn("管理员", app1.message.get())
            self.assertEqual(self.store.admin_overview(ADMIN_TOKEN)["pendingCount"], 0)
        finally:
            app1.close()

        # 2) Elevated + injected service_activator: submit -> restart App during pending (auto_resume) -> approve -> auto activate without second click.
        sd2 = Path(self.td.name) / "gui2"
        root2 = tk.Tk()
        root2.withdraw()
        app2 = hospital_v2.App(root2, smoke=True, state_dir=sd2, service_dir=Path(self.td.name) / "svc2",
                               is_admin_fn=lambda: True, enroll_poll_interval=0.1, auto_resume=False)
        app2.fields["project"].set("GUI恢复医院")
        app2.fields["campus"].set("总院")
        app2.fields["environment"].set("生产")
        app2.fields["url"].set(self.atelier_url)
        app2.fields["namespace"].set("HIS")
        app2.fields["user"].set("demo")
        app2.fields["password"].set("local-only")
        app2.policy = scope_v2.validate_policy(POLICY)
        app2.issuer_pk_var.set(ISSUER_PUB_B64)
        app2.relay_base_var.set(self.base)
        app2.consent.set(True)
        app2.scope_ok.set(True)
        app2.auto_service_var.set(True)
        try:
            app2.submit_enrollment()
            deadline = time.time() + 5
            while time.time() < deadline and app2.busy:
                root2.update()
                time.sleep(0.02)
            self.assertFalse(app2.busy, app2.message.get())
            self.assertNotIn("失败", app2.message.get(), app2.message.get())
            code1 = app2.enroll_code_var.get()
            self.assertIn("-", code1)
            app2.enroll_stop.set()
            if app2.enroll_thread:
                app2.enroll_thread.join(timeout=2)
            app2.close()
        except Exception:
            app2.close()
            raise

        # Close root2 and reopen a brand-new App on same state_dir (simulates GUI/process restart during pending).
        root3 = tk.Tk()
        root3.withdraw()
        activated_calls = []

        def fake_svc_activate(service_dir, envelope, bundle):
            activated_calls.append(envelope["routeId"])
            return {"mode": "service", "service": {"state": "running", "autoStart": True}}

        app3 = hospital_v2.App(root3, smoke=True, state_dir=sd2, service_dir=Path(self.td.name) / "svc2",
                               is_admin_fn=lambda: True, service_activator=fake_svc_activate,
                               enroll_poll_interval=0.1, auto_resume=True)
        try:
            self.assertTrue(app3.enroll_thread and app3.enroll_thread.is_alive(), "restart must auto-resume polling")
            pending_apps = self.store.admin_overview(ADMIN_TOKEN)["applications"]
            mine = [a for a in pending_apps if a["hospital"] == "GUI恢复医院" and a["status"] == "pending"][0]
            # Admin approves and delivers sealed grant via HTTP.
            st, ap = api(self.base, "POST", f"/admin/applications/{mine['appId']}/approve", token=ADMIN_TOKEN, body={
                "verificationCode": mine["verificationCode"], "confirmedOnSite": True, "standardName": "标准GUI医院"})
            self.assertEqual(st, 200)
            aad = relay_v2.grant_aad(mine["appId"], ap["routeId"], ap["deviceId"], ap["policySha256"], ap["approvalId"])
            rk = secrets.token_bytes(32)
            grant = crypto_v2.seal_grant_for_device(mine["devicePk"], ISSUER_PRIV_B64, aad, {
                "version": 1, "kind": "si-v21-grant", "appId": mine["appId"], "routeId": ap["routeId"],
                "deviceId": ap["deviceId"], "approvalId": ap["approvalId"],
                "routeKey": crypto_v2.b64(rk), "agentToken": ap["agentToken"], "policySha256": ap["policySha256"],
                "hospital": "GUI恢复医院", "campus": "总院", "environment": "生产", "namespace": "HIS",
                "standardName": "标准GUI医院", "identityLabel": ap["identityLabel"],
            })
            st, _ = api(self.base, "POST", f"/admin/applications/{mine['appId']}/grant", token=ADMIN_TOKEN,
                        body={"approvalId": ap["approvalId"], "grant": grant})
            self.assertEqual(st, 200)

            deadline = time.time() + 10
            while time.time() < deadline and not activated_calls:
                root3.update()
                time.sleep(0.05)
            self.assertEqual(len(activated_calls), 1)
            # Let main-thread tick (1s timer) render final status.
            deadline_ui = time.time() + 4
            while time.time() < deadline_ui and "自动配对" not in (app3.message.get() + app3.enroll_state_var.get()):
                root3.update()
                time.sleep(0.05)
            self.assertIn("自动配对", app3.message.get() + app3.enroll_state_var.get())
            self.assertTrue((sd2 / "user-credential.bin").is_file())
            self.assertTrue((sd2 / "policy.json").is_file())
        finally:
            app3.close()


class RecoveryOfflineTests(Relay21Base):
    """Targeted recovery tests only (simulated network loss/HTTP failure, crash/restart, preset key pinning)."""

    def _submit_and_deliver(self, sd, auto_service=False, hospital="断线恢复院"):
        sub = enroll_v21.submit_enrollment(
            sd, self.base, ISSUER_PUB_B64,
            {"hospital": hospital, "campus": "本部", "environment": "生产"},
            {"url": self.atelier_url, "namespace": "HIS", "user": "demo"}, "local-only", POLICY,
            auto_service=auto_service)
        self.assertEqual(sub["status"], "pending")
        ap = self.store.admin_approve(ADMIN_TOKEN, sub["appId"], {
            "verificationCode": sub["verificationCode"], "confirmedOnSite": True})
        bundle = enroll_v21.load_pending_bundle(sd)
        rk = secrets.token_bytes(32)
        grant = seal_test_grant(sub["appId"], ap["routeId"], ap["deviceId"], ap["policySha256"], ap["approvalId"],
                                bundle["devicePk"], rk, ap["agentToken"], hospital, "本部", "生产", "HIS")
        self.store.admin_deliver(ADMIN_TOKEN, sub["appId"], {"approvalId": ap["approvalId"], "grant": grant})
        return sub, ap, bundle

    def test_complete_neterror_and_http503_keep_proof_until_confirmed_then_pop_completely(self):
        sd = Path(self.td.name) / "offline-complete"
        sub, ap, bundle0 = self._submit_and_deliver(sd)
        orig_secret = bundle0["appSecret"]
        self.assertTrue(orig_secret)

        orig_http = enroll_v21._http
        mode = {"fail": "net", "complete_calls": 0}

        def fake_http(base_url, method, suffix, *args, **kwargs):
            if suffix.endswith("/complete"):
                mode["complete_calls"] += 1
                if mode["fail"] == "net":
                    raise net_v2.NetError("模拟断网导致 /complete 超时", "TIMEOUT")
                if mode["fail"] == "503":
                    return 503, {"message": "模拟网关 503"}
            return orig_http(base_url, method, suffix, *args, **kwargs)

        fg = {"running": False, "starts": 0}

        def fg_starter(env):
            if fg["running"]:
                return {"mode": "foreground", "alreadyRunning": True}
            fg["running"] = True
            fg["starts"] += 1
            return {"mode": "foreground"}

        enroll_v21._http = fake_http
        try:
            # 1) First activation offline at /complete: must persist creds, start agent once, KEEP appSecret, drop keys/password.
            r1 = enroll_v21.poll_once(sd, foreground_starter=fg_starter)
            self.assertTrue(r1["activated"])
            self.assertTrue(r1["completePending"])
            self.assertEqual(fg["starts"], 1)
            b1 = enroll_v21.load_pending_bundle(sd)
            self.assertEqual(b1.get("appSecret"), orig_secret, "appSecret must be kept in DPAPI while completePending")
            self.assertNotIn("xPriv", b1)
            self.assertNotIn("signPriv", b1)
            self.assertNotIn("password", b1.get("atelier", {}), "DB password stripped from pending bundle once creds saved")
            raw_bin = (sd / "pending-enrollment.bin").read_bytes()
            self.assertNotIn(orig_secret.encode(), raw_bin, "appSecret stays DPAPI-encrypted at rest")
            # Cloud grant still retained because /complete never reached server.
            conn = self.store._connect()
            try:
                self.assertIsNotNone(conn.execute("SELECT grant_envelope FROM applications WHERE app_id=?", (sub["appId"],)).fetchone()[0])
                self.assertIsNone(conn.execute("SELECT completed_at FROM applications WHERE app_id=?", (sub["appId"],)).fetchone()[0])
            finally:
                conn.close()

            # 2) Simulate process/GUI restart while network still down: appSecret kept, idempotent fg starter not duplicated.
            fg["running"] = False  # window closed stopped previous foreground thread
            r2 = enroll_v21.poll_once(sd, foreground_starter=fg_starter)
            self.assertTrue(r2["activated"] and r2["completePending"])
            self.assertEqual(fg["starts"], 2, "restart resumed ONE new foreground agent after prior stopped")
            self.assertEqual(enroll_v21.load_pending_bundle(sd).get("appSecret"), orig_secret)

            # 3) Network reachable but gateway returns HTTP 503: still keep appSecret for retry.
            mode["fail"] = "503"
            r3 = enroll_v21.poll_once(sd, foreground_starter=fg_starter)
            self.assertTrue(r3["completePending"])
            self.assertEqual(enroll_v21.load_pending_bundle(sd).get("appSecret"), orig_secret)

            # 4) Recovery: server confirms completed -> proof completely removed from DPAPI bundle.
            mode["fail"] = None
            r4 = enroll_v21.poll_once(sd, foreground_starter=fg_starter)
            self.assertTrue(r4["activated"])
            self.assertFalse(r4["completePending"])
            b4 = enroll_v21.load_pending_bundle(sd)
            self.assertNotIn("appSecret", b4, "appSecret key must be completely removed after confirmed complete")
            self.assertNotIn("xPriv", b4)
            self.assertNotIn("signPriv", b4)
            self.assertNotIn("password", b4.get("atelier", {}))
            self.assertIn("已自动配对并上线运行", b4["message"])

            # 5) Further polls never call /complete again and never re-activate unnecessarily.
            calls_after = mode["complete_calls"]
            fg["running"] = False
            r5 = enroll_v21.poll_once(sd, foreground_starter=fg_starter)
            self.assertTrue(r5["activated"])
            self.assertEqual(mode["complete_calls"], calls_after, "no further /complete once already confirmed")
            self.assertEqual(fg["starts"], 3, "reopening GUI after close resumes foreground agent once")
        finally:
            enroll_v21._http = orig_http

    def test_approved_credentials_saved_unactivated_crash_gui_restart_auto_resumes_without_reinstall(self):
        import tkinter as tk
        import hospital_v2
        sd = Path(self.td.name) / "crash-mid-activate"
        sub, ap, _ = self._submit_and_deliver(sd, auto_service=True, hospital="中断恢复医院")

        # First activation attempt fails after credentials are persisted (simulating crash/exception before activated flag).
        def failing_act(service_dir, envelope, bundle):
            raise RuntimeError("模拟持久化凭据后、服务启动阶段异常中断")

        r_fail = enroll_v21.poll_once(sd, service_activator=failing_act)
        self.assertEqual(r_fail["status"], "approved")
        self.assertFalse(r_fail["activated"])
        self.assertTrue(r_fail["credentialsSaved"])
        b_fail = enroll_v21.load_pending_bundle(sd)
        self.assertEqual(b_fail["status"], "approved")
        self.assertTrue(b_fail["credentialsSaved"])
        self.assertFalse(b_fail["activated"])
        self.assertTrue((sd / "user-credential.bin").is_file())

        # Label mapping before activation must NEVER claim online.
        root0 = tk.Tk()
        root0.withdraw()
        app0 = hospital_v2.App(root0, smoke=True, state_dir=Path(self.td.name) / "ui-label-only",
                               service_dir=Path(self.td.name) / "ui-svc0", auto_resume=False)
        try:
            app0._apply_enroll_progress({"status": "approved", "activated": False, "credentialsSaved": True})
            t0 = app0.enroll_state_var.get()
            self.assertNotIn("已自动启动上线", t0)
            self.assertIn("未上线", t0)
        finally:
            app0.close()

        # Reopen real App with auto_resume=True on same state_dir: must auto-resume activation without any click.
        act_calls = []

        def good_act(service_dir, envelope, bundle):
            act_calls.append((str(service_dir), envelope["routeId"]))
            time.sleep(0.2)
            return {"mode": "service", "service": {"state": "running", "autoStart": True}}

        root = tk.Tk()
        root.withdraw()
        app = hospital_v2.App(root, smoke=True, state_dir=sd, service_dir=Path(self.td.name) / "svc-crash",
                              is_admin_fn=lambda: True, service_activator=good_act,
                              enroll_poll_interval=0.1, auto_resume=True)
        try:
            self.assertTrue(app.enroll_thread and app.enroll_thread.is_alive(), "auto_resume must start poller for approved+credentialsSaved bundle")
            deadline = time.time() + 10
            while time.time() < deadline and not enroll_v21.load_pending_bundle(sd).get("activated"):
                root.update()
                time.sleep(0.05)
            self.assertTrue(enroll_v21.load_pending_bundle(sd).get("activated"))
            # Drain UI events.
            deadline_ui = time.time() + 3
            while time.time() < deadline_ui and "已自动启动上线" not in app.enroll_state_var.get():
                root.update()
                time.sleep(0.05)
            self.assertIn("已自动启动上线", app.enroll_state_var.get())
            self.assertEqual(len(act_calls), 1, "resume must not double-install / call service activator again")
            self.assertEqual(act_calls[0][1], ap["routeId"])

            # Explicit repeated poll_once after activation never re-invokes service activator (no二次安装).
            r_more = enroll_v21.poll_once(sd, service_activator=good_act)
            self.assertTrue(r_more["activated"])
            self.assertEqual(len(act_calls), 1)
        finally:
            app.close()
            if app.enroll_thread:
                app.enroll_thread.join(timeout=3)

        # Also verify bundle resume predicate covers credentialsSaved explicitly and excludes pure terminal states.
        self.assertTrue(hospital_v2.App._bundle_needs_resume({"status": "approved", "credentialsSaved": True, "activated": False}))
        self.assertFalse(hospital_v2.App._bundle_needs_resume({"status": "rejected", "credentialsSaved": True}))

    def test_credentials_saved_resume_does_not_activate_when_server_cancelled_or_device_disabled(self):
        # Cancelled on cloud before hospital resumed: no local start, proof & private keys wiped.
        sd1 = Path(self.td.name) / "resume-cancelled"
        sub1, ap1, b1 = self._submit_and_deliver(sd1, auto_service=True, hospital="云端已取消院")
        enroll_v21.poll_once(sd1, service_activator=lambda *a: (_ for _ in ()).throw(RuntimeError("模拟中断")))
        self.assertTrue(enroll_v21.load_pending_bundle(sd1)["credentialsSaved"])
        self.store.cancel_application(sub1["appId"], b1["appSecret"])

        calls = []
        r1 = enroll_v21.poll_once(sd1, service_activator=lambda *a: calls.append(1))
        self.assertEqual(r1["status"], "cancelled")
        self.assertFalse(r1["activated"])
        self.assertEqual(calls, [], "must NOT start service/agent for cancelled cloud application")
        bc = enroll_v21.load_pending_bundle(sd1)
        self.assertNotIn("appSecret", bc)
        self.assertNotIn("xPriv", bc)

        # Disabled device on cloud before hospital resumed: paused, not activated, service activator NOT called.
        sd2 = Path(self.td.name) / "resume-paused"
        sub2, ap2, _ = self._submit_and_deliver(sd2, auto_service=True, hospital="云端停用院")
        enroll_v21.poll_once(sd2, service_activator=lambda *a: (_ for _ in ()).throw(RuntimeError("模拟中断")))
        self.assertTrue(enroll_v21.load_pending_bundle(sd2)["credentialsSaved"])
        self.store.set_device_status(ap2["deviceId"], "disable")
        calls2 = []
        r2 = enroll_v21.poll_once(sd2, service_activator=lambda *a: calls2.append(1))
        self.assertEqual(r2["state"], "paused")
        self.assertFalse(r2["activated"])
        self.assertEqual(calls2, [], "disabled/revoked device must not auto-start online")

    def test_default_service_activate_running_skips_reinstall_and_bounce(self):
        from unittest import mock
        env = vault_v2.validate_envelope  # use plain dummy dict; save_service_credentials is patched below
        dummy_env = dict(routeId="r", deviceId="d", baseUrl="url", agentToken="token",
                         routeKey="key", policySha256="digest", namespace="QA", atelier={"user": "demo"})

        class FakeMgr:
            def __init__(self, st):
                self._st = st
                self.install = mock.MagicMock()
                self.stop = mock.MagicMock()
                self.start = mock.MagicMock()
                self.enable = mock.MagicMock()

            def status(self):
                return dict(self._st)

        # Already running + autoStart -> no save, no install, no stop/start/enable.
        m1 = FakeMgr({"installed": True, "state": "running", "autoStart": True, "account": r"NT AUTHORITY\LocalService"})
        with mock.patch.object(enroll_v21.service_v2, "ServiceManager", return_value=m1), \
             mock.patch.object(enroll_v21.vault_v2, "save_service_credentials", return_value=None) as save_m:
            activate = lambda: enroll_v21._default_service_activate(
                Path(self.td.name) / "svcA", None, dummy_env, is_admin_fn=lambda: True)
            with mock.patch.object(vault_v2, "load_service_credentials", return_value=dummy_env):
                out1 = activate()
            for key in dummy_env:
                other = dict(dummy_env, **{key: "different"})
                with mock.patch.object(vault_v2, "load_service_credentials", return_value=other):
                    with self.assertRaisesRegex(ValueError, "当前申请尚未上线"):
                        activate()
            self.assertTrue(out1.get("alreadyRunning"))
            m1.install.assert_not_called()
            m1.stop.assert_not_called()
            m1.start.assert_not_called()
            save_m.assert_not_called()

        # Installed but stopped -> no install re-stage, only enable + start (and credential refresh before start).
        m2 = FakeMgr({"installed": True, "state": "stopped", "autoStart": False, "account": r"NT AUTHORITY\LocalService"})
        m2.status = lambda: {"installed": True, "state": "stopped", "autoStart": m2.enable.call_count >= 1}
        with mock.patch.object(enroll_v21.service_v2, "ServiceManager", return_value=m2), \
             mock.patch.object(enroll_v21.vault_v2, "save_service_credentials", return_value=None) as save_m2:
            enroll_v21._default_service_activate(Path(self.td.name) / "svcB", None, dummy_env, is_admin_fn=lambda: True)
            m2.install.assert_not_called()
            self.assertEqual(m2.enable.call_count, 1)
            self.assertEqual(m2.start.call_count, 1)
            self.assertEqual(m2.stop.call_count, 0, "stopped service should not be stopped again before start")
            save_m2.assert_called_once()
        _ = env

    def test_original_preset_issuer_key_not_replaced_by_external_config_on_recovery(self):
        other_issuer = crypto_v2.gen_device_keypair()
        other_pub = crypto_v2.b64(other_issuer["signPub"])

        # A) Explicit conflicting expected_issuer_pk must raise before writing credentials and never overwrite bundle issuerPk.
        sd1 = Path(self.td.name) / "issuer-conflict"
        sub1, ap1, _ = self._submit_and_deliver(sd1, hospital="公钥钉住院")
        with self.assertRaises(ValueError) as cv:
            enroll_v21.poll_once(sd1, expected_issuer_pk=other_pub)
        self.assertIn("签发公钥", str(cv.exception))
        self.assertFalse((sd1 / "user-credential.bin").exists(), "mismatched issuer key must never lead to credential save")
        self.assertEqual(enroll_v21.load_pending_bundle(sd1)["issuerPk"], ISSUER_PUB_B64)

        # B) GUI resume ignores edited issuer_pk_var / form.json and uses DPAPI bundle's pinned issuerPk.
        import tkinter as tk
        import hospital_v2
        sd2 = Path(self.td.name) / "issuer-gui-pinned"
        sub2, ap2, _ = self._submit_and_deliver(sd2, hospital="公钥钉住界面院")
        (sd2 / "form.json").write_text(json.dumps({"issuer_pk": other_pub, "relay_base": self.base}), encoding="utf-8")
        root = tk.Tk()
        root.withdraw()
        app = hospital_v2.App(root, smoke=True, state_dir=sd2, service_dir=Path(self.td.name) / "svc-issuer",
                              enroll_poll_interval=0.1, auto_resume=False)
        try:
            # Simulate user/legacy config having a different issuer key in GUI field when poller starts.
            app.issuer_pk_var.set(other_pub)
            app._start_enroll_poller()
            deadline = time.time() + 10
            while time.time() < deadline and not (sd2 / "user-credential.bin").exists():
                root.update()
                time.sleep(0.05)
            self.assertTrue((sd2 / "user-credential.bin").is_file(), "poller must use original pinned issuer key and succeed")
            saved_env = vault_v2.load_user_credentials(sd2)
            self.assertEqual(saved_env["routeId"], ap2["routeId"])
            self.assertEqual(enroll_v21.load_pending_bundle(sd2)["issuerPk"], ISSUER_PUB_B64)
        finally:
            app.close()
            if app.agent_thread:
                app.agent_thread.join(timeout=5)


if __name__ == "__main__":
    unittest.main()
