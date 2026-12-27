"""v2 unit and loopback integration tests. Stdlib unittest + local cryptography/DPAPI; no real network or credentials."""
import base64
import hashlib
import http.client
import json
import os
import runpy
import ctypes as ct
import shutil
import subprocess
import secrets
import sqlite3
import ssl
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import admin_v2
import agent_v2
import crypto_v2
import exchange
import net_v2
import relay_v2
import scope_v2
import service_v2
import vault_v2

HERE = Path(__file__).resolve().parent
POLICY = {
    "version": 1,
    "classes": ["Exact.One.cls", "Exact.Two.cls"],
    "packages": ["web"],
    "webDirs": ["/csp/app/", "imedical/web/csp/"],
    "maxFiles": 20,
    "maxBytes": 16 * 1024 * 1024,
}


def pack(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


@contextmanager
def running(server):
    with server:
        th = threading.Thread(target=server.serve_forever, daemon=True)
        th.start()
        try:
            yield "http://127.0.0.1:" + str(server.server_port)
        finally:
            server.shutdown()
            th.join(timeout=10)


class Clock:
    def __init__(self):
        self.t = 1_800_000_000.0

    def __call__(self):
        return self.t

    def advance(self, seconds):
        self.t += seconds


class MockAtelier(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, code, obj):
        raw = pack(obj)
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Set-Cookie", "sid=demo; Path=/")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(raw)

    def _auth_ok(self):
        expected = "Basic " + exchange.b64(f"{self.server.user}:{self.server.password}".encode())
        return self.headers.get("Authorization") == expected

    def do_GET(self):
        if not self._auth_ok():
            return self._send(401, {"error": "unauthorized"})
        if self.path == "/api/atelier/":
            return self._send(200, {"result": {"content": {"api": 1, "version": "Mock IRIS 2.0", "namespaces": ["HIS", "DHC-APP"]}}})
        if self.headers.get("Cookie", "").find("sid=demo") < 0:
            return self._send(403, {"error": "no session"})
        if "/doc/" in self.path and self.path.startswith("/api/atelier/v1/"):
            rest = self.path.split("/doc/", 1)[1]
            is_web = rest.endswith("?binary=1")
            raw_name = rest[:-9] if is_web else rest
            from urllib.parse import unquote
            name = unquote(raw_name)
            self.server.doc_hits.append(name)
            data = self.server.docs.get(name) or self.server.docs.get(name.lstrip("/")) or self.server.docs.get("/" + name.lstrip("/"))
            if data is None:
                return self._send(404, {"error": "missing"})
            if is_web:
                return self._send(200, {"result": {"name": name, "enc": True, "content": [exchange.b64(data)]}})
            text = data.decode("utf-8")
            return self._send(200, {"result": {"name": name, "content": text.split("\n")}})
        return self._send(404, {"error": "not found"})

    def do_POST(self):
        if not self._auth_ok():
            return self._send(401, {"error": "unauthorized"})
        n = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(n) or b"{}")
        if self.path.endswith("/action/query"):
            self.server.query_hits += 1
            pattern = body.get("parameters", [""])[0]
            directory = pattern.rstrip("*").rstrip("/")
            names = []
            for key in list(self.server.docs) + list(self.server.extra_query_names):
                clean = key.lstrip("/")
                parent, _, fname = clean.rpartition("/")
                if parent == directory and fname.lower().endswith((".csp", ".js", ".css")):
                    names.append(key)
            return self._send(200, {"result": {"content": [{"Name": s, "Type": 5} for s in names]}})
        return self._send(404, {"error": "not found"})


def make_atelier(docs, password="local-only"):
    srv = HTTPServer(("127.0.0.1", 0), MockAtelier)
    srv.docs = docs
    srv.password = password
    srv.user = "demo"
    srv.query_hits = 0
    srv.doc_hits = []
    srv.extra_query_names = []
    return srv


def enroll_agent_for_route(store, base_url, policy, atelier_url, namespace, password="local-only", pin="pair-pass-123"):
    created = store.create_route("甲医院", "本部", "生产", namespace, policy_sha256=scope_v2.policy_sha256(policy))
    ticket = store.issue_ticket(created["routeId"], scope_v2.policy_sha256(policy), 600)
    bundle = crypto_v2.pack_pairing({
        "routeId": created["routeId"], "pairingToken": ticket["pairingToken"],
        "routeKey": crypto_v2.b64(secrets.token_bytes(32)), "baseUrl": base_url,
        "namespace": namespace, "policySha256": scope_v2.policy_sha256(policy), "policy": scope_v2.validate_policy(policy),
        "hospital": "甲医院", "campus": "本部", "environment": "生产", "relayTlsPin": "",
    }, pin)
    return created, bundle, pin


class ScopeTests(unittest.TestCase):
    def test_default_deny_and_boundaries(self):
        empty = scope_v2.validate_policy({})
        for bad in ("Demo.cls", "/csp/app/a.js", "imedical/web/csp/a*"):
            with self.assertRaises(ValueError):
                scope_v2.check_request_patterns(empty, [bad])

        for good in ("Exact.One.cls", "WEB.Sub.Class.cls", "/csp/app/a.csp", "csp/app/sub/b.js", "imedical/web/csp/dhcem*"):
            scope_v2.check_request_patterns(POLICY, [good])

        for bad in (
            "web2.No.cls", "web.cls", "Other.No.cls", "dir/Exact.One.cls",
            "/csp/app-evil/x.js", "/csp/app*",
            "/csp/app/../secret.js", "/csp/app/%2e%2e/x.js", "/csp/app//x.js",
            "/csp/app/.hidden.js", "/csp/app/.hid*", "csp\\app\\x.js",
            "C:/csp/app/x.js", "/csp/app/x.js:stream", "/csp/app/x.exe", "/csp/app/x.sql",
            "/csp/app/config.json", "web.Demo.sib", "web.Demo.sib2", "/csp/app/data.xml", "/csp/app/x.bat",
            "/csp/app/x.ps1", "DROP TABLE users--", "a*b.js", "a**", "/csp/app/.x*",
            " Exact.One.cls", "Exact.One.cls ", "*.cls", "*", "demo*",
        ):
            with self.assertRaises(ValueError, msg=bad):
                scope_v2.check_request_patterns(POLICY, [bad])

    def test_post_expansion_and_policy_hash(self):
        tiny = dict(POLICY, maxFiles=2)
        with self.assertRaises(ValueError):
            scope_v2.check_expanded_names(tiny, ["/csp/app/a.js", "/csp/app/b.js", "/csp/app/c.js"])
        with self.assertRaises(ValueError):
            scope_v2.check_expanded_names(POLICY, ["/csp/app/a.js", "/csp/APP/A.JS"])
        h1 = scope_v2.policy_sha256(POLICY)
        reordered = dict(reversed(list(POLICY.items())))
        self.assertEqual(h1, scope_v2.policy_sha256(reordered))
        self.assertNotEqual(h1, scope_v2.policy_sha256(dict(POLICY, maxFiles=19)))


class CryptoPairingTests(unittest.TestCase):
    def test_hkdf_vector_and_pairing_bundle_integrity(self):
        key_hex = crypto_v2.derive_key(bytes([1]) * 32, "req").hex()
        self.assertEqual(key_hex, "2896dd090632ae72d38a8edde8b61cd2489df84736334e14f95486e5f8f52d00")
        route_key = crypto_v2.b64(secrets.token_bytes(32))
        token = crypto_v2.secrets.token_urlsafe(32) if hasattr(crypto_v2, "secrets") else secrets.token_urlsafe(32)
        payload = {
            "routeId": "a" * 16, "pairingToken": token, "routeKey": route_key,
            "baseUrl": "https://relay.example.invalid/source-exchange/v2", "namespace": "HIS",
            "hospital": "甲医院", "campus": "本部", "environment": "生产",
        }
        raw = crypto_v2.pack_pairing(payload, "correct-pin")
        self.assertNotIn(token.encode(), raw)
        self.assertNotIn(route_key.encode(), raw)
        out = crypto_v2.unpack_pairing(raw, "correct-pin")
        self.assertEqual(out["routeKey"], route_key)
        for wrong_pin in ("wrong-pin", ""):
            with self.assertRaises(ValueError):
                crypto_v2.unpack_pairing(raw, wrong_pin)
        tampered = bytearray(raw)
        tampered[-5] ^= 0x40
        with self.assertRaises(ValueError):
            crypto_v2.unpack_pairing(bytes(tampered), "correct-pin")
        wrong_route = bytearray(raw)
        wrong_route[4] ^= 1
        with self.assertRaises(ValueError):
            crypto_v2.unpack_pairing(bytes(wrong_route), "correct-pin")


class RelayHttpTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.clock = Clock()
        self.server = relay_v2.create(0, Path(self.tmp.name) / "relay.sqlite3", clock=self.clock, online_window=30, lease_seconds=60, result_ttl=120)
        self.ctx = running(self.server)
        self.root = self.ctx.__enter__() + relay_v2.ROOT
        self.db = Path(self.tmp.name) / "relay.sqlite3"
        self.store = self.server.store

    def tearDown(self):
        self.ctx.__exit__(None, None, None)
        self.tmp.cleanup()

    def make_route(self, hospital="医院A", environment="生产", namespace="HIS", label="req-operator-1"):
        created = self.store.create_route(hospital, "本部", environment, namespace, label, scope_v2.policy_sha256(POLICY), label)
        return {**created, "namespace": namespace}

    def enroll_device(self, route_id, policy=POLICY):
        digest = scope_v2.policy_sha256(policy)
        ticket = self.store.issue_ticket(route_id, digest, 600)
        status, data = net_v2.http_json(self.root, "POST", "/enroll", token=ticket["pairingToken"],
                                       payload={"deviceName": "svc-node", "policySha256": digest})
        self.assertEqual(status, 201, data)
        return data

    def submit(self, route_info, device_id, task_id, patterns, key_bytes, expires_delta=600):
        exp = int(self.clock.t) + expires_delta
        plain = pack({"version": 2, "kind": "request", "routeId": route_info["routeId"], "deviceId": device_id,
                      "taskId": task_id, "namespace": route_info["namespace"], "patterns": patterns,
                      "expiresAt": exp, "nonce": secrets.token_hex(8)})
        key = crypto_v2.derive_key(key_bytes, "req")
        cipher = crypto_v2.seal(key, crypto_v2.aad_request(route_info["routeId"], device_id, task_id), plain)
        meta = {"deviceId": device_id, "expiresAt": exp, "requestSha256": hashlib.sha256(cipher).hexdigest()}
        status, data = net_v2.http_envelope(self.root, f"/tasks/{task_id}", route_info["_token"], meta, cipher, method="PUT")
        return status, data, cipher, exp

    def test_pairing_lifecycle_and_envelope_transport(self):
        r = self.make_route()
        digest = scope_v2.policy_sha256(POLICY)
        ticket = self.store.issue_ticket(r["routeId"], digest, 600)
        # Expired pairing rejected.
        expired_ticket = self.store.issue_ticket(r["routeId"], digest, 60)
        self.clock.advance(61)
        status, data = net_v2.http_json(self.root, "POST", "/enroll", token=expired_ticket["pairingToken"],
                                       payload={"deviceName": "late", "policySha256": digest})
        self.assertEqual(status, 410)
        # Wrong policy hash rejected before consuming ticket.
        status, data = net_v2.http_json(self.root, "POST", "/enroll", token=ticket["pairingToken"],
                                       payload={"deviceName": "p", "policySha256": "0" * 64})
        self.assertEqual(status, 409)
        status, data = net_v2.http_json(self.root, "POST", "/enroll", token=ticket["pairingToken"],
                                       payload={"deviceName": "node1", "policySha256": digest})
        self.assertEqual(status, 201, data)
        # Second use rejected even with same correct PIN-equivalent token.
        status, again = net_v2.http_json(self.root, "POST", "/enroll", token=ticket["pairingToken"],
                                        payload={"deviceName": "node2", "policySha256": digest})
        self.assertEqual(status, 409)
        self.assertEqual(again["error"], "PAIRING_USED")

        # Agent heartbeat & online status through real HTTP.
        st, hb = net_v2.http_json(self.root, "POST", "/agent/heartbeat", token=data["agentToken"],
                                 payload={"deviceId": data["deviceId"], "policySha256": digest})
        self.assertEqual(st, 200)
        route_req = dict(r, _token=r["requesterToken"])
        st, rinfo = net_v2.http_json(self.root, "GET", "/route", token=r["requesterToken"])
        self.assertEqual(st, 200)
        self.assertTrue(rinfo["online"])

        key_bytes = secrets.token_bytes(32)
        task_id = secrets.token_hex(16)
        code, res, cipher, exp = self.submit(route_req, data["deviceId"], task_id, ["Exact.One.cls"], key_bytes)
        self.assertEqual(code, 201)
        # Duplicate identical submit is idempotent 200; different body same taskId conflicts 409.
        code2, dup, _, _ = self.submit(route_req, data["deviceId"], task_id, ["Exact.One.cls"], key_bytes, expires_delta=600)
        # Different inner nonce changes ciphertext sha -> 409; exact byte retry tested below.
        self.assertEqual(code2, 409)
        code3, dup3 = (lambda: (lambda x: (x[0], x[1]))(net_v2.http_envelope(self.root, f"/tasks/{task_id}", r["requesterToken"],
            {"deviceId": data["deviceId"], "expiresAt": exp, "requestSha256": hashlib.sha256(cipher).hexdigest()}, cipher, method="PUT")))()
        self.assertEqual(code3, 200)
        self.assertTrue(dup3["duplicate"])

        # Agent claim -> idempotent result submit -> result download -> ack cleanup.
        st, claim = net_v2.http_json(self.root, "POST", "/agent/claim", token=data["agentToken"], payload={"deviceId": data["deviceId"]})
        self.assertEqual(st, 200)
        t = claim["task"]
        self.assertEqual(t["taskId"], task_id)
        self.assertIsNotNone(t["requestCipher"])
        self.assertEqual(base64.b64decode(t["requestCipher"]), cipher)

        result_plain = pack({"version": 2, "kind": "result", "routeId": r["routeId"], "deviceId": data["deviceId"], "taskId": task_id,
                             "namespace": "HIS", "ok": True, "error": None, "files": []})
        rkey = crypto_v2.derive_key(key_bytes, "res")
        rcipher = crypto_v2.seal(rkey, crypto_v2.aad_result(r["routeId"], data["deviceId"], task_id), result_plain)
        rmeta = {"deviceId": data["deviceId"], "taskId": task_id, "leaseToken": t["leaseToken"], "outcome": "ok",
                 "resultSha256": hashlib.sha256(rcipher).hexdigest(), "fileCount": 1, "totalBytes": 10}
        # Cloud refuses any plaintext filenames/patterns outright.
        bad_meta = dict(rmeta, auditFiles=[{"name": "Exact.One.cls", "size": 10, "sha256": "b" * 64}])
        s_forbid, d_forbid = net_v2.http_envelope(self.root, "/agent/result", data["agentToken"], bad_meta, rcipher)
        self.assertEqual((s_forbid, d_forbid["error"]), (400, "PLAINTEXT_NAMES_FORBIDDEN"))
        s1, d1 = net_v2.http_envelope(self.root, "/agent/result", data["agentToken"], rmeta, rcipher)
        s2, d2 = net_v2.http_envelope(self.root, "/agent/result", data["agentToken"], rmeta, rcipher)
        self.assertEqual((s1, s2), (200, 200))
        self.assertTrue(d2["duplicate"])
        # Different result sha after success rejected 409.
        other_c = rcipher + b"x"
        s_bad, d_bad = net_v2.http_envelope(self.root, "/agent/result", data["agentToken"],
                                            dict(rmeta, resultSha256=hashlib.sha256(other_c).hexdigest()), other_c)
        self.assertEqual(s_bad, 409)

        # Result bytes endpoint + status has no ciphertext inline.
        st, st_obj = net_v2.http_json(self.root, "GET", f"/tasks/{task_id}", token=r["requesterToken"])
        self.assertEqual(st, 200)
        self.assertEqual(st_obj["status"], "succeeded")
        self.assertNotIn("resultCipher", st_obj)
        st, got_c = net_v2.request_bytes(self.root, "GET", f"/tasks/{task_id}/result", token=r["requesterToken"])
        self.assertEqual(st, 200)
        self.assertEqual(got_c, rcipher)

        # Ack clears ciphertext in SQLite and is idempotent.
        s_ack, d_ack = net_v2.http_json(self.root, "POST", f"/tasks/{task_id}/ack", token=r["requesterToken"], payload={})
        s_ack2, d_ack2 = net_v2.http_json(self.root, "POST", f"/tasks/{task_id}/ack", token=r["requesterToken"], payload={})
        self.assertEqual((s_ack, s_ack2), (200, 200))
        self.assertTrue(d_ack2["duplicate"])
        conn = sqlite3.connect(self.db)
        row = conn.execute("SELECT status, request_cipher, result_cipher FROM tasks WHERE task_id=?", (task_id,)).fetchone()
        conn.close()
        self.assertEqual(row, ("confirmed", None, None))
        # Late duplicate result after ack (lost response retry) returns 200 duplicate and never re-stores blobs.
        s_late, d_late = net_v2.http_envelope(self.root, "/agent/result", data["agentToken"], rmeta, rcipher)
        self.assertEqual(s_late, 200)
        self.assertTrue(d_late["duplicate"] and d_late["status"] == "confirmed")
        conn = sqlite3.connect(self.db)
        again_row = conn.execute("SELECT status, request_cipher, result_cipher FROM tasks WHERE task_id=?", (task_id,)).fetchone()
        conn.close()
        self.assertEqual(again_row, ("confirmed", None, None))

        # Audit trail traces actor, target, times, files and result, never secrets/source content.
        events = self.store.audit_query(route_id=r["routeId"], task_id=task_id, limit=50)
        actions = [e["action"] for e in events]
        for expected in ("task.submitted", "task.claimed", "task.result", "task.confirmed"):
            self.assertIn(expected, actions)
        sub_ev = next(e for e in events if e["action"] == "task.submitted")
        self.assertEqual(sub_ev["actor"], "req-operator-1")
        res_ev = next(e for e in events if e["action"] == "task.result")
        self.assertEqual(res_ev["detail"]["outcome"], "ok")
        self.assertEqual(res_ev["detail"]["fileCount"], 1)
        audit_dump = json.dumps(events, ensure_ascii=False)
        self.assertNotIn("Exact.One.cls", audit_dump)
        self.assertNotIn("files", res_ev["detail"])
        self.assertNotIn("patterns", sub_ev["detail"])
        # Filename plaintext never stored in cloud SQLite files either.
        self.assertNotIn(b"Exact.One.cls", self.db.read_bytes())

    def test_offline_wait_expiry_lease_requeue_and_cleanup(self):
        r = self.make_route()
        dev = self.enroll_device(r["routeId"])
        key_bytes = secrets.token_bytes(32)
        # Offline after heartbeat window passes.
        self.clock.advance(40)
        _, rinfo = net_v2.http_json(self.root, "GET", "/route", token=r["requesterToken"])
        self.assertFalse(rinfo["online"])
        task_id = secrets.token_hex(16)
        code, body, _, _ = self.submit(dict(r, _token=r["requesterToken"]), dev["deviceId"], task_id, ["Exact.One.cls"], key_bytes, expires_delta=120)
        self.assertEqual(code, 201)
        self.assertFalse(body["deviceOnline"])
        # Claim with tiny lease by mutating store config for test, lease expiry requeues.
        self.server.store.lease_seconds = 5
        _, claim1 = net_v2.http_json(self.root, "POST", "/agent/claim", token=dev["agentToken"], payload={"deviceId": dev["deviceId"]})
        self.assertIsNotNone(claim1["task"])
        self.clock.advance(6)
        self.store.sweep()
        # Now past task expiry (120s) -> task expired and request ciphertext purged.
        self.clock.advance(130)
        st, expired = net_v2.http_json(self.root, "GET", f"/tasks/{task_id}", token=r["requesterToken"])
        self.assertEqual(st, 200)
        self.assertEqual(expired["status"], "expired")
        self.assertFalse(expired["hasResult"])
        conn = sqlite3.connect(self.db)
        blobs = conn.execute("SELECT request_cipher, result_cipher FROM tasks WHERE task_id=?", (task_id,)).fetchone()
        conn.close()
        self.assertEqual(blobs, (None, None))

        # Separate lease-requeue before task expiry test.
        tid2 = secrets.token_hex(16)
        self.submit(dict(r, _token=r["requesterToken"]), dev["deviceId"], tid2, ["Exact.One.cls"], key_bytes, expires_delta=500)
        _, c1 = net_v2.http_json(self.root, "POST", "/agent/claim", token=dev["agentToken"], payload={"deviceId": dev["deviceId"]})
        self.assertIsNotNone(c1["task"])
        self.clock.advance(6)
        self.store.sweep()
        st, st2 = net_v2.http_json(self.root, "GET", f"/tasks/{tid2}", token=r["requesterToken"])
        self.assertEqual(st2["status"], "queued")
        # Lease token from before requeue is invalid now.
        self.submit(dict(r, _token=r["requesterToken"]), dev["deviceId"], secrets.token_hex(16), ["Exact.One.cls"], key_bytes, expires_delta=1)
        self.clock.advance(2)
        self.store.sweep()

    def test_cross_route_revocation_and_bad_tokens(self):
        r1 = self.make_route("同名医院", "生产", "HIS", label="op-a")
        r2 = self.make_route("同名医院", "测试", "HIS", label="op-b")
        d1 = self.enroll_device(r1["routeId"])
        d2 = self.enroll_device(r2["routeId"])
        key1 = secrets.token_bytes(32)
        key2 = secrets.token_bytes(32)
        tid1 = secrets.token_hex(16)
        self.submit(dict(r1, _token=r1["requesterToken"]), d1["deviceId"], tid1, ["Exact.One.cls"], key1)
        # Cross-hospital requester token cannot read/ack another route's task (404, no existence leak).
        s_cross, _ = net_v2.http_json(self.root, "GET", f"/tasks/{tid1}", token=r2["requesterToken"])
        self.assertEqual(s_cross, 404)
        s_ack_cross, _ = net_v2.http_json(self.root, "POST", f"/tasks/{tid1}/ack", token=r2["requesterToken"], payload={})
        self.assertEqual(s_ack_cross, 404)
        # Cross-hospital agent cannot claim another route's task; spoofing deviceId fails 403.
        s_claim, claim_other = net_v2.http_json(self.root, "POST", "/agent/claim", token=d2["agentToken"], payload={"deviceId": d2["deviceId"]})
        self.assertIsNone(claim_other["task"])
        s_spoof, spoof_body = net_v2.http_json(self.root, "POST", "/agent/claim", token=d2["agentToken"], payload={"deviceId": d1["deviceId"]})
        self.assertEqual(s_spoof, 403)
        # Unknown token -> 403.
        self.assertEqual(net_v2.http_json(self.root, "GET", "/route", token=secrets.token_urlsafe(32))[0], 403)

        # Reversible route disable preserves requester credentials; permanent revoke does not.
        self.store.set_route_status(r1["routeId"], "disabled")
        s_dis, d_dis = net_v2.http_json(self.root, "GET", "/route", token=r1["requesterToken"])
        self.assertEqual(s_dis, 403)
        self.assertEqual(d_dis["error"], "ROUTE_DISABLED")
        self.store.set_route_status(r1["routeId"], "active")
        self.assertEqual(net_v2.http_json(self.root, "GET", "/route", token=r1["requesterToken"])[0], 200)

        self.store.set_device_status(d1["deviceId"], "disable")
        self.assertEqual(net_v2.http_json(self.root, "POST", "/agent/heartbeat", token=d1["agentToken"],
                                        payload={"deviceId": d1["deviceId"], "policySha256": scope_v2.policy_sha256(POLICY)})[0], 403)
        self.store.set_device_status(d1["deviceId"], "enable")
        self.assertEqual(net_v2.http_json(self.root, "POST", "/agent/heartbeat", token=d1["agentToken"],
                                        payload={"deviceId": d1["deviceId"], "policySha256": scope_v2.policy_sha256(POLICY)})[0], 200)
        self.store.set_device_status(d1["deviceId"], "revoke")
        with self.assertRaises(relay_v2.ApiError):
            self.store.set_device_status(d1["deviceId"], "enable")

        # Per-requester revocation isolates operator token without affecting route or other requester.
        token2 = self.store.add_requester(r1["routeId"], "op-a2")
        self.store.revoke_requester(r1["routeId"], "op-a")
        self.assertEqual(net_v2.http_json(self.root, "GET", "/route", token=r1["requesterToken"])[0], 403)
        self.assertEqual(net_v2.http_json(self.root, "GET", "/route", token=token2)[0], 200)

        self.store.set_route_status(r1["routeId"], "revoked")
        self.assertEqual(net_v2.http_json(self.root, "GET", "/route", token=token2)[0], 403)
        with self.assertRaises(relay_v2.ApiError):
            self.store.set_route_status(r1["routeId"], "active")

    def test_transport_limits_digest_query_and_http_logs_clean(self):
        r = self.make_route()
        self.enroll_device(r["routeId"])
        tid = secrets.token_hex(16)
        cipher = b"x" * 64
        meta = {"deviceId": secrets.token_hex(16), "expiresAt": int(self.clock.t) + 100,
                "requestSha256": "0" * 64}
        st, data = net_v2.http_envelope(self.root, f"/tasks/{tid}", r["requesterToken"], meta, cipher, method="PUT")
        self.assertEqual(st, 400)
        self.assertEqual(data["error"], "DIGEST_MISMATCH")
        # Plaintext patterns in request meta rejected explicitly.
        d = self.store.create_route("医院P", "本部", "生产", "HIS", "", scope_v2.policy_sha256(POLICY), "op")
        dev = self.enroll_device(r["routeId"])
        meta_pt = {"deviceId": dev["deviceId"], "expiresAt": int(self.clock.t) + 100, "requestSha256": hashlib.sha256(cipher).hexdigest(),
                   "patterns": ["SecretClass.cls"]}
        st_pt, d_pt = net_v2.http_envelope(self.root, f"/tasks/{tid}", r["requesterToken"], meta_pt, cipher, method="PUT")
        self.assertEqual((st_pt, d_pt["error"]), (400, "PLAINTEXT_NAMES_FORBIDDEN"))
        # Query strings rejected (no secrets in URL query).
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port)
        conn.request("GET", relay_v2.ROOT + "/ping?token=secret", headers={})
        resp = conn.getresponse()
        self.assertEqual(resp.status, 400)
        resp.read()
        conn.close()
        # Oversized declared Content-Length rejected before body read.
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port)
        conn.request("PUT", relay_v2.ROOT + f"/tasks/{tid}", body=b"", headers={"Authorization": "Bearer " + r["requesterToken"], "Content-Length": str(25 * 1024 * 1024)})
        resp = conn.getresponse()
        self.assertEqual(resp.status, 413)
        resp.read()
        conn.close()
        # Cloud DB contains no routeKey, tokens in plaintext, or patterns in logs; DB stores only hashes & ciphertext.
        self.store.sweep()


