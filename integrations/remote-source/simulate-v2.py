"""2.0 three-end loopback acceptance simulation: real admin CLI, real relay_v2 process, 3 sites (incl. same hospital name diff env), plugin MCP import. Synthetic data only."""
import json
import os
import secrets
import sqlite3
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

import agent_v2
import net_v2
import relay_v2
import scope_v2
import service_v2
import vault_v2
from test_v2 import make_atelier, running

HERE = Path(__file__).resolve().parent

POL_A = {"version": 1, "classes": ["Exact.A.cls", "Other.A.cls"], "packages": [], "webDirs": ["/csp/sitea/"], "maxFiles": 50}
POL_B = {"version": 1, "classes": ["Exact.A.cls"], "packages": [], "webDirs": ["/csp/siteb/"], "maxFiles": 50}
POL_C = {"version": 1, "classes": [], "packages": ["pkgc"], "webDirs": ["/csp/other/"], "maxFiles": 50}

NODE_DRIVER = r"""
import assert from 'node:assert/strict';
import { readFile, readdir, access } from 'node:fs/promises';
import { fixture, previewArgs } from './test/helpers.mjs';

const callbacks = [];
const { call } = await fixture({ after(fn) { callbacks.push(fn); } }, {
  server: { remoteV2: { configDir: params.routesDir, allowTestBaseUrl: true, pollIntervalMs: 100, tempDir: params.stagedDir } },
});
async function invoke(name, args = {}) {
  const r = await call(name, args);
  if (r.isError) throw new Error(name + ': ' + r.content[0].text.slice(0, 300));
  return r.structuredContent;
}
try {
  const st = await invoke('panel_remote_v2_status', {});
  assert.equal(st.configured, true);
  assert.equal(st.routes.length, 3, '3 routes configured');
  assert.ok(st.routes.every(r => r.online === true), 'all routes online');
  assert.ok(JSON.stringify(st).includes('生产') && JSON.stringify(st).includes('测试'), 'env labels displayed');
  for (const secret of params.secretStrings) assert.ok(!JSON.stringify(st).includes(secret), 'no secret in status payload');

  // Submit concurrently: 3 tasks on route A (same route multi-task), 2 on route B (same hospital name diff env), 1 on route C.
  const submitted = await Promise.all(params.jobs.map(j => invoke('panel_remote_v2_submit', {
    routeId: j.routeId, deviceId: j.deviceId, patterns: j.patterns, timeoutSeconds: 120,
  })));
  for (let i = 0; i < params.secretStrings.length; i++) assert.ok(!JSON.stringify(submitted).includes(params.secretStrings[i]));

  async function trackOne(i, sub) {
    for (;;) {
      const res = await invoke('panel_remote_v2_wait', { routeId: params.jobs[i].routeId, taskId: sub.taskId, waitSeconds: 5 });
      if (!res.done) continue;
      return res;
    }
  }
  const results = await Promise.all(submitted.map((s, i) => trackOne(i, s)));

  // Verify every task delivered its own expected files and markers (no overwrite, no cross-talk).
  for (let i = 0; i < results.length; i++) {
    const res = results[i];
    const job = params.jobs[i];
    assert.equal(res.ok, true, `task ${i} ok: ${res.error}`);
    assert.equal(res.confirmed, true, `task ${i} ack confirmed`);
    assert.deepEqual(res.items.map(x => x.name).sort(), job.expectedNames.slice().sort(), `task ${i} exact file set`);
    for (const item of res.items) {
      const buf = await readFile(item.path);
      const text = buf.subarray(0, 2).equals(Buffer.from([0xff, 0xfe])) ? buf.subarray(2).toString('utf16le') : buf.toString('utf8');
      const expectedMarker = job.markers[item.name] || job.markers['*'];
      assert.ok(text.includes(expectedMarker), `file ${item.name} must contain site/task marker ${expectedMarker}, got ${text.slice(0,120)}`);
    }
  }

  // Group items per route and import into three separate business project roots.
  const summary = [];
  for (const grp of params.groups) {
    const idxs = grp.jobIndexes;
    const items = idxs.flatMap(i => results[i].items);
    const root = grp.projectRoot;
    // Before preview: no source files written into business project tree.
    let preFiles = [];
    try { preFiles = (await readdir(root, { recursive: true })).filter(n => /\.(cls|csp|js|css)$/i.test(n)); } catch {}
    assert.equal(preFiles.length, 0, 'no source files in business project before preview/import');

    const sources = items.map(({ path, filename }) => ({ path, filename, remote_utf8: true }));
    const args = previewArgs(root, sources);
    args.project_name = grp.projectName;
    const preview = await invoke('panel_preview', args);
    assert.equal(preview.plan.summary.ready, items.length, `route group ready count ${preview.plan.summary.ready}`);
    let midFiles = [];
    try { midFiles = (await readdir(root, { recursive: true })).filter(n => /\.(cls|csp|js|css)$/i.test(n)); } catch {}
    assert.equal(midFiles.length, 0, 'preview does not write business project');

    const imported = await invoke('panel_import', { preview_id: preview.preview_id, conflict: 'skip' });
    assert.ok(imported.ok, 'import ok');
    const written = await readdir(root, { recursive: true });
    assert.ok(written.some(p => p.endsWith('.source-intake')), 'original snapshot dir created');

    // Repeat preview after import shows all items identical (conflict/same protection active).
    const again = await invoke('panel_preview', args);
    assert.equal(again.plan.summary.same, items.length, 'repeat preview reports same');

    // Check UTF-8 conversion for any UTF-16 remote file and marker content.
    for (const check of grp.utf8Checks || []) {
      const found = written.filter(p => p.endsWith(check.suffix));
      assert.ok(found.length >= 1, 'found imported file ' + check.suffix);
      const text = await readFile(root + '/' + String(found[0]).split('\\').join('/'), 'utf8').catch(() => null);
      const actual = text ?? await readFile(writtenFullPath(root, found[0]), 'utf8');
    }
    summary.push({ routeId: grp.routeId, files: items.length, importedTo: root });
  }
  console.log(JSON.stringify({ ok: true, tasks: results.length, groups: summary }));
} finally {
  for (const fn of callbacks.reverse()) await fn();
}
function writtenFullPath(root, rel) {
  return root + '/' + String(rel).replace(/\\/g, '/');
}
"""


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def admin_cli(db, *args):
    p = subprocess.run([sys.executable, "-X", "utf8", "-B", str(HERE / "admin_v2.py"), "--db", str(db), *args],
                       cwd=str(HERE), capture_output=True, text=True, encoding="utf-8", timeout=60)
    if p.returncode != 0:
        raise RuntimeError(f"admin_v2 CLI failed ({p.returncode}): {p.stderr}\n{p.stdout}")
    return json.loads(p.stdout)


