"""Regression tests for the single-window 2.2 and offline push transport."""
from pathlib import Path
import json
import os
import secrets
import time
import unittest
from unittest.mock import patch

import agent_v2
import crypto_v2
import enroll_v21
import exchange
import net_v2
import relay_v2
import scope_v2
import simple_inbox
import simple_push
import test_v21 as support
import vault_v2


class ForegroundPolicyTests(unittest.TestCase):
    def test_legacy_default_and_signed_exact_mode_are_distinct(self):
        p = scope_v2.paired_source_policy()
        self.assertNotEqual(scope_v2.policy_sha256(p), scope_v2.policy_sha256({}))
        for good in ("web.Queue.cls", "csp/app/DEMO.js", "/csp/view/a.csp", "assets/site.css"):
            self.assertEqual([good], scope_v2.check_request_patterns(p, [good]))
            with self.assertRaises(ValueError):
                scope_v2.check_request_patterns({}, [good])
        for bad in ("csp/app/Queue*", "C:/x.js", "csp/../x.js", "//host/x.js",
                    "x.js", "web.*", "csp/app/config.json", "csp/a.cls", "csp/.git/x.js"):
            with self.assertRaises(ValueError, msg=bad):
                scope_v2.check_request_patterns(p, [bad])
        with self.assertRaises(ValueError):
            scope_v2.validate_policy({**p, "mode": "different"})
        with self.assertRaises(ValueError):
            scope_v2.check_request_patterns(p, ["app/x%d.js" % i for i in range(41)])

    def test_push_paths(self):
        simple_push.safe_names(["Demo.js", "Style.css", "View.csp", "Web.Sample.cls"])
        for bad in ("C:/x.js", "../a.js", "/csp/../x.js", "csp/CON.js", "csp/hello.sql",
                    "/x/a.js:evil", "//x/a.js", "x/nul.js", "x/../a.js", "x/ABC .cls"):
            with self.assertRaises(ValueError, msg=bad):
                simple_push.safe_names([bad])
        for names in (["a/x.js", "/A/X.js"], ["a/x.js", "a/x.js/z.js"]):
            with self.assertRaises(ValueError):
                simple_push.safe_names(names)