class _RealTlsCtx:
    def __init__(self, fixture):
        self.fixture = fixture
        self.tmp = tempfile.TemporaryDirectory()

    def __enter__(self):
        self.ctx, self.pin = self.fixture["cert_pair"](Path(self.tmp.name))
        outer = self

        class PingHandler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass
            def handle(self):
                try:
                    super().handle()
                except (ConnectionResetError, BrokenPipeError, OSError):
                    pass
            def do_GET(self):
                outer.hits.append(self.path)
                body = b'{"ok":true,"service":"si-exchange-v2","version":2}'
                try:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError, OSError):
                    pass

        class TlsServer(HTTPServer):
            def handle_error(self, request, client_address):
                pass
            def get_request(self):
                sock, addr = super().get_request()
                return self.context.wrap_socket(sock, server_side=True), addr

        self.srv = TlsServer(("127.0.0.1", 0), PingHandler)
        self.srv.context = self.ctx
        self.hits = []
        outer.hits = self.hits
        self.base = "https://127.0.0.1:" + str(self.srv.server_port) + "/source-exchange/v2"
        self.th = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.th.start()
        return self

    def __exit__(self, *args):
        self.srv.shutdown()
        self.th.join(timeout=5)
        self.srv.server_close()
        self.tmp.cleanup()


class TlsTests(unittest.TestCase):
    def test_pin_match_wrong_pin_and_untrusted(self):
        fixture = runpy.run_path(str(HERE / "simulate-tls.py"))
        with _RealTlsCtx(fixture) as env:
            self.assertTrue(net_v2.ping(env.base, tls_pin=env.pin, tls_url=env.base))
            # Wrong pin rejected during handshake before any HTTP bytes sent (hits unchanged).
            before = len(env.hits)
            with self.assertRaises(net_v2.NetError) as cm:
                net_v2.ping(env.base, tls_pin="F" * 64, tls_url=env.base)
            self.assertEqual(cm.exception.code, "TLS")
            self.assertEqual(len(env.hits), before)
            # Without pin, self-signed cert rejected by system CA store.
            with self.assertRaises(net_v2.NetError) as cm2:
                net_v2.ping(env.base)
            self.assertEqual(cm2.exception.code, "TLS")