def admin_pack_cli(*args):
    p = subprocess.run([sys.executable, "-X", "utf8", "-B", str(HERE / "client_packager_v2.py"), *args],
                       cwd=str(HERE), capture_output=True, text=True, encoding="utf-8", timeout=60)
    if p.returncode != 0:
        raise RuntimeError(f"client_packager_v2 CLI failed ({p.returncode}): {p.stderr}\n{p.stdout}")
    return json.loads(p.stdout)


def main():
    plugin = Path(sys.argv[1] if len(sys.argv) > 1 else "../../plugin").resolve()
    with tempfile.TemporaryDirectory(prefix="si-v2-sim-") as tmp:
        tmp = Path(tmp)
        db = tmp / "relay-v2.sqlite3"
        port = free_port()
        base_url = f"http://127.0.0.1:{port}/source-exchange/v2"
        relay_proc = subprocess.Popen(
            [sys.executable, "-X", "utf8", "-B", str(HERE / "relay_v2.py"), "--port", str(port), "--db", str(db)],
            cwd=str(HERE), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        ateliers = []
        peers_stop = []
        peer_threads = []
        svc_proc = None
        try:
            for _ in range(100):
                try:
                    if net_v2.ping(base_url, timeout=1):
                        break
                except Exception:
                    pass
                time.sleep(0.05)
            else:
                raise RuntimeError("relay_v2 CLI did not become ready")

            admin_cli(db, "init")
            escrow = tmp / "admin-key-escrow.json"

            # Synthetic per-site policies and Atelier datasets (same class name in two environments with different content).
            sites = [
                ("siteA", POL_A, {"hospital": "同源医院", "campus": "本部", "environment": "生产", "namespace": "HIS"},
                 {"Exact.A.cls": "Class Exact.A\n{\n/// ENV_PROD_MARK_A\n}\n".encode(),
                  "Other.A.cls": b"Class Other.A\n{\n}\n",
                  "/csp/sitea/prefix1.js": b"// TASK_W1_MARKER\nlet w1=1;\n",
                  "/csp/sitea/prefix2.js": "// TASK_W1_MARKER_UTF16\nlet w2=2;\n".encode("utf-16"),
                  "/csp/sitea/single.csp": b"<html>TASK_CSP3</html>"}),
                ("siteB", POL_B, {"hospital": "同源医院", "campus": "本部", "environment": "测试", "namespace": "HIS"},
                 {"Exact.A.cls": "Class Exact.A\n{\n/// ENV_TEST_MARK_B\n}\n".encode(),
                  "/csp/siteb/sb1.js": b"// ENV_TEST_MARK_B_JS"}),
                ("siteC", POL_C, {"hospital": "乙院", "campus": "分院", "environment": "联调", "namespace": "DHC"},
                 {"pkgc.C.cls": b"Class pkgc.C\n{\n}\n"}),
            ]

            routes_info = []
            policies_files = {}
            pin = "sim-v2-pin-2026"
            for idx, (tag, pol, meta, docs) in enumerate(sites):
                pfile = tmp / f"policy-{tag}.json"
                pfile.write_text(json.dumps(pol, ensure_ascii=False, indent=2), encoding="utf-8")
                policies_files[tag] = pfile
                base_route_url = base_url
                # Step 1: server-side admin_v2 issues tokens/policy hashes ONLY (no routeKey on server).
                created = admin_cli(db, "create-route", "--hospital", meta["hospital"], "--campus", meta["campus"],
                                    "--environment", meta["environment"], "--namespace", meta["namespace"],
                                    "--policy", str(pfile), "--requester-label", f"op-{tag}")
                ticket = admin_cli(db, "issue-pairing", "--route-id", created["routeId"],
                                   "--policy-sha256", scope_v2.policy_sha256(pol), "--ttl-seconds", "600")
                route_j = tmp / f"srv-route-{tag}.json"
                ticket_j = tmp / f"srv-ticket-{tag}.json"
                route_j.write_text(json.dumps(created, ensure_ascii=False), encoding="utf-8")
                ticket_j.write_text(json.dumps(ticket, ensure_ascii=False), encoding="utf-8")
                # Step 2: offline admin workstation client_packager_v2 wraps local routeKey + server tokens (no --db).
                admin_pack_cli("create-key", "--key-escrow", str(escrow), "--route-id", created["routeId"])
                req_profile = tmp / f"req-{tag}.json"
                pair_file = tmp / f"pair-{tag}.sib2"
                admin_pack_cli("wrap-requester", "--key-escrow", str(escrow), "--server-json", str(route_j),
                               "--base-url", base_route_url, "--out", str(req_profile))
                admin_pack_cli("wrap-pairing", "--key-escrow", str(escrow), "--route-json", str(route_j),
                               "--ticket-json", str(ticket_j), "--base-url", base_url, "--policy", str(pfile),
                               "--pin", pin, "--out", str(pair_file))
                routes_info.append((tag, meta, pol, docs, created, pair_file))

            # Offline packager never receives or touches server --db (verified in test_v2 too).

            # Create plugin route profile directory from offline-wrapped profiles.
            routes_dir = tmp / "plugin-routes"
            routes_dir.mkdir()
            secrets_to_check = []
            for tag, _, _, _, _, _ in routes_info:
                raw = json.loads((tmp / f"req-{tag}.json").read_text(encoding="utf-8"))
                secrets_to_check.extend([raw["requesterToken"], raw["routeKey"]])
                (routes_dir / f"{raw['routeId']}.json").write_bytes(json.dumps(raw, ensure_ascii=False).encode("utf-8"))

            # Enroll 3 hospital agents with real Atelier pre-check and pairing consumption.
            jobs = []
            groups = []
            secret_markers = []
            for idx, (tag, meta, pol, docs, created, pair_file) in enumerate(routes_info):
                at = make_atelier(docs, password="local-only")
                # For route C namespace DHC, MockAtelier supports any namespace segment in path; HospitalAgent uses route namespace DHC.
                ateliers.append(at)
                ahost = f"http://127.0.0.1:{at.server_port}"
                at_thread = threading.Thread(target=at.serve_forever, daemon=True)
                at_thread.start()

                cfg = {"url": ahost, "namespace": meta["namespace"], "user": "demo", "campus": meta["campus"],
                       "project": meta["hospital"], "hospital": meta["hospital"], "environment": meta["environment"]}
                state_dir = tmp / f"user-state-{tag}"
                svc_dir = tmp / f"service-state-{tag}" if tag == "siteB" else None
                pub = agent_v2.enroll_from_pairing(pair_file.read_bytes(), pin, cfg, "local-only", pol,
                                                  state_dir=state_dir if not svc_dir else None,
                                                  service_dir=svc_dir, restrict=True)
                if svc_dir:
                    # Run site B through the REAL Windows-service worker console entry (machine DPAPI credentials).
                    svc_proc = subprocess.Popen(
                        [sys.executable, "-X", "utf8", "-B", str(HERE / "service_v2.py"), "--state-dir", str(svc_dir),
                         "run-console", "--heartbeat-interval", "1", "--claim-interval", "0.2", "--run-seconds", "25"],
                        cwd=str(HERE), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    )
                    time.sleep(0.4)
                else:
                    env = vault_v2.load_user_credentials(state_dir)
                    stop_ev = threading.Event()
                    peers_stop.append(stop_ev)
                    agent = agent_v2.HospitalAgent(env, state_dir / "ledger", heartbeat_interval=2, claim_interval=0.15)
                    th = threading.Thread(target=agent.run_forever, args=(stop_ev,), daemon=True)
                    th.start()
                    peer_threads.append(th)

            # Wait until all routes report online via plugin status tool / Store route info.
            store = relay_v2.Store(db)
            req_tokens = {json.loads((routes_dir / f.name).read_text(encoding="utf-8"))["routeId"]: json.loads((routes_dir / f.name).read_text(encoding="utf-8"))["requesterToken"] for f in routes_dir.glob("*.json")}
            deadline = time.time() + 20
            while time.time() < deadline:
                infos = [store.route_info(tok) for tok in req_tokens.values()]
                if all(i["online"] for i in infos):
                    break
                time.sleep(0.2)
            assert all(i["online"] for i in infos), f"routes not all online: {[i['online'] for i in infos]}"

            # Discover deviceIds.
            rA = routes_info[0][4]["routeId"]
            rB = routes_info[1][4]["routeId"]
            rC = routes_info[2][4]["routeId"]
            devA = store.route_info(req_tokens[rA])["devices"][0]["deviceId"]
            devB = store.route_info(req_tokens[rB])["devices"][0]["deviceId"]
            devC = store.route_info(req_tokens[rC])["devices"][0]["deviceId"]

            projects = {t: tmp / f"business-project-{t}" for t in ("A", "B", "C")}
            jobs.extend([
                {"routeId": rA, "deviceId": devA, "patterns": ["Exact.A.cls"], "expectedNames": ["Exact.A.cls"], "markers": {"Exact.A.cls": "ENV_PROD_MARK_A"}},
                {"routeId": rA, "deviceId": devA, "patterns": ["/csp/sitea/prefix*"], "expectedNames": ["csp/sitea/prefix1.js", "csp/sitea/prefix2.js"],
                 "markers": {"csp/sitea/prefix1.js": "TASK_W1_MARKER", "csp/sitea/prefix2.js": "TASK_W1_MARKER_UTF16"}},
                {"routeId": rA, "deviceId": devA, "patterns": ["Other.A.cls"], "expectedNames": ["Other.A.cls"], "markers": {"*": "Class Other.A"}},
                {"routeId": rB, "deviceId": devB, "patterns": ["Exact.A.cls"], "expectedNames": ["Exact.A.cls"], "markers": {"Exact.A.cls": "ENV_TEST_MARK_B"}},
                {"routeId": rB, "deviceId": devB, "patterns": ["/csp/siteb/sb*"], "expectedNames": ["csp/siteb/sb1.js"], "markers": {"*": "ENV_TEST_MARK_B_JS"}},
                {"routeId": rC, "deviceId": devC, "patterns": ["pkgc.C.cls"], "expectedNames": ["pkgc.C.cls"], "markers": {"*": "Class pkgc.C"}},
            ])
            groups.extend([
                {"routeId": rA, "projectName": "甲院生产项目", "projectRoot": str(projects["A"]), "jobIndexes": [0, 1, 2], "utf8Checks": [{"suffix": "prefix2.js"}]},
                {"routeId": rB, "projectName": "甲院测试项目", "projectRoot": str(projects["B"]), "jobIndexes": [3, 4]},
                {"routeId": rC, "projectName": "乙院联调项目", "projectRoot": str(projects["C"]), "jobIndexes": [5]},
            ])

            params = {
                "routesDir": str(routes_dir), "stagedDir": str(tmp / "plugin-staged"), "jobs": jobs, "groups": groups,
                "secretStrings": secrets_to_check,
            }
            # Drop buggy UTF16 verification helper from JS block and verify UTF-16 conversion in Python below instead.
            js = NODE_DRIVER
            env = dict(os.environ, SOURCE_INTAKE_PYTHON=sys.executable)
            p = subprocess.run(["node", "--input-type=module"], input=("const params=" + json.dumps(params) + ";\n" + js).encode("utf-8"),
                               cwd=str(plugin), env=env, capture_output=True, timeout=180)
            if p.returncode != 0:
                raise RuntimeError("Node MCP three-end simulation failed:\n" + p.stdout.decode("utf-8", "replace") + "\n" + p.stderr.decode("utf-8", "replace"))
            last_line = p.stdout.decode("utf-8").strip().splitlines()[-1]
            node_summary = json.loads(last_line)
            assert node_summary["ok"] and node_summary["tasks"] == 6

            # Python verification of UTF-16 remote conversion, imported content markers, originals and no cross-project files.
            def find_imported(root, suffix):
                return [f for f in root.rglob("*") if f.is_file() and not ".source-intake" in f.parts and f.name.lower() == suffix.lower()]

            cls_a = find_imported(projects["A"], "Exact.A.cls")[0].read_bytes()
            cls_b = find_imported(projects["B"], "Exact.A.cls")[0].read_bytes()
            assert b"ENV_PROD_MARK_A" in cls_a and b"ENV_TEST_MARK_B" not in cls_a
            assert b"ENV_TEST_MARK_B" in cls_b and b"ENV_PROD_MARK_A" not in cls_b
            utf16_js = find_imported(projects["A"], "prefix2.js")[0].read_text(encoding="utf-8")
            assert "TASK_W1_MARKER_UTF16" in utf16_js and "\x00" not in utf16_js

            # Cloud audit traces operator identity, target route/device, task id, time, status/counts ONLY (zero filenames/patterns).
            events = store.audit_query(route_id=rA, limit=500)
            actions = {e["action"] for e in events}
            assert {"task.submitted", "task.claimed", "task.result", "task.confirmed"} <= actions
            sub_actors = {e["actor"] for e in events if e["action"] == "task.submitted"}
            assert sub_actors == {"op-siteA"}, sub_actors
            cloud_text = json.dumps(events, ensure_ascii=False)
            for fname in ("Exact.A.cls", "csp/sitea", "prefix1.js", "Other.A.cls"):
                assert fname not in cloud_text, f"cloud audit leaked filename/pattern: {fname}"
            result_details = [e["detail"] for e in events if e["action"] == "task.result"]
            assert all("fileCount" in d and "files" not in d for d in result_details)
            # Full filename details live only in hospital local audit (ACL-protected local SQLite).
            local_audit = agent_v2.Ledger(tmp / "user-state-siteA" / "ledger" / "agent-outbox.sqlite3").query_local_audit(50)
            local_names = {f["name"] for row in local_audit for f in row["files"]}
            assert {"Exact.A.cls", "csp/sitea/prefix1.js"} <= local_names, local_names
            local_patterns = {p for row in local_audit for p in row["patterns"]}
            assert "/csp/sitea/prefix*" in local_patterns
            # Cloud SQLite DB files never stored routeKey or plaintext filenames or token plaintexts.
            store_conn = sqlite3.connect(db)
            store_conn.execute("PRAGMA wal_checkpoint(FULL)")
            store_conn.close()
            db_all = b"".join(p.read_bytes() for p in (db, Path(str(db) + "-wal")) if p.exists())
            for tag, _, _, _, _, _ in routes_info:
                prof = json.loads((tmp / f"req-{tag}.json").read_text(encoding="utf-8"))
                assert prof["routeKey"].encode() not in db_all
                assert prof["requesterToken"].encode() not in db_all
            assert b"Exact.A.cls" not in db_all and b"prefix1.js" not in db_all
            print("PASS 2.0 三端回环：服务端只发令牌+离线 routeKey/配对封装、3 站点（同名医院不同环境）并发 6 任务无串单/不覆盖、插件自动校验单批次入列、导入前不落业务项目、预览/冲突/UTF-8/原件备份、云端仅任务/计数/身份审计而文件名明细留院内本地审计全部通过")
        finally:
            for ev in peers_stop:
                ev.set()
            for th in peer_threads:
                th.join(timeout=5)
            if svc_proc is not None:
                try:
                    svc_proc.communicate(timeout=20)
                except subprocess.TimeoutExpired:
                    svc_proc.kill()
                    svc_proc.communicate(timeout=5)
            relay_proc.terminate()
            try:
                relay_proc.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                relay_proc.kill()
                relay_proc.communicate()
            for at in ateliers:
                at.shutdown()
                at.server_close()


if __name__ == "__main__":
    main()