class CloudPushTests(support.Relay21Base):
    def setUp(self):
        super().setUp()
        body, _, _ = self.app_payload()
        body["policySha256"] = scope_v2.policy_sha256(scope_v2.paired_source_policy())
        body["policySummary"] = enroll_v21.policy_summary(scope_v2.paired_source_policy())
        _, application = self.store.submit_application(body)
        ap, key, _ = support.provision_grant_for_app(
            self.store, support.ADMIN_TOKEN, application["appId"], application["verificationCode"])
        self.env = {**ap, "baseUrl": self.base, "routeKey": crypto_v2.b64(key)}
        self.profile = {k: self.env[k] for k in ("baseUrl", "routeId", "requesterToken", "routeKey")}
        self.files = {"csp/app/Check.js": b"// OFFLINE-ONLY-006\x00\r\n", "Sample.Demo.cls": "示例\n".encode()}
        self.batch = simple_push.prepare_push(self.env, self.files)
        self.dest = Path(self.td.name) / "received"

    def send(self):
        return simple_push.publish(self.env, self.batch)

    def test_offline_then_receive_byte_exact_restart_ack_and_duplicate(self):
        first = self.send()
        self.assertIsNone(first["expiresAt"])
        self.assertEqual(first["retention"], "until_ack")
        self.assertFalse(first["duplicate"])
        self.assertTrue(self.send()["duplicate"])
        restarted = relay_v2.Store(self.db_path)
        self.assertEqual(len(restarted.inbox(self.profile["requesterToken"])["items"]), 1)
        raw = self.db_path.read_bytes()
        for secret in (b"OFFLINE-ONLY-006", b"Check.js", b"Sample.Demo.cls", self.env["agentToken"].encode()):
            self.assertNotIn(secret, raw)
        items = simple_inbox.inbox(self.profile)
        self.assertEqual(len(items), 1)
        path, ok = items[0].receive(self.dest)
        self.assertTrue(ok)
        for name, expected in self.files.items():
            self.assertEqual(expected, (path / name).read_bytes())
        self.assertFalse(simple_inbox.inbox(self.profile))
        self.assertEqual(self.send()["status"], "confirmed")
        with self.store._tx(False) as conn:
            self.assertIsNone(conn.execute("SELECT result_cipher FROM tasks").fetchone()[0])

    def test_wrong_requester_and_revocation(self):
        self.send()
        other = self.store.add_requester(self.env["routeId"], "not-the-recipient")
        self.assertEqual([], simple_inbox.inbox({**self.profile, "requesterToken": other}))
        with self.assertRaises(relay_v2.ApiError):
            self.store.get_task_result_bytes(other, self.batch.meta["pushId"])
        with self.assertRaises(relay_v2.ApiError):
            self.store.ack_task(other, self.batch.meta["pushId"])
        self.store.set_device_status(self.env["deviceId"], "disable")
        self.assertEqual([], simple_inbox.inbox(self.profile))
        with self.assertRaises(ValueError):
            self.send()
        self.store.set_device_status(self.env["deviceId"], "enable")
        self.assertEqual([], simple_inbox.inbox(self.profile))

    def test_mismatch_does_not_write_or_ack(self):
        self.send()
        row = simple_inbox.inbox(self.profile)[0]
        wrong = {**self.profile, "routeKey": crypto_v2.b64(secrets.token_bytes(32))}
        with self.assertRaises(ValueError):
            simple_inbox.Delivery(wrong, row.route, row.item).receive(self.dest)
        for field, value in (("totalBytes", 1), ("fileCount", 1), ("deviceId", secrets.token_hex(16))):
            with self.assertRaises(ValueError):
                simple_inbox.Delivery(row.profile, row.route, {**row.item, field:value}).receive(self.dest)
        self.assertFalse(self.dest.exists())
        self.assertEqual(len(simple_inbox.inbox(self.profile)), 1)
        with patch.object(net_v2, "http_json", side_effect=net_v2.NetError("lost ack")):
            out, done = row.receive(self.dest)
        self.assertFalse(done)
        existing = out / "csp/app/Check.js"
        orig = existing.read_bytes()
        existing.write_bytes(b"my edit")
        with self.assertRaises(ValueError):
            row.receive(self.dest)
        self.assertEqual(b"my edit", existing.read_bytes())
        existing.write_bytes(orig)
        self.assertEqual((out, True), row.receive(self.dest))
        self.assertEqual(1, len(list(self.dest.iterdir())))

    def test_input_boundaries_and_long_offline_delivery(self):
        meta, data = self.batch.meta, self.batch.cipher
        for diff in ({"pushId":"bad"}, {"fileCount":True}, {"deviceId":secrets.token_hex(16)},
                     {"names":["bad"]}, {"totalBytes":-1}, {"resultSha256":"0"*64}):
            with self.assertRaises(relay_v2.ApiError):
                self.store.publish_push(self.env["agentToken"], {**meta, **diff}, data)
        with self.assertRaises(relay_v2.ApiError):
            self.store.publish_push(self.profile["requesterToken"], meta, data)
        self.send()
        self.assertFalse(self.store.claim(self.env["agentToken"], {"deviceId":self.env["deviceId"]})["task"])
        for days in (2, 90, 3650):
            self.store.clock = lambda: time.time() + days * 86400
            self.store.cleanup()
            [delivery] = simple_inbox.inbox(self.profile)
            self.assertIsNone(delivery.item["expiresAt"])
            self.assertEqual(delivery.item["retention"],"until_ack")
            self.assertEqual(data, self.store.get_task_result_bytes(self.profile["requesterToken"], meta["pushId"]))
            self.assertTrue(self.send()["duplicate"])
        with patch.object(net_v2,"http_json",side_effect=net_v2.NetError("lost ack")):
            folder, done = delivery.receive(self.dest)
        self.assertFalse(done)
        self.store.clock = lambda: time.time() + 3700 * 86400
        self.store.cleanup()
        [again] = simple_inbox.inbox(self.profile)
        self.assertEqual(again.receive(self.dest), (folder,True))
        self.assertEqual([],simple_inbox.inbox(self.profile))
        self.store.clock = lambda: time.time() + 3710 * 86400
        self.store.cleanup()
        with self.store._tx(False) as conn:
            self.assertFalse(conn.execute("SELECT * FROM push_inbox").fetchall())

    def test_migrate_only_pending_push_before_startup_sweep(self):
        self.send()
        with self.store._tx() as conn:
            # Simulate a 2.2 push, plus an ordinary pull result on the same route.
            conn.execute("UPDATE tasks SET result_expires_at=created_at+86400")
            conn.execute("INSERT INTO tasks(route_id,task_id,device_id,status,created_at,expires_at,"
                         "request_sha256,result_cipher,result_expires_at,requester_hash) "
                         "SELECT route_id,?,device_id,status,created_at,expires_at,?,result_cipher,"
                         "result_expires_at,requester_hash FROM tasks", (secrets.token_hex(16),"a"*64))
        for _ in range(2):
            restarted=relay_v2.Store(self.db_path, clock=lambda: time.time() + 86402)
            with restarted._tx(False) as conn:
                rows=conn.execute("SELECT request_sha256,result_expires_at FROM tasks").fetchall()
                by_type={r[0]:r[1] for r in rows}
                self.assertIsNone(by_type["device-push"])
                self.assertIsNotNone(by_type["a"*64])
            restarted.cleanup()
        with restarted._tx(False) as conn:
            rows=conn.execute("SELECT request_sha256,status FROM tasks").fetchall()
            self.assertEqual(dict(rows),{"device-push":"succeeded","a"*64:"expired"})
        [delivery]=simple_inbox.inbox(self.profile)
        self.assertTrue(delivery.receive(self.dest)[1])
        self.assertFalse(relay_v2.Store(self.db_path).inbox(self.profile["requesterToken"])["items"])

    def test_full_inbox_does_not_evict_prior_push(self):
        self.store.max_queue=1
        self.send()
        self.store.clock=lambda:time.time()+120*86400
        self.store.cleanup()
        with self.assertRaisesRegex(ValueError,"已满"):
            simple_push.publish(self.env, simple_push.prepare_push(self.env,self.files))
        [first]=simple_inbox.inbox(self.profile)
        self.assertEqual(first.item["pushId"],self.batch.meta["pushId"])
        self.assertTrue(first.receive(self.dest)[1])
        self.assertTrue(simple_push.publish(self.env, simple_push.prepare_push(self.env,self.files))["ok"])

    def test_dedup_after_response_lost(self):
        actual = net_v2.http_envelope
        ids = []
        def flaky(*args, **kwargs):
            ids.append(args[3]["pushId"])
            reply = actual(*args, **kwargs)
            if len(ids) == 1:
                raise net_v2.NetError("dropped")
            return reply
        with patch.object(net_v2, "http_envelope", side_effect=flaky):
            self.assertTrue(self.send()["duplicate"])
        self.assertEqual(ids, [self.batch.meta["pushId"]] * 2)
        self.assertEqual(len(simple_inbox.inbox(self.profile)), 1)


if __name__ == "__main__":
    unittest.main()