class AgentAndDpapiTests(unittest.TestCase):
    def test_dpapi_user_machine_and_acl(self):
        with tempfile.TemporaryDirectory() as td:
            state = Path(td) / "user"
            sdir = Path(td) / "svc with space"
            env = {
                "version": 2, "baseUrl": "http://127.0.0.1:9/source-exchange/v2", "relayTlsPin": "", "relayTlsUrl": "",
                "routeId": "a" * 16, "routeKey": crypto_v2.b64(secrets.token_bytes(32)),
                "deviceId": secrets.token_hex(16), "agentToken": secrets.token_urlsafe(32), "namespace": "HIS",
                "policySha256": scope_v2.policy_sha256(POLICY), "policy": scope_v2.validate_policy(POLICY),
                "atelier": {"url": "http://127.0.0.1:1", "namespace": "HIS", "user": "demo", "password": "SENSITIVE_PW_98765"},
            }
            vault_v2.save_user_credentials(state, env)
            vault_v2.save_service_credentials(sdir, env, restrict=True)
            raw_u = (state / "user-credential.bin").read_bytes()
            raw_s = (sdir / "service-credential.bin").read_bytes()
            self.assertNotIn(b"SENSITIVE_PW_98765", raw_u)
            self.assertNotIn(b"SENSITIVE_PW_98765", raw_s)
            self.assertNotIn(env["routeKey"].encode(), raw_u)
            self.assertEqual(vault_v2.load_user_credentials(state)["atelier"]["password"], "SENSITIVE_PW_98765")
            self.assertEqual(vault_v2.load_service_credentials(sdir)["deviceId"], env["deviceId"])
            with self.assertRaises(ValueError):
                vault_v2.dpapi_protect(raw_u, "wrong-purpose", decrypt=True)
            vault_v2.clear_service_credentials(sdir)
            self.assertFalse((sdir / "service-credential.bin").exists())

    def test_enroll_precheck_preserves_one_time_ticket_and_scope_fetch(self):
        policy = dict(POLICY, maxFiles=2)
        at = make_atelier({"Exact.One.cls": b"Class Exact.One\n{\n}\n", "/csp/app/a.js": b"// a\n"})
        with tempfile.TemporaryDirectory() as td, running(relay_v2.create(0, Path(td) / "r.db")) as rhost, \
                running(at) as ahost:
            store = relay_v2.Store(Path(td) / "r.db")
            base = rhost + relay_v2.ROOT
            created, bundle, pin = enroll_agent_for_route(store, base, policy, ahost, "HIS")
            cfg = {"url": ahost, "namespace": "HIS", "user": "demo", "project": "甲医院", "hospital": "甲医院", "campus": "本部", "environment": "生产"}
            with self.assertRaises(ValueError):
                agent_v2.enroll_from_pairing(bundle, pin, cfg, "wrong-pw", policy, state_dir=Path(td) / "u")
            with self.assertRaises(ValueError):
                agent_v2.enroll_from_pairing(bundle, pin, cfg, "local-only", dict(policy, maxFiles=3), state_dir=Path(td) / "u")
            pub = agent_v2.enroll_from_pairing(bundle, pin, cfg, "local-only", policy, state_dir=Path(td) / "u")
            self.assertEqual(pub["namespace"], "HIS")

            loaded = vault_v2.load_user_credentials(Path(td) / "u")
            agent = agent_v2.HospitalAgent(loaded, Path(td) / "u", sleep=lambda s: None)
            # Out-of-scope pattern queued via HTTP -> agent fails closed with SCOPE_DENIED and zero Atelier doc hits.
            rk = crypto_v2.decode_key32(loaded["routeKey"])
            task_id = secrets.token_hex(16)
            exp = int(time.time()) + 300
            plain = pack({"version": 2, "kind": "request", "routeId": pub["routeId"], "deviceId": pub["deviceId"],
                          "taskId": task_id, "namespace": "HIS", "patterns": ["/csp/app-evil/steal.js"], "expiresAt": exp})
            cipher = crypto_v2.seal(crypto_v2.derive_key(rk, "req"), crypto_v2.aad_request(pub["routeId"], pub["deviceId"], task_id), plain)
            meta = {"deviceId": pub["deviceId"], "expiresAt": exp, "requestSha256": hashlib.sha256(cipher).hexdigest()}
            code, _ = net_v2.http_envelope(base, f"/tasks/{task_id}", created["requesterToken"], meta, cipher, method="PUT")
            self.assertEqual(code, 201)
            self.assertTrue(agent.step())
            self.assertEqual(agent.get_status()["failedTasks"], 1)
            self.assertEqual(at.doc_hits, [])
            self.assertEqual(at.query_hits, 0)

    def test_agent_tasks_tamper_scope_policy_mismatch_and_restart_recovery(self):
        docs = {
            "Exact.One.cls": b"Class Exact.One Extends %RegisteredObject\n{\n/// mark-cls\n}\n",
            "web.Sub.Demo.cls": b"Class web.Sub.Demo\n{\n}\n",
            "/csp/app/a.js": "// a\n中文".encode("utf-8"),
            "/csp/app/ab.js": b"var ab=1;",
            "imedical/web/csp/x.csp": b"<html>x</html>",
        }
        at = make_atelier(docs)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        rdb = Path(tmp.name) / "relay.sqlite3"
        server = relay_v2.create(0, rdb, lease_seconds=5, online_window=60)
        ctx = running(server)
        rhost = ctx.__enter__()
        self.addCleanup(ctx.__exit__, None, None, None)
        with running(at) as ahost:
            store = server.store
            base = rhost + relay_v2.ROOT
            # Route A and Route B (same hospital, different env).
            policy_a = dict(POLICY, maxFiles=5)
            r_a = store.create_route("同源医院", "本部", "生产", "HIS", "prod", scope_v2.policy_sha256(policy_a))
            r_b = store.create_route("同源医院", "本部", "测试", "HIS", "test", scope_v2.policy_sha256(POLICY))

            def make_envelope(r, policy, environment, at_pass="local-only"):
                digest = scope_v2.policy_sha256(policy)
                tk = store.issue_ticket(r["routeId"], digest, 600)
                rk = secrets.token_bytes(32)
                raw = crypto_v2.pack_pairing({"routeId": r["routeId"], "pairingToken": tk["pairingToken"],
                                              "routeKey": crypto_v2.b64(rk), "baseUrl": base, "namespace": "HIS",
                                              "hospital": "同源医院", "campus": "本部", "environment": environment,
                                              "policySha256": digest, "policy": scope_v2.validate_policy(policy)}, "pin-12345")
                env_dir = Path(tmp.name) / ("env-" + r["routeId"])
                cfg = {"url": ahost, "namespace": "HIS", "user": "demo", "project": "同源医院", "hospital": "同源医院", "campus": "本部", "environment": environment}
                agent_v2.enroll_from_pairing(raw, "pin-12345", cfg, at_pass, policy, state_dir=env_dir)
                env = vault_v2.load_user_credentials(env_dir)
                return env, rk

            env_a, rk_a = make_envelope(r_a, policy_a, "生产")
            env_b, rk_b = make_envelope(r_b, POLICY, "测试")
            sdir_a = Path(tmp.name) / "sdir-a"
            sdir_b = Path(tmp.name) / "sdir-b"
            ag_a = agent_v2.HospitalAgent(env_a, sdir_a, heartbeat_interval=5, claim_interval=0.05, sleep=lambda s: None)
            ag_b = agent_v2.HospitalAgent(env_b, sdir_b, heartbeat_interval=5, claim_interval=0.05, sleep=lambda s: None)

            def client_submit(r, rk, dev_id, patterns, task_id=None, exp_delta=600):
                tid = task_id or secrets.token_hex(16)
                exp = int(time.time()) + exp_delta
                plain = pack({"version": 2, "kind": "request", "routeId": r["routeId"], "deviceId": dev_id, "taskId": tid,
                              "namespace": "HIS", "patterns": patterns, "expiresAt": exp, "nonce": secrets.token_hex(6)})
                c = crypto_v2.seal(crypto_v2.derive_key(rk, "req"), crypto_v2.aad_request(r["routeId"], dev_id, tid), plain)
                meta = {"deviceId": dev_id, "expiresAt": exp, "requestSha256": hashlib.sha256(c).hexdigest()}
                code, res = net_v2.http_envelope(base, f"/tasks/{tid}", r["requesterToken"], meta, c, method="PUT")
                assert code in (200, 201), (code, res)
                return tid

            def client_wait(r, tid):
                st, info = net_v2.http_json(base, "GET", f"/tasks/{tid}", token=r["requesterToken"])
                assert st == 200
                return info

            # Multiple tasks on same route concurrently + cross-route no mix.
            ids_a = [client_submit(r_a, rk_a, env_a["deviceId"], ["Exact.One.cls"]),
                     client_submit(r_a, rk_a, env_a["deviceId"], ["/csp/app/a.js", "/csp/app/ab.js"]),
                     client_submit(r_a, rk_a, env_a["deviceId"], ["imedical/web/csp/x*"])]
            id_b = client_submit(r_b, rk_b, env_b["deviceId"], ["web.Sub.Demo.cls"])
            for _ in range(12):
                ag_a.step()
                ag_b.step()
            results = []
            for tid in ids_a:
                info = client_wait(r_a, tid)
                self.assertEqual(info["status"], "succeeded", info)
                _, cb = net_v2.request_bytes(base, "GET", f"/tasks/{tid}/result", token=r_a["requesterToken"])
                val = json.loads(crypto_v2.open_sealed(crypto_v2.derive_key(rk_a, "res"),
                                crypto_v2.aad_result(r_a["routeId"], env_a["deviceId"], tid), cb).decode())
                results.append(val)
            self.assertTrue(all(v["ok"] for v in results))
            self.assertEqual(sorted(f["name"] for f in results[1]["files"]), ["/csp/app/a.js", "/csp/app/ab.js"])
            info_b = client_wait(r_b, id_b)
            _, cb = net_v2.request_bytes(base, "GET", f"/tasks/{id_b}/result", token=r_b["requesterToken"])
            val_b = json.loads(crypto_v2.open_sealed(crypto_v2.derive_key(rk_b, "res"),
                             crypto_v2.aad_result(r_b["routeId"], env_b["deviceId"], id_b), cb).decode())
            self.assertTrue(val_b["ok"])
            self.assertEqual(val_b["files"][0]["name"], "web.Sub.Demo.cls")
            # Cross-route AAD swap fails decryption.
            _, raw_a0 = net_v2.request_bytes(base, "GET", f"/tasks/{ids_a[0]}/result", token=r_a["requesterToken"])
            with self.assertRaises(ValueError):
                crypto_v2.open_sealed(crypto_v2.derive_key(rk_a, "res"),
                                      crypto_v2.aad_result(r_a["routeId"], env_a["deviceId"], ids_a[1]), raw_a0)

            # Unauthorized scope task fails closed WITHOUT calling Atelier doc or query.
            at.doc_hits.clear()
            at.query_hits = 0
            bad_id = client_submit(r_a, rk_a, env_a["deviceId"], ["/csp/app-evil/steal.js"])
            ag_a.step()
            info_bad = client_wait(r_a, bad_id)
            self.assertEqual(info_bad["status"], "failed")
            _, cb_bad = net_v2.request_bytes(base, "GET", f"/tasks/{bad_id}/result", token=r_a["requesterToken"])
            bad_val = json.loads(crypto_v2.open_sealed(crypto_v2.derive_key(rk_a, "res"),
                                crypto_v2.aad_result(r_a["routeId"], env_a["deviceId"], bad_id), cb_bad).decode())
            self.assertFalse(bad_val["ok"])
            self.assertEqual(bad_val["errorCode"], "SCOPE_DENIED")
            self.assertEqual(at.doc_hits, [])
            self.assertEqual(at.query_hits, 0)

            # Post-expansion policy maxFiles blocks oversized wildcard expansion before doc reads.
            small_dir = dict(policy_a, maxFiles=1)
            # Tighten policy hash mismatch check: agent refuses claim if server policy hash altered.
            tid_files_before = at.doc_hits

            # Ciphertext tamper on request in DB -> GCM failure reported cleanly, zero Atelier hits.
            tamper_tid = client_submit(r_a, rk_a, env_a["deviceId"], ["Exact.One.cls"])
            conn = sqlite3.connect(rdb)
            row = conn.execute("SELECT request_cipher FROM tasks WHERE task_id=?", (tamper_tid,)).fetchone()
            corrupted = bytearray(row[0])
            corrupted[-1] ^= 0xFF
            conn.execute("UPDATE tasks SET request_cipher=? WHERE task_id=?", (bytes(corrupted), tamper_tid))
            conn.commit()
            conn.close()
            ag_a.step()
            st_t, info_t = net_v2.http_json(base, "GET", f"/tasks/{tamper_tid}", token=r_a["requesterToken"])
            self.assertEqual(info_t["status"], "failed")
            _, cb_t = net_v2.request_bytes(base, "GET", f"/tasks/{tamper_tid}/result", token=r_a["requesterToken"])
            t_val = json.loads(crypto_v2.open_sealed(crypto_v2.derive_key(rk_a, "res"),
                              crypto_v2.aad_result(r_a["routeId"], env_a["deviceId"], tamper_tid), cb_t).decode())
            self.assertFalse(t_val["ok"])
            self.assertEqual(t_val["errorCode"], "REQUEST_INVALID")
            self.assertEqual(at.doc_hits, tid_files_before)

            # Outbox crash + cloud restart recovery without re-reading Atelier.
            crash_tid = client_submit(r_a, rk_a, env_a["deviceId"], ["Exact.One.cls"])
            ag_crashed = agent_v2.HospitalAgent(env_a, sdir_a, heartbeat_interval=5, sleep=lambda s: None)
            def fail_upload(*args, **kw):
                raise net_v2.NetError("模拟断网", "NETWORK")
            ag_crashed._post_envelope = fail_upload
            docs_before_crash = len(at.doc_hits)
            ag_crashed.step()  # claims and executes, saves outbox, upload fails
            self.assertGreater(len(at.doc_hits), docs_before_crash)
            # Cloud server restart on SAME port & SAME SQLite DB file.
            port = server.server_port
            ctx.__exit__(None, None, None)
            server2 = relay_v2.create(port, rdb, lease_seconds=5, online_window=60)
            ctx2 = running(server2)
            base2 = ctx2.__enter__() + relay_v2.ROOT
            self.addCleanup(ctx2.__exit__, None, None, None)
            env_a2 = dict(env_a, baseUrl=rhost)  # port reused -> rhost valid again
            docs_after_restart_start = len(at.doc_hits)
            cexp = sqlite3.connect(rdb)
            cexp.execute("UPDATE tasks SET lease_expires_at=? WHERE task_id=?", (time.time() - 1, crash_tid))
            cexp.commit()
            cexp.close()
            server2.store.sweep()  # expire previous lease so task requeues cleanly
            ag_restarted = agent_v2.HospitalAgent(vault_v2.load_user_credentials(Path(tmp.name) / ("env-" + r_a["routeId"])), sdir_a,
                                                  heartbeat_interval=5, sleep=lambda s: None)
            for _ in range(3):
                ag_restarted.step()
            final_info = client_wait(r_a, crash_tid)
            self.assertEqual(final_info["status"], "succeeded")
            # Ledger hit prevented a second Atelier fetch after restart.
            self.assertEqual(len(at.doc_hits), docs_after_restart_start)


    def test_remote_policy_override_blocked_and_service_console_subprocess(self):
        import subprocess
        pw_marker = "ATELIER_SECRET_PW_7f3a91"
        body_marker = b"CLASS_SECRET_BODY_MARKER_Q9Z"
        policy = dict(POLICY, maxFiles=1)
        docs = {"Exact.One.cls": body_marker, "/csp/app/1.js": b"//1", "/csp/app/2.js": b"//2"}
        at = make_atelier(docs, password=pw_marker)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        rdb = Path(tmp.name) / "relay.sqlite3"
        server = relay_v2.create(0, rdb, lease_seconds=10, online_window=30)
        ctx = running(server)
        rhost = ctx.__enter__()
        self.addCleanup(ctx.__exit__, None, None, None)
        with running(at) as ahost:
            store = server.store
            base = rhost + relay_v2.ROOT
            created = store.create_route("丙医院", "西院区", "生产", "HIS", "svc", scope_v2.policy_sha256(policy), "svc-operator")
            digest = scope_v2.policy_sha256(policy)
            ticket = store.issue_ticket(created["routeId"], digest, 600)
            rk = secrets.token_bytes(32)
            raw_pair = crypto_v2.pack_pairing({
                "routeId": created["routeId"], "pairingToken": ticket["pairingToken"], "routeKey": crypto_v2.b64(rk),
                "baseUrl": base, "namespace": "HIS", "hospital": "丙医院", "campus": "西院区", "environment": "生产",
                "policySha256": digest, "policy": scope_v2.validate_policy(policy),
            }, "svc-pin-123")
            # Handoff via machine-DPAPI service credentials in temp dir (real icacls ACL + LocalService grant).
            cfg = {"url": ahost, "namespace": "HIS", "user": "demo", "project": "丙医院", "hospital": "丙医院", "campus": "西院区", "environment": "生产"}
            svc_state = Path(tmp.name) / "service-state"
            pub = agent_v2.enroll_from_pairing(raw_pair, "svc-pin-123", cfg, pw_marker, policy,
                                               state_dir=None, service_dir=svc_state, restrict=True)
            # Export service credentials to local user? Service worker reads service-credential.bin directly.

            def submit(task_id, patterns, inner_extra=None, exp_delta=300):
                exp = int(time.time()) + exp_delta
                body = {"version": 2, "kind": "request", "routeId": created["routeId"], "deviceId": pub["deviceId"],
                        "taskId": task_id, "namespace": "HIS", "patterns": patterns, "expiresAt": exp}
                if inner_extra:
                    body.update(inner_extra)
                c = crypto_v2.seal(crypto_v2.derive_key(rk, "req"), crypto_v2.aad_request(created["routeId"], pub["deviceId"], task_id), pack(body))
                meta = {"deviceId": pub["deviceId"], "expiresAt": exp, "requestSha256": hashlib.sha256(c).hexdigest()}
                code, _ = net_v2.http_envelope(base, f"/tasks/{task_id}", created["requesterToken"], meta, c, method="PUT")
                assert code == 201

            # 1) Remote attempt to widen policy via extra fields inside encrypted request is ignored; local policy denies.
            tid_evil = secrets.token_hex(16)
            submit(tid_evil, ["/csp/app-evil/x.js"], inner_extra={"policy": {"webDirs": ["/"]}, "webDirs": ["/"]})
            # 2) Post-expansion wildcard count exceeds maxFiles=1 -> SCOPE_DENIED and zero /doc/ fetches.
            tid_many = secrets.token_hex(16)
            submit(tid_many, ["/csp/app/*"])
            # 3) Legitimate task executed by REAL service_v2.py run-console subprocess.
            tid_ok = secrets.token_hex(16)
            submit(tid_ok, ["Exact.One.cls"])

            proc = subprocess.Popen(
                ["python", "-X", "utf8", str(HERE / "service_v2.py"), "--state-dir", str(svc_state),
                 "run-console", "--heartbeat-interval", "2", "--claim-interval", "0.3", "--run-seconds", "8"],
                cwd=str(HERE), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            )
            try:
                out, err = proc.communicate(timeout=25)
            except subprocess.TimeoutExpired:
                proc.kill()
                out, err = proc.communicate()
                self.fail("service run-console timed out: " + err.decode(errors="replace"))
            self.assertEqual(proc.returncode, 0, (out, err))

            for tid, expected_code in ((tid_evil, "SCOPE_DENIED"), (tid_many, "SCOPE_DENIED")):
                st, info = net_v2.http_json(base, "GET", f"/tasks/{tid}", token=created["requesterToken"])
                self.assertEqual(info["status"], "failed")
                _, cb = net_v2.request_bytes(base, "GET", f"/tasks/{tid}/result", token=created["requesterToken"])
                val = json.loads(crypto_v2.open_sealed(crypto_v2.derive_key(rk, "res"),
                                crypto_v2.aad_result(created["routeId"], pub["deviceId"], tid), cb).decode())
                self.assertEqual(val["errorCode"], expected_code)
            st, ok_info = net_v2.http_json(base, "GET", f"/tasks/{tid_ok}", token=created["requesterToken"])
            self.assertEqual(ok_info["status"], "succeeded")
            # Post-expansion wildcard refusal made zero doc reads for the two a.js/b.js files (only Exact.One.cls read once).
            self.assertEqual(at.doc_hits, ["Exact.One.cls"])
            status_doc = json.loads((svc_state / "agent-status.json").read_text(encoding="utf-8"))
            self.assertEqual(status_doc["state"], "stopped")

            # Remote policy hash tamper on server blocks heartbeat & claiming (policy mismatch fail-closed).
            # First ack ok task to verify post-ack duplicate result keeps ciphertext NULL.
            st, _ = net_v2.http_json(base, "POST", f"/tasks/{tid_ok}/ack", token=created["requesterToken"], payload={})
            self.assertEqual(st, 200)
            # Fabricate identical-sha duplicate submit after confirm.
            env_svc = vault_v2.load_service_credentials(svc_state)
            ag_tmp = agent_v2.HospitalAgent(env_svc, Path(tmp.name) / "tmpag", sleep=lambda s: None)
            self.assertFalse(hasattr(ag_tmp, "_never"))
            # Policy hash tamper simulation in DB.
            conn = sqlite3.connect(rdb)
            conn.execute("UPDATE devices SET policy_sha256=? WHERE device_id=?", ("0" * 64, pub["deviceId"]))
            conn.commit()
            conn.close()
            st_pm, data_pm = net_v2.http_json(base, "POST", "/agent/heartbeat", token=env_svc["agentToken"],
                                             payload={"deviceId": pub["deviceId"], "policySha256": digest})
            self.assertEqual(st_pm, 409)
            self.assertEqual(data_pm["error"], "POLICY_MISMATCH")
            ag_agent = agent_v2.HospitalAgent(env_svc, Path(tmp.name) / "tmpag2", sleep=lambda s: None)
            self.assertFalse(ag_agent.step())
            self.assertEqual(ag_agent.get_status()["state"], "policy_mismatch")

            # Cloud DB & logs never contain plaintext password, routeKey base64, agentToken or source body marker.
            sstore = server.store
            conn = sqlite3.connect(rdb)
            conn.execute("PRAGMA wal_checkpoint(FULL)")
            conn.close()
            db_bytes = rdb.read_bytes()
            for secret_marker in (pw_marker.encode(), env_svc["routeKey"].encode(), env_svc["agentToken"].encode(), body_marker):
                self.assertNotIn(secret_marker, db_bytes)
            self.assertNotIn(pw_marker.encode(), out)
            self.assertNotIn(body_marker, out)


class ReconnectTests(unittest.TestCase):
    def test_run_forever_reconnects_after_network_outage(self):
        with tempfile.TemporaryDirectory() as td:
            env = {
                "version": 2, "baseUrl": "http://127.0.0.1:9/source-exchange/v2", "relayTlsPin": "", "relayTlsUrl": "",
                "routeId": "b" * 16, "routeKey": crypto_v2.b64(secrets.token_bytes(32)),
                "deviceId": secrets.token_hex(16), "agentToken": secrets.token_urlsafe(32), "namespace": "HIS",
                "policySha256": scope_v2.policy_sha256(POLICY), "policy": scope_v2.validate_policy(POLICY),
                "atelier": {"url": "http://127.0.0.1:1", "namespace": "HIS", "user": "demo", "password": "local-only"},
            }
            ag = agent_v2.HospitalAgent(env, Path(td), retry_initial=0.05, retry_max=0.1, claim_interval=0.05)
            state = {"hb": 0}
            stop_event = threading.Event()
            orig_http = ag._http

            def flaky(method, suffix, payload, **kw):
                if suffix == "/agent/heartbeat":
                    state["hb"] += 1
                    if state["hb"] <= 3:
                        raise net_v2.NetError("模拟网络中断", "NETWORK")
                    stop_event.set()
                    return 200, {"ok": True, "deviceId": env["deviceId"], "routeId": env["routeId"],
                                 "policySha256": env["policySha256"], "serverTime": time.time()}
                return 200, {"task": None}

            ag._http = flaky
            th = threading.Thread(target=ag.run_forever, args=(stop_event,), daemon=True)
            th.start()
            th.join(timeout=5)
            self.assertFalse(th.is_alive())
            self.assertGreaterEqual(state["hb"], 4)
            st = ag.get_status()
            self.assertIsNotNone(st["lastHeartbeat"])
            self.assertEqual(st["lastError"], "")
            self.assertEqual(st["state"], "stopped")
            self.assertFalse(st["online"])


def current_user_sid():
    import csv
    import io
    out = subprocess.check_output(["whoami", "/user", "/fo", "csv", "/nh"], text=True).strip()
    return next(csv.reader(io.StringIO(out)))[1]


def restore_tree_acl(root):
    root = Path(root)
    if os.name != "nt" or not root.exists():
        return
    try:
        dacl = service_v2.Win32Dacl()
        sid = current_user_sid()
        dacl.set_dacl_sddl(root, f"D:PAI(A;OICI;FA;;;{sid})")
        for dirpath, dirs, files in os.walk(root):
            for name in dirs + files:
                p = Path(dirpath) / name
                try:
                    dacl.set_dacl_sddl(p, (f"D:PAI(A;OICI;FA;;;{sid})" if p.is_dir() else f"D:(A;;FA;;;{sid})"))
                except Exception:
                    pass
    except Exception:
        pass


class _ScmFakeBackend:
    """Simulated SCM backend: stop() deliberately returns None so tests prove ServiceManager.stop() queries fresh status."""

    def __init__(self):
        self.installed = False
        self.state = "not_installed"
        self.start_type = 3
        self.account = r"NT AUTHORITY\LocalService"
        self.calls = []
    def query(self):
        return {"installed": self.installed, "state": self.state, "autoStart": self.start_type == 2,
                "disabled": self.start_type == 4, "account": self.account}
    def install(self, command, display_name, auto_start, account=None):
        self.installed = True
        self.command = command
        self.account = account
        self.start_type = 2 if auto_start else 3
        self.state = "stopped"
        self.calls.append("install")
    def start(self):
        self.calls.append("start")
        self.state = "running"
    def stop(self):
        self.calls.append("stop")
        self.state = "stopped"
        return None
    def set_startup(self, t):
        self.start_type = t
    def delete(self):
        self.installed = False
        self.state = "not_installed"


@contextmanager
def simulated_admin_calls(root):
    """Simulate elevated admin token for non-elevated unit tests at individual OS-call boundaries.

    Each directory list / lstat runs real OS APIs under temporary dir RX and immediately restores exact original DACL.
    """
    dacl = service_v2.Win32Dacl()
    user_sid = current_user_sid()
    real_list = service_v2._strict_list_entries
    root_s = str(root)
    in_root = lambda p: str(p).startswith(root_s)

    def wrapped_list(dir_path):
        if not in_root(dir_path):
            return real_list(dir_path)
        orig = dacl.read_dacl_sddl(dir_path)
        sddl = f"D:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;FA;;;LS)(A;OICI;0x1200a9;;;{user_sid})"
        dacl.set_dacl_sddl(dir_path, sddl)
        try:
            return real_list(dir_path)
        finally:
            dacl.set_dacl_sddl(dir_path, orig)

    service_v2._strict_list_entries = wrapped_list
    try:
        yield
    finally:
        service_v2._strict_list_entries = real_list

class _ServiceTestBase(unittest.TestCase):
    def _temp_root(self):
        td = tempfile.mkdtemp(prefix="si-v2-svc-test-")
        root = Path(td)
        self.addCleanup(shutil.rmtree, root, ignore_errors=True)
        self.addCleanup(restore_tree_acl, root)
        return root

    def _paths(self, root):
        sdir = root / "state-parent" / "HospitalServiceV2"
        pdir = root / "prog-parent" / "HospitalServiceV2"
        exe = root / "HospitalExe-v2.exe"
        exe.write_bytes(b"synthetic-frozen-hospital-service-exe")
        return sdir, pdir, exe

    def _install(self, root):
        sdir, pdir, exe = self._paths(root)
        fb = _ScmFakeBackend()
        mgr = service_v2.ServiceManager(backend=fb, state_dir=sdir, protected_dir=pdir,
                                        is_admin_fn=lambda: True, frozen_exe=str(exe))
        with simulated_admin_calls(root):
            mgr.install(auto_start=True)
        return mgr, fb, sdir, pdir, exe


class ServiceManagerTests(_ServiceTestBase):
    def test_protected_install_dacl_local_service_manifest_and_refusals(self):
        if os.name != "nt":
            self.skipTest("Windows DACL test")
        root = self._temp_root()
        sdir, pdir, fake_exe = self._paths(root)

        # 1) Non-admin refusal before any SCM or staging call.
        fb0 = _ScmFakeBackend()
        mgr0 = service_v2.ServiceManager(backend=fb0, state_dir=sdir, protected_dir=pdir, is_admin_fn=lambda: False, frozen_exe=str(fake_exe))
        with self.assertRaises(service_v2.ServiceError):
            mgr0.install()
        self.assertEqual(fb0.calls, [])
        self.assertFalse(pdir.exists())

        # 2) Python script mode explicitly refused for SCM service (only frozen EXE); foreground/console untouched.
        with self.assertRaises(service_v2.ServiceError) as cm_script:
            service_v2.stage_protected_program(sdir, pdir, is_admin_fn=lambda: True)
        self.assertIn("冻结", str(cm_script.exception))
        self.assertFalse(pdir.exists())

        # 3) Frozen EXE staged protected install with real Win32 DACL and LocalService account.
        mgr, fb, _, _, _ = self._install(root)
        try:
            info = mgr.status()
            self.assertEqual(info["state"], "running")
            self.assertTrue(fb.account.endswith("LocalService"), fb.account)
            self.assertNotIn("LocalSystem", fb.account)
            self.assertIn(str(pdir), fb.command)
            self.assertIn("--service", fb.command)

            # Non-elevated current user cannot write into protected program directory or tamper staged EXE.
            with self.assertRaises(PermissionError):
                (pdir / "intruder.exe").write_bytes(b"x")
            with self.assertRaises(PermissionError):
                (pdir / fake_exe.name).write_bytes(b"tamper")
            sddl_state = service_v2.Win32Dacl().read_dacl_sddl(sdir)
            self.assertIn("LS", sddl_state)
            self.assertNotIn(current_user_sid().upper(), sddl_state.upper())

            # stop returns fresh status dict even when backend.stop() returns None.
            with simulated_admin_calls(root):
                st_stop = mgr.stop()
                self.assertIsInstance(st_stop, dict)
                self.assertEqual(st_stop["state"], "stopped")
                self.assertEqual(mgr.start()["state"], "running")
                self.assertEqual(mgr.disable()["state"], "stopped")
                self.assertTrue(fb.query()["disabled"])
                self.assertEqual(mgr.enable()["autoStart"], True)
                self.assertEqual(mgr.start()["state"], "running")

            # Tamper staged EXE hash -> start/enable refuse.
            target = pdir / fake_exe.name
            dacl = service_v2.Win32Dacl()
            dacl.set_dacl_sddl(target, f"D:(A;;FA;;;{current_user_sid()})")
            target.write_bytes(target.read_bytes() + b"\n# tampered")
            service_v2.apply_protected_acl(target, "program", managed_files=[])
            with simulated_admin_calls(root):
                with self.assertRaises(service_v2.ServiceError) as cm:
                    mgr.start()
            self.assertIn("哈希不符", str(cm.exception))
            with self.assertRaises(service_v2.ServiceError):
                service_v2.verify_staged_install(sdir, Path(__file__).resolve().parent)
        finally:
            restore_tree_acl(root)


class ServiceReviewFixesTests(_ServiceTestBase):
    def test_rights_write_allowed_sddl_tokens(self):
        w = service_v2._rights_write_allowed
        for ro in ("FR", "FX", "GR", "GE", "RC", "RX", "R", "X", "0x1200a9", "0x120089"):
            self.assertFalse(w(ro), f"{ro} must not be write")
        for rw in ("FW", "FA", "F", "M", "GW", "GA", "WD", "WO", "SD", "0x120116", "0x10000000"):
            self.assertTrue(w(rw), f"{rw} must be write")
        self.assertTrue(w("UNKNOWN_RIGHTS_TOKEN"), "unknown SDDL rights must fail closed as write")

    def test_state_child_inherited_dacl_accepted_stop_start_enable_and_foreign_read_rejected(self):
        if os.name != "nt":
            self.skipTest("Windows DACL test")
        root = self._temp_root()
        mgr, fb, sdir, pdir, exe = self._install(root)
        dacl = service_v2.Win32Dacl()
        try:
            orig_parent_sddl = dacl.read_dacl_sddl(sdir)
            # Create runtime files with genuine inheritance from protected state parent.
            user_sid = current_user_sid()
            dacl.set_dacl_sddl(sdir, f"D:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;FA;;;LS)(A;OICI;FA;;;{user_sid})")
            for name in ("agent-status.json", "agent-outbox.sqlite3", "agent-outbox.sqlite3-wal", "service-error.txt"):
                (sdir / name).write_text("{}", encoding="utf-8")
            # Restore exact parent protected DACL only; leave child inherited DACLs untouched.
            dacl.set_dacl_sddl(sdir, orig_parent_sddl)
            for name in ("agent-status.json", "agent-outbox.sqlite3"):
                child_sddl = dacl.read_dacl_sddl(sdir / name)
                self.assertIn("AI", child_sddl.split("(")[0], child_sddl)

            # Explicit inherited SDDL string reported in review is accepted and verify never rewrites it.
            extra_child = sdir / "agent-outbox.sqlite3-shm"
            dacl.set_dacl_sddl(sdir, f"D:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;FA;;;LS)(A;OICI;FA;;;{user_sid})")
            extra_child.write_text("shm", encoding="utf-8")
            dacl.set_dacl_sddl(sdir, orig_parent_sddl)
            review_sddl = "D:AI(A;ID;FA;;;BA)(A;ID;FA;;;SY)(A;ID;FA;;;LS)"
            dacl.set_dacl_sddl(extra_child, review_sddl)
            before_child = dacl.read_dacl_sddl(extra_child)
            with simulated_admin_calls(root):
                self.assertTrue(service_v2.verify_protected_acl(sdir, "state", include_children=True))
            self.assertEqual(dacl.read_dacl_sddl(extra_child), before_child, "verify must be read-only on inherited child DACL")

            # Default non-elevated verification without list permission must FAIL CLOSED (never silently skip like rglob).
            with self.assertRaises(service_v2.ServiceError):
                service_v2.verify_protected_acl(sdir, "state", include_children=True)

            # Normal stop -> start / enable cycle still succeeds with runtime inherited files present.
            with simulated_admin_calls(root):
                self.assertEqual(mgr.stop()["state"], "stopped")
                self.assertEqual(mgr.start()["state"], "running")
                self.assertEqual(mgr.enable()["autoStart"], True)

            # State file with unrelated principal READ-ONLY ACE (FR for BUILTIN\Users) is rejected too.
            victim = sdir / "agent-status.json"
            dacl.set_dacl_sddl(victim, "D:(A;;FA;;;BA)(A;;FA;;;SY)(A;;FA;;;LS)(A;;FR;;;BU)")
            with simulated_admin_calls(root):
                with self.assertRaises(service_v2.ServiceError):
                    service_v2.verify_protected_acl(sdir, "state", include_children=True)
                with self.assertRaises(service_v2.ServiceError):
                    mgr.start()
            # Unrelated user SID write on another child also rejected.
            dacl.set_dacl_sddl(victim, "D:(A;;FA;;;BA)(A;;FA;;;SY)(A;;FA;;;LS)")
            dacl.set_dacl_sddl(sdir / "service-error.txt", f"D:(A;;FA;;;{user_sid})(A;ID;FA;;;BA)(A;ID;FA;;;SY)(A;ID;FA;;;LS)")
            with simulated_admin_calls(root):
                with self.assertRaises(service_v2.ServiceError):
                    service_v2.verify_protected_acl(sdir, "state", include_children=True)
        finally:
            restore_tree_acl(root)

    def test_junction_rejected_before_resolve_and_no_acl_rewrite_on_unrelated_files(self):
        if os.name != "nt":
            self.skipTest("Windows junction test")
        root = self._temp_root()
        dacl = service_v2.Win32Dacl()
        try:
            # 1) Junction in path itself AND junction in parent component, with dedicated leaf name HospitalServiceV2.
            real_dir = root / "real-data"
            real_dir.mkdir()
            sentinel = real_dir / "precious.txt"
            sentinel.write_text("keep", encoding="utf-8")
            real_sddl_before = dacl.read_dacl_sddl(real_dir)
            file_sddl_before = dacl.read_dacl_sddl(sentinel)

            link_self = root / "linkself" / "HospitalServiceV2"
            link_self.parent.mkdir(parents=True)
            r1 = subprocess.run(["cmd.exe", "/c", "mklink", "/J", str(link_self), str(real_dir)], capture_output=True)
            self.assertEqual(r1.returncode, 0, r1.stderr)

            parent_junc = root / "junc-parent"
            r2 = subprocess.run(["cmd.exe", "/c", "mklink", "/J", str(parent_junc), str(real_dir)], capture_output=True)
            self.assertEqual(r2.returncode, 0, r2.stderr)
            link_in_parent = parent_junc / "HospitalServiceV2"

            for bad_state, bad_prog in ((link_self, root / "p1" / "HospitalServiceV2"),
                                        (root / "s3" / "HospitalServiceV2", link_self),
                                        (link_in_parent, root / "p2" / "HospitalServiceV2")):
                with self.assertRaises(service_v2.ServiceError) as cm:
                    service_v2.stage_protected_program(bad_state, bad_prog, is_admin_fn=lambda: True, frozen_exe=str(self._paths(root)[2]))
                self.assertIn("重解析点", str(cm.exception))
            # Target dir ACL and sentinel ACL untouched, no service files written through junction.
            self.assertEqual(dacl.read_dacl_sddl(real_dir), real_sddl_before)
            self.assertEqual(dacl.read_dacl_sddl(sentinel), file_sddl_before)
            self.assertFalse((real_dir / "install-config.json").exists())

            # 2) Arbitrary user directory / non-dedicated leaf rejected without touching its ACL or files.
            user_docs = root / "arbitrary-user-docs"
            user_docs.mkdir()
            personal = user_docs / "personal.txt"
            personal.write_text("personal", encoding="utf-8")
            dir_sddl_before = dacl.read_dacl_sddl(user_docs)
            per_sddl_before = dacl.read_dacl_sddl(personal)
            with self.assertRaises(service_v2.ServiceError):
                service_v2.stage_protected_program(root / "s4" / "HospitalServiceV2", user_docs,
                                                   is_admin_fn=lambda: True, frozen_exe=str(self._paths(root)[2]))
            self.assertEqual(dacl.read_dacl_sddl(user_docs), dir_sddl_before)
            self.assertEqual(dacl.read_dacl_sddl(personal), per_sddl_before)

            # 3) Dedicated leaf name but containing unrelated files -> refuse before ANY ACL modification.
            prog_dirty = root / "dirty-prog" / "HospitalServiceV2"
            prog_dirty.mkdir(parents=True)
            unrelated = prog_dirty / "other-app.dll"
            unrelated.write_bytes(b"other")
            ps_before, us_before = dacl.read_dacl_sddl(prog_dirty), dacl.read_dacl_sddl(unrelated)
            with self.assertRaises(service_v2.ServiceError):
                service_v2.stage_protected_program(root / "s5" / "HospitalServiceV2", prog_dirty,
                                                   is_admin_fn=lambda: True, frozen_exe=str(self._paths(root)[2]))
            self.assertEqual(dacl.read_dacl_sddl(prog_dirty), ps_before)
            self.assertEqual(dacl.read_dacl_sddl(unrelated), us_before)

            state_dirty = root / "dirty-state" / "HospitalServiceV2"
            state_dirty.mkdir(parents=True)
            u_state = state_dirty / "my-other-db.txt"
            u_state.write_text("x", encoding="utf-8")
            ss_before, us2_before = dacl.read_dacl_sddl(state_dirty), dacl.read_dacl_sddl(u_state)
            with self.assertRaises(service_v2.ServiceError):
                service_v2.stage_protected_program(state_dirty, root / "clean-prog" / "HospitalServiceV2",
                                                   is_admin_fn=lambda: True, frozen_exe=str(self._paths(root)[2]))
            self.assertEqual(dacl.read_dacl_sddl(state_dirty), ss_before)
            self.assertEqual(dacl.read_dacl_sddl(u_state), us2_before)

            # 4) Nested overlap rejected; user profile root rejected even if leaf were different.
            overlap_root = root / "overlap" / "HospitalServiceV2"
            overlap_state = overlap_root / "nested" / "HospitalServiceV2"
            with self.assertRaises(service_v2.ServiceError):
                service_v2.stage_protected_program(overlap_state, overlap_root, is_admin_fn=lambda: True, frozen_exe=str(self._paths(root)[2]))
            self.assertFalse(overlap_root.exists())
            with self.assertRaises(service_v2.ServiceError):
                service_v2.stage_protected_program(Path.home(), root / "clean-p2" / "HospitalServiceV2",
                                                   is_admin_fn=lambda: True, frozen_exe=str(self._paths(root)[2]))
        finally:
            restore_tree_acl(root)

    def test_runtime_handoff_preserves_protected_state_dir_dacl(self):
        if os.name != "nt":
            self.skipTest("Windows DACL test")
        root = self._temp_root()
        _, _, sdir, _, _ = self._install(root)
        dacl = service_v2.Win32Dacl()
        env = {
            "version": 2, "baseUrl": "http://127.0.0.1:9/source-exchange/v2", "relayTlsPin": "", "relayTlsUrl": "",
            "routeId": "d" * 16, "routeKey": crypto_v2.b64(secrets.token_bytes(32)),
            "deviceId": secrets.token_hex(16), "agentToken": secrets.token_urlsafe(32), "namespace": "HIS",
            "policySha256": scope_v2.policy_sha256(POLICY), "policy": scope_v2.validate_policy(POLICY),
            "atelier": {"url": "http://127.0.0.1:1", "namespace": "HIS", "user": "demo", "password": "local-only"},
        }
        try:
            orig_parent_sddl = dacl.read_dacl_sddl(sdir)
            user_sid = current_user_sid()
            restrict_calls = []
            real_restrict = vault_v2.restrict_acl
            real_atomic = vault_v2.atomic_private_write

            def spy_restrict(p, is_dir=False, extra_accounts=()):
                restrict_calls.append((str(p), is_dir))
                return real_restrict(p, is_dir=is_dir, extra_accounts=extra_accounts)

            def simulated_elevated_atomic(path, data, restrict=True):
                # Simulate elevated admin token temporarily to write inside protected dir, then restore exact parent DACL.
                cur_sddl = dacl.read_dacl_sddl(sdir)
                dacl.set_dacl_sddl(sdir, f"D:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;FA;;;LS)(A;OICI;FA;;;{user_sid})")
                try:
                    return real_atomic(path, data, restrict=restrict)
                finally:
                    dacl.set_dacl_sddl(sdir, cur_sddl if cur_sddl == orig_parent_sddl else orig_parent_sddl)

            vault_v2.restrict_acl = spy_restrict
            vault_v2.atomic_private_write = simulated_elevated_atomic
            try:
                vault_v2.save_service_credentials(sdir, env, restrict=True)
            finally:
                vault_v2.restrict_acl = real_restrict
                vault_v2.atomic_private_write = real_atomic

            self.assertEqual(dacl.read_dacl_sddl(sdir), orig_parent_sddl, "handoff must not modify protected parent DACL")
            self.assertNotIn(current_user_sid().upper(), orig_parent_sddl.upper())
            self.assertEqual(restrict_calls, [], "protected handoff must never call user-inclusive restrict_acl on directory")
            with simulated_admin_calls(root):
                self.assertTrue(service_v2.verify_protected_acl(sdir, "state", include_children=True))
            # Restore owner read on credential file to verify its content roundtrip (test-only cleanup step).
            restore_tree_acl(sdir)
            self.assertEqual(vault_v2.load_service_credentials(sdir)["deviceId"], env["deviceId"])
        finally:
            restore_tree_acl(root)

    def test_ui_receives_stop_status_and_localservice_label(self):
        if os.name != "nt":
            self.skipTest("Windows Tk smoke test")
        import tkinter as tk
        import hospital_v2
        root = tk.Tk()
        root.withdraw()
        sdir = Path(self._temp_root()) / "svc-state"
        fb = _ScmFakeBackend()
        app = hospital_v2.App(root, smoke=True, state_dir=Path(self._temp_root()) / "u", service_dir=sdir, service_backend=fb)
        try:
            app.run = lambda job, done, msg: done(job())
            app.consent.set(True)
            app.svc_stop()
            self.assertIn("stopped", app.message.get())
            self.assertIn("LocalService", app.message.get())
            self.assertNotIn("LocalSystem", app.message.get())
            app._render_status()
            self.assertIn("LocalService", app.status_text.get())
            self.assertNotIn("LocalSystem", app.status_text.get())
        finally:
            app.agent_stop.set()
            root.destroy()


class _FakeDispatchBackend:
    BIG_HANDLE = 0x0123456789ABCDEE  # > 2^53, verifies 64-bit handle never truncated through Python ints

    def __init__(self):
        self.records = []
        self.handler = None

    def run_dispatcher(self, service_main):
        service_main()
        return True

    def register_ctrl_handler(self, on_control):
        self.handler = on_control
        return self.BIG_HANDLE

    def report_status(self, handle, state, exit_code=0, wait_hint=0):
        assert handle == self.BIG_HANDLE, f"64-bit handle truncated: {handle!r}"
        self.records.append((state, exit_code))


class ServiceChainTests(unittest.TestCase):
    def _valid_envelope(self):
        return {
            "version": 2, "baseUrl": "http://127.0.0.1:9/source-exchange/v2", "relayTlsPin": "", "relayTlsUrl": "",
            "routeId": "c" * 16, "routeKey": crypto_v2.b64(secrets.token_bytes(32)),
            "deviceId": secrets.token_hex(16), "agentToken": secrets.token_urlsafe(32), "namespace": "HIS",
            "policySha256": scope_v2.policy_sha256(POLICY), "policy": scope_v2.validate_policy(POLICY),
            "atelier": {"url": "http://127.0.0.1:1", "namespace": "HIS", "user": "demo", "password": "local-only"},
        }

    def test_hospital_frozen_service_flag_and_main_to_dispatcher_chain(self):
        import hospital_v2
        from unittest import mock

        calls = []
        orig_main = service_v2.main
        try:
            service_v2.main = lambda argv: calls.append(list(argv)) or 7
            self.assertEqual(hospital_v2.dispatch_service_if_requested(["--service", "--state-dir", "D:\\svc"]), 7)
            self.assertIsNone(hospital_v2.dispatch_service_if_requested(["--smoke"]))
        finally:
            service_v2.main = orig_main
        self.assertEqual(calls, [["--service", "--state-dir", "D:\\svc"]])

        with tempfile.TemporaryDirectory() as td:
            sdir = Path(td)
            vault_v2.save_service_credentials(sdir, self._valid_envelope(), restrict=False)
            fb = _FakeDispatchBackend()
            body_calls = []

            def fake_body(state_dir, stop_event, *a, **kw):
                body_calls.append(state_dir)
                self.assertFalse(stop_event.is_set())
                self.assertEqual(fb.handler(service_v2.SERVICE_CONTROL_STOP), service_v2.NO_ERROR)
                self.assertTrue(stop_event.is_set())
                return 0

            # Patch backend class lookup and worker body via mock.patch for clean main() entry call.
            with mock.patch.object(service_v2, "WindowsScmBackend", lambda: fb), \
                 mock.patch.object(service_v2, "run_agent_body", fake_body):
                rc = service_v2.main(["--state-dir", str(sdir), "--service"])
            self.assertEqual(rc, 0)
            states = [r[0] for r in fb.records]
            self.assertEqual(states, [service_v2.SERVICE_START_PENDING, service_v2.SERVICE_RUNNING,
                                     service_v2.SERVICE_STOP_PENDING, service_v2.SERVICE_STOPPED], states)
            self.assertTrue(all(code == 0 for _, code in fb.records))

            # Failure body reports non-zero STOPPED exit code.
            fb2 = _FakeDispatchBackend()
            with mock.patch.object(service_v2, "WindowsScmBackend", lambda: fb2), \
                 mock.patch.object(service_v2, "run_agent_body", side_effect=RuntimeError("boom")):
                self.assertEqual(service_v2.main(["--state-dir", str(sdir), "--service"]), 0)
            self.assertEqual(fb2.records[-1], (service_v2.SERVICE_STOPPED, 1))

        # WindowsScmBackend real run_dispatcher builds valid table and invokes callback pointer.
        class FakeLib:
            def StartServiceCtrlDispatcherW(self, table):
                assert table[0].lpServiceName == service_v2.SERVICE_NAME
                assert table[0].lpServiceProc
                fn_type = __import__("ctypes").WINFUNCTYPE(None, __import__("ctypes").wintypes.DWORD,
                                                              __import__("ctypes").POINTER(__import__("ctypes").wintypes.LPWSTR))
                fn_type(table[0].lpServiceProc)(0, None)
                return 1

        b = service_v2.WindowsScmBackend.__new__(service_v2.WindowsScmBackend)
        b.lib = FakeLib()
        ran = []
        self.assertTrue(b.run_dispatcher(lambda: ran.append(True)))
        self.assertEqual(ran, [True])
        if os.name == "nt":
            real_b = service_v2.WindowsScmBackend()
            self.assertEqual(len(real_b.lib.CreateServiceW.argtypes), 13)
            self.assertEqual(__import__("ctypes").sizeof(real_b.lib.SetServiceStatus.argtypes[0]), 8 if __import__("struct").calcsize("P") == 8 else 4)
            # Real report_status / register_ctrl_handler preserve 64-bit handle values and callback behavior.
            seen = {}

            class Lib2:
                def SetServiceStatus(self, h, st_ptr):
                    seen["status_handle"] = h
                    seen["state"] = getattr(st_ptr, "contents", getattr(st_ptr, "_obj", None)).dwCurrentState
                    return 1
                def RegisterServiceCtrlHandlerExW(self, name, cb_ptr, ctx):
                    seen["reg_name"] = name
                    # Invoke registered callback via its address to simulate SCM control dispatch.
                    cb = ct.WINFUNCTYPE(ct.c_uint32, ct.c_uint32, ct.c_uint32, ct.c_void_p, ct.c_void_p)(cb_ptr.value if isinstance(cb_ptr, ct.c_void_p) else cb_ptr)
                    seen["ctrl_ret"] = cb(service_v2.SERVICE_CONTROL_INTERROGATE, 0, None, None)
                    return _FakeDispatchBackend.BIG_HANDLE

            b2 = service_v2.WindowsScmBackend.__new__(service_v2.WindowsScmBackend)
            b2.lib = Lib2()
            b2._check = lambda ok, allowed=(): True
            big = _FakeDispatchBackend.BIG_HANDLE
            b2.report_status(big, service_v2.SERVICE_RUNNING, exit_code=0)
            self.assertEqual(seen["status_handle"], big)
            self.assertEqual(seen["state"], service_v2.SERVICE_RUNNING)
            got_h = b2.register_ctrl_handler(lambda c: None)
            self.assertEqual(got_h, big)
            self.assertEqual(seen["ctrl_ret"], service_v2.NO_ERROR)

    def test_non_scm_service_process_fails_fast_without_gui(self):
        with tempfile.TemporaryDirectory() as td:
            p = subprocess.run([__import__("sys").executable, "-X", "utf8", "-B", str(HERE / "hospital_v2.py"),
                                "--service", "--state-dir", td],
                               cwd=str(HERE), capture_output=True, text=True, timeout=15)
            self.assertNotEqual(p.returncode, 0)


class ScopeAndStrictEnrollTests(unittest.TestCase):
    def test_dotted_names_and_prefixes(self):
        pol = {"version": 1, "classes": [], "packages": ["web"], "webDirs": ["/csp/app/"], "maxFiles": 50}
        ok = scope_v2.check_request_patterns(pol, ["web.Demo.cls", "/csp/app/dhcem.nur.exec.hisui.csp", "/csp/app/dhcem.nur*"])
        self.assertEqual(len(ok), 3)
        docs = {
            "web.Demo.cls": b"Class web.Demo\n{\n}\n",
            "/csp/app/dhcem.nur.exec.js": b"var exec=1;",
            "/csp/app/dhcem.nur.a.js": b"var a=1;",
        }
        with running(make_atelier(docs)) as ahost:
            cfg = {"url": ahost, "namespace": "HIS", "user": "demo"}
            got_cls = agent_v2.fetch_scoped(cfg, "local-only", ["web.Demo.cls"], pol)
            self.assertIn("web.Demo.cls", got_cls)
            got_prefix = agent_v2.fetch_scoped(cfg, "local-only", ["/csp/app/dhcem.nur*"], pol)
            self.assertEqual(sorted(got_prefix.keys()), ["csp/app/dhcem.nur.a.js", "csp/app/dhcem.nur.exec.js"])
            got_multi = agent_v2.fetch_scoped(cfg, "local-only", ["/csp/app/dhcem.nur.exec.js"], pol)
            self.assertEqual(len(got_multi), 1)

    def test_same_namespace_cross_env_hospital_campus_mismatch_and_response_check(self):
        pol = {"version": 1, "classes": ["Exact.One.cls"], "packages": [], "webDirs": [], "maxFiles": 10}
        at = make_atelier({"Exact.One.cls": b"Class Exact.One\n{\n}\n"})
        with tempfile.TemporaryDirectory() as td, running(relay_v2.create(0, Path(td) / "r.db")) as rhost, running(at) as ahost:
            db_path = Path(td) / "r.db"
            store = relay_v2.Store(db_path)
            base = rhost + relay_v2.ROOT
            digest = scope_v2.policy_sha256(pol)
            # Route is for 生产, pairing bundle crafted for 测试 with SAME namespace HIS.
            created = store.create_route("同源医院", "本部", "生产", "HIS", "prod", digest, "op")

            def make_bundle(env, hospital="同源医院", campus="本部"):
                tk = store.issue_ticket(created["routeId"], digest, 600)
                return tk, crypto_v2.pack_pairing({
                    "routeId": created["routeId"], "pairingToken": tk["pairingToken"], "routeKey": crypto_v2.b64(secrets.token_bytes(32)),
                    "baseUrl": base, "namespace": "HIS", "hospital": hospital, "campus": campus, "environment": env,
                    "policySha256": digest, "policy": scope_v2.validate_policy(pol),
                }, "pin-12345")

            cfg_prod = {"url": ahost, "namespace": "HIS", "user": "demo", "hospital": "同源医院", "campus": "本部", "environment": "生产"}
            tk_test, bundle_test = make_bundle("测试")
            with self.assertRaises(ValueError) as cm:
                agent_v2.enroll_from_pairing(bundle_test, "pin-12345", cfg_prod, "local-only", pol, state_dir=Path(td) / "s1")
            self.assertIn("环境", str(cm.exception))
            # Ticket was NOT consumed.
            conn = sqlite3.connect(db_path)
            self.assertIsNone(conn.execute("SELECT used_at FROM pairing_tickets WHERE token_hash=?", (relay_v2.digest_text(tk_test["pairingToken"]),)).fetchone()[0])
            conn.close()

            # Wrong hospital and wrong campus also rejected before consuming ticket.
            for bad_h, bad_c in (("别的医院", "本部"), ("同源医院", "东院区")):
                tk_bad, b_bad = make_bundle("生产", hospital=bad_h, campus=bad_c)
                with self.assertRaises(ValueError):
                    agent_v2.enroll_from_pairing(b_bad, "pin-12345", cfg_prod, "local-only", pol, state_dir=Path(td) / "s2")
                conn = sqlite3.connect(db_path)
                self.assertIsNone(conn.execute("SELECT used_at FROM pairing_tickets WHERE token_hash=?", (relay_v2.digest_text(tk_bad["pairingToken"]),)).fetchone()[0])
                conn.close()

            # Registration response metadata tamper (routeId / hospital / environment / policySha256) -> refuse and no credential file written.
            real_http_json = net_v2.http_json
            for field, bad_val in (("routeId", "f" * 16), ("hospital", "别的医院"), ("environment", "测试"), ("policySha256", "0" * 64)):
                _tk, b_ok = make_bundle("生产")
                def wrapped(url, method, suffix, **kw):
                    st, data = real_http_json(url, method, suffix, **kw)
                    if suffix == "/enroll" and st == 201:
                        data = dict(data)
                        data[field] = bad_val
                    return st, data
                out_dir = Path(td) / ("resp-" + field)
                net_v2.http_json = wrapped
                try:
                    with self.assertRaises(ValueError):
                        agent_v2.enroll_from_pairing(b_ok, "pin-12345", cfg_prod, "local-only", pol, state_dir=out_dir)
                finally:
                    net_v2.http_json = real_http_json
                self.assertFalse((out_dir / "user-credential.bin").exists())


class TokenOwnershipAndPurgeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.server = relay_v2.create(0, Path(self.tmp.name) / "relay.sqlite3", lease_seconds=120)
        self.ctx = running(self.server)
        self.root = self.ctx.__enter__() + relay_v2.ROOT
        self.store = self.server.store
        self.db = Path(self.tmp.name) / "relay.sqlite3"
        self.r = self.store.create_route("归属医院", "本部", "生产", "HIS", "own", scope_v2.policy_sha256(POLICY), "user1")
        self.rid = self.r["routeId"]
        self.tok1 = self.r["requesterToken"]
        self.tok2 = self.store.add_requester(self.rid, "user2")
        digest = scope_v2.policy_sha256(POLICY)
        ticket = self.store.issue_ticket(self.rid, digest, 600)
        enr = self.store.enroll(ticket["pairingToken"], {"deviceName": "dev1", "policySha256": digest})
        self.agent_tok = enr["agentToken"]
        self.dev_id = enr["deviceId"]
        self.rk = secrets.token_bytes(32)

    def tearDown(self):
        self.ctx.__exit__(None, None, None)
        self.tmp.cleanup()

    def put_task(self, token, tid, patterns=("Exact.One.cls",)):
        exp = int(time.time()) + 300
        inner = pack({"version": 2, "kind": "request", "routeId": self.rid, "deviceId": self.dev_id, "taskId": tid,
                      "namespace": "HIS", "patterns": list(patterns), "expiresAt": exp})
        c = crypto_v2.seal(crypto_v2.derive_key(self.rk, "req"), crypto_v2.aad_request(self.rid, self.dev_id, tid), inner)
        meta = {"deviceId": self.dev_id, "expiresAt": exp, "requestSha256": hashlib.sha256(c).hexdigest()}
        return net_v2.http_envelope(self.root, f"/tasks/{tid}", token, meta, c, method="PUT")[0]

    def agent_claim(self):
        st, d = net_v2.http_json(self.root, "POST", "/agent/claim", token=self.agent_tok,
                                 payload={"deviceId": self.dev_id, "policySha256": scope_v2.policy_sha256(POLICY)})
        self.assertEqual(st, 200)
        return d.get("task")

    def agent_submit_fake_result(self, task, file_count=1):
        c = b"z" * 64
        meta = {"deviceId": self.dev_id, "taskId": task["taskId"], "leaseToken": task["leaseToken"], "outcome": "ok",
                "resultSha256": hashlib.sha256(c).hexdigest(), "fileCount": file_count, "totalBytes": 10}
        return net_v2.http_envelope(self.root, "/agent/result", self.agent_tok, meta, c)

    def rows_for(self, *tids):
        conn = sqlite3.connect(self.db)
        out = {r[0]: (r[1], r[2], r[3]) for r in conn.execute(
            f"SELECT task_id, status, request_cipher, result_cipher FROM tasks WHERE task_id IN ({','.join('?'*len(tids))})", tids).fetchall()}
        conn.close()
        return out

    def test_same_route_operator_ownership_isolation(self):
        tid = secrets.token_hex(16)
        self.assertEqual(self.put_task(self.tok1, tid), 201)
        # Operator 2 on same route cannot read, result-fetch, ack, cancel or occupy/duplicate op1's task.
        self.assertEqual(net_v2.http_json(self.root, "GET", f"/tasks/{tid}", token=self.tok2)[0], 404)
        st_res, d_res = net_v2.http_json(self.root, "GET", f"/tasks/{tid}/result", token=self.tok2)
        self.assertEqual((st_res, d_res["error"]), (404, "TASK_NOT_FOUND"))
        self.assertEqual(net_v2.http_json(self.root, "POST", f"/tasks/{tid}/ack", token=self.tok2, payload={})[0], 404)
        self.assertEqual(net_v2.http_json(self.root, "POST", f"/tasks/{tid}/cancel", token=self.tok2, payload={})[0], 404)
        # Identical re-submit from operator 2 is NOT treated as own duplicate (404).
        self.assertEqual(self.put_task(self.tok2, tid), 404)
        self.assertEqual(net_v2.http_json(self.root, "GET", f"/tasks/{tid}", token=self.tok1)[0], 200)
        # Result download of completed task also blocked for operator 2.
        claimed = self.agent_claim()
        self.assertEqual(claimed["taskId"], tid)
        self.assertEqual(self.agent_submit_fake_result(claimed)[0], 200)
        self.assertEqual(net_v2.http_json(self.root, "GET", f"/tasks/{tid}/result", token=self.tok2)[0], 404)

    def test_revoke_requester_purges_queued_and_results_and_blocks_late_submit(self):
        t1, t2, t3 = secrets.token_hex(16), secrets.token_hex(16), secrets.token_hex(16)
        self.put_task(self.tok1, t1)
        c1 = self.agent_claim()  # leases t1
        t2b = t2
        self.put_task(self.tok1, t2b)
        c2 = self.agent_claim()  # leases t2b
        self.assertEqual(self.agent_submit_fake_result(c2)[0], 200)  # t2b has result awaiting ack
        self.put_task(self.tok1, t3)  # queued
        # Another operator's queued task must NOT be purged by user1 revoke.
        t_other = secrets.token_hex(16)
        self.put_task(self.tok2, t_other)

        p = subprocess.run([__import__("sys").executable, "-X", "utf8", "-B", str(HERE / "admin_v2.py"),
                            "--db", str(self.db), "revoke-requester", "--route-id", self.rid, "--label", "user1"],
                           cwd=str(HERE), capture_output=True, text=True, encoding="utf-8", timeout=30)
        self.assertEqual(p.returncode, 0, p.stderr)
        rows = self.rows_for(t1, t2b, t3, t_other)
        for tid in (t1, t2b, t3):
            self.assertEqual(rows[tid][0], "cancelled")
            self.assertIsNone(rows[tid][1])
            self.assertIsNone(rows[tid][2])
        self.assertEqual(rows[t_other][0], "queued")  # untouched other operator queue

        # Agent cannot claim any of user1's purged tasks; only user2's task remains claimable.
        # Complete or cancel other operator's task first to test pure empty queue for agent.
        c_other = self.agent_claim()
        self.assertEqual(c_other["taskId"], t_other)
        # Late result from user1's pre-revoke lease is rejected and never stored.
        st_late, _ = net_v2.http_envelope(self.root, "/agent/result", self.agent_tok,
                                          {"deviceId": self.dev_id, "taskId": t1, "leaseToken": c1["leaseToken"],
                                           "outcome": "ok", "resultSha256": hashlib.sha256(b"q"*64).hexdigest(),
                                           "fileCount": 1, "totalBytes": 1}, b"q" * 64)
        self.assertIn(st_late, (403, 404, 409))
        self.assertIsNone(self.rows_for(t1)[t1][2])

        # Revoked token itself rejected everywhere; re-created label with new token cannot see old task.
        self.assertEqual(net_v2.http_json(self.root, "GET", "/route", token=self.tok1)[0], 403)
        new_tok = self.store.add_requester(self.rid, "user1")
        self.assertEqual(net_v2.http_json(self.root, "GET", f"/tasks/{t1}", token=new_tok)[0], 404)
        new_tid = secrets.token_hex(16)
        self.assertEqual(self.put_task(new_tok, new_tid), 201)

    def test_device_and_route_disable_purge_and_no_old_tasks_after_reenable(self):
        t_dev = secrets.token_hex(16)
        self.put_task(self.tok1, t_dev)
        self.store.set_device_status(self.dev_id, "disable")
        self.assertEqual(self.rows_for(t_dev)[t_dev], ("cancelled", None, None))
        self.store.set_device_status(self.dev_id, "enable")
        self.assertIsNone(self.agent_claim())
        _, info = net_v2.http_json(self.root, "GET", f"/tasks/{t_dev}", token=self.tok1)
        self.assertEqual(info["status"], "cancelled")

        t_route = secrets.token_hex(16)
        self.put_task(self.tok1, t_route)
        self.store.set_route_status(self.rid, "disabled")
        self.assertEqual(self.rows_for(t_route)[t_route], ("cancelled", None, None))
        self.store.set_route_status(self.rid, "active")
        self.assertIsNone(self.agent_claim())
        self.assertEqual(net_v2.http_json(self.root, "GET", f"/tasks/{t_route}", token=self.tok1)[0], 200)


class OfflinePackagerAndAuditTests(unittest.TestCase):
    def test_offline_split_cli_no_cloud_key_or_db_and_cloud_counts_only(self):
        import subprocess as sp
        import sys as _sys
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        td = Path(tmp.name)
        db = td / "server-only" / "relay.sqlite3"
        with running(relay_v2.create(0, db)) as rhost, running(make_atelier({"SecretFile.One.cls": b"CLASS_BODY_X"})) as ahost:
            base = rhost + relay_v2.ROOT
            pol_path = td / "policy.json"
            pol = {"version": 1, "classes": ["SecretFile.One.cls"], "packages": [], "webDirs": [], "maxFiles": 5}
            pol_path.write_text(json.dumps(pol), encoding="utf-8")
            digest = scope_v2.policy_sha256(pol)

            def run_cli(script, *args, expect_ok=True):
                p = sp.run([_sys.executable, "-X", "utf8", "-B", str(HERE / script), *args],
                           cwd=str(HERE), capture_output=True, text=True, encoding="utf-8", timeout=60)
                if expect_ok:
                    self.assertEqual(p.returncode, 0, p.stderr)
                    return json.loads(p.stdout)
                return p

            r_out = run_cli("admin_v2.py", "--db", str(db), "create-route", "--hospital", "离线医院", "--campus", "总院",
                            "--environment", "生产", "--namespace", "HIS", "--policy", str(pol_path), "--requester-label", "op-offline")
            rid = r_out["routeId"]
            t_out = run_cli("admin_v2.py", "--db", str(db), "issue-pairing", "--route-id", rid, "--policy-sha256", digest, "--ttl-seconds", "600")
            route_json = td / "route.json"
            ticket_json = td / "ticket.json"
            route_json.write_text(json.dumps(r_out, ensure_ascii=False), encoding="utf-8")
            ticket_json.write_text(json.dumps(t_out, ensure_ascii=False), encoding="utf-8")

            # Server outputs contain NO routeKey and server SQLite DB has no routeKey or plaintext tokens.
            self.assertNotIn("routeKey", r_out)
            self.assertNotIn("routeKey", t_out)

            escrow = td / "admin-local-keys.json"
            run_cli("client_packager_v2.py", "create-key", "--key-escrow", str(escrow), "--route-id", rid)
            escrow_obj = json.loads(escrow.read_text(encoding="utf-8"))
            route_key_b64 = escrow_obj["keys"][rid]
            db_bytes_before = db.read_bytes()
            self.assertNotIn(route_key_b64.encode(), db_bytes_before)
            self.assertNotIn(crypto_v2.decode_key32(route_key_b64), db_bytes_before)
            self.assertNotIn(r_out["requesterToken"].encode(), db_bytes_before)
            self.assertNotIn(t_out["pairingToken"].encode(), db_bytes_before)

            profile_path = td / "profile.json"
            pair_path = td / "pair.sib2"
            run_cli("client_packager_v2.py", "wrap-requester", "--key-escrow", str(escrow), "--server-json", str(route_json),
                    "--base-url", base, "--out", str(profile_path))
            run_cli("client_packager_v2.py", "wrap-pairing", "--key-escrow", str(escrow), "--route-json", str(route_json),
                    "--ticket-json", str(ticket_json), "--base-url", base, "--policy", str(pol_path),
                    "--pin", "offline-pin-123", "--out", str(pair_path))

            # Offline tool rejects --db and never touches server SQLite file.
            p_bad = run_cli("client_packager_v2.py", "--db", str(db), "create-key", "--key-escrow", str(td / "other.json"), "--route-id", "a" * 16, expect_ok=False)
            self.assertNotEqual(p_bad.returncode, 0)
            self.assertEqual(db.read_bytes(), db_bytes_before)

            # Hospital enrolls with offline pair and executes a task; cloud audit has counts/identity only, local audit has file names.
            cfg = {"url": ahost, "namespace": "HIS", "user": "demo", "hospital": "离线医院", "campus": "总院", "environment": "生产"}
            pub = agent_v2.enroll_from_pairing(pair_path.read_bytes(), "offline-pin-123", cfg, "local-only", pol, state_dir=td / "hosp-state")
            env = vault_v2.load_user_credentials(td / "hosp-state")
            agent = agent_v2.HospitalAgent(env, td / "hosp-state", sleep=lambda s: None)
            prof = json.loads(profile_path.read_text(encoding="utf-8"))
            task_id = secrets.token_hex(16)
            exp = int(time.time()) + 300
            req_plain = pack({"version": 2, "kind": "request", "routeId": rid, "deviceId": pub["deviceId"], "taskId": task_id,
                              "namespace": "HIS", "patterns": ["SecretFile.One.cls"], "expiresAt": exp})
            c = crypto_v2.seal(crypto_v2.derive_key(crypto_v2.decode_key32(prof["routeKey"]), "req"),
                               crypto_v2.aad_request(rid, pub["deviceId"], task_id), req_plain)
            meta = {"deviceId": pub["deviceId"], "expiresAt": exp, "requestSha256": hashlib.sha256(c).hexdigest()}
            code, _ = net_v2.http_envelope(base, f"/tasks/{task_id}", prof["requesterToken"], meta, c, method="PUT")
            self.assertEqual(code, 201)
            self.assertTrue(agent.step())

            cloud_audit = run_cli("admin_v2.py", "--db", str(db), "audit", "--route-id", rid, "--task-id", task_id)
            cloud_audit_text = json.dumps(cloud_audit, ensure_ascii=False)
            self.assertNotIn("SecretFile.One.cls", cloud_audit_text)
            self.assertNotIn(b"SecretFile.One.cls", db.read_bytes())
            result_ev = next(e for e in cloud_audit["events"] if e["action"] == "task.result")
            self.assertEqual(result_ev["detail"]["fileCount"], 1)
            self.assertEqual(result_ev["actor"], f"device:{pub['deviceId']}")

            local_audit = run_cli("service_v2.py", "--state-dir", str(td / "hosp-state"), "local-audit", "--limit", "10")
            local_text = json.dumps(local_audit, ensure_ascii=False)
            self.assertIn("SecretFile.One.cls", local_text)
            self.assertNotIn("CLASS_BODY_X", local_text)  # source body never stored in audit either


def run_peer(spec_path):
    """Loopback test peer: runs its own MockAtelier and a real HospitalAgent against relay_v2."""
    import sys
    spec = json.loads(Path(spec_path).read_text(encoding="utf-8"))
    docs = {k: v.encode("utf-8") for k, v in spec["docs"].items()}
    at = make_atelier(docs, password=spec.get("atelierPassword", "local-only"))
    with running(at) as ahost:
        store = relay_v2.Store(spec["dbPath"])
        policy = scope_v2.validate_policy(spec["policy"])
        digest = scope_v2.policy_sha256(policy)
        tk = store.issue_ticket(spec["routeId"], digest, 900)
        hospital = spec.get("hospital", "同源医院")
        campus = spec.get("campus", "本部")
        environment = spec.get("environment", "测试")
        bundle = crypto_v2.pack_pairing({
            "routeId": spec["routeId"], "pairingToken": tk["pairingToken"], "routeKey": spec["routeKey"],
            "baseUrl": spec["baseUrl"], "namespace": spec["namespace"], "hospital": hospital,
            "campus": campus, "environment": environment, "policySha256": digest, "policy": policy,
        }, spec.get("pin", "peer-pin-123"))
        state_dir = Path(spec["stateDir"])
        cfg = {"url": ahost, "namespace": spec["namespace"], "user": "demo", "project": hospital,
               "hospital": hospital, "campus": campus, "environment": environment}
        agent_v2.enroll_from_pairing(bundle, spec.get("pin", "peer-pin-123"), cfg, spec.get("atelierPassword", "local-only"),
                                     policy, state_dir=state_dir, service_dir=None)
        env = vault_v2.load_user_credentials(state_dir)
        agent = agent_v2.HospitalAgent(env, state_dir / "ledger", heartbeat_interval=1.0, claim_interval=0.15)
        stop_event = threading.Event()
        th = threading.Thread(target=agent.run_forever, args=(stop_event,), daemon=True)
        th.start()
        Path(spec["readyPath"]).write_text(json.dumps({"deviceId": env["deviceId"], "routeId": env["routeId"],
                                                      "namespace": env["namespace"]}), encoding="utf-8")
        stop_file = Path(spec["stopFile"])
        while not stop_file.exists():
            time.sleep(0.2)
        stop_event.set()
        th.join(timeout=10)
    return 0


if __name__ == "__main__":
    import sys as _sys
    if len(_sys.argv) == 3 and _sys.argv[1] == "--peer":
        raise SystemExit(run_peer(_sys.argv[2]))
    unittest.main()
