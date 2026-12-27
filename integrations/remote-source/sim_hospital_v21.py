"""Synthetic hospital driver for 2.1 loopback/public acceptance. Uses real enroll_v21 + HospitalAgent.

Default mode: JSON Lines over stdin -> stdout (one JSON object per command; secrets never printed).
  {"cmd":"submit","hospital":"...","campus":"...","environment":"...","namespace":"HIS",
   "atelierUrl":"http://127.0.0.1:...","user":"demo","password":"...","policy":{...},"autoService":false}
  {"cmd":"poll"} | {"cmd":"status"} | {"cmd":"agent_status"} | {"cmd":"cancel"} | {"cmd":"stop"}

--auto mode: unattended loop for Codex acceptance. Optionally submits from --submit-json if no local pending bundle
exists, polls until active, keeps HospitalAgent running and prints progress JSON lines to stdout until Ctrl+C / signal.
"""
import argparse
import json
import os
import signal
import sys
import threading
import time

import agent_v2
import enroll_v21


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


class Driver:
    def __init__(self, args):
        self.args = args
        self.state_dir = args.state_dir
        self.service_dir = args.service_dir or args.state_dir
        self.stop_event = threading.Event()
        self.agent = None
        self.agent_thread = None
        self._lock = threading.Lock()

    def _start_agent(self, envelope):
        with self._lock:
            if self.agent_thread and self.agent_thread.is_alive():
                return {"mode": "foreground", "alreadyRunning": True}
            stop = threading.Event()
            ag = agent_v2.HospitalAgent(envelope, self.state_dir, heartbeat_interval=2.0, claim_interval=0.5)

            def on_stop():
                stop.set()
                self.stop_event.set()

            self._agent_stop_event = stop
            self.agent_stop_ref = on_stop
            self.agent = ag
            self.agent_thread = threading.Thread(target=ag.run_forever, args=(stop,), daemon=True)
            self.agent_thread.start()
            return {"mode": "foreground"}

    def _service_activator(self, service_dir, envelope, bundle):
        if self.args.service_dry_run:
            return {"mode": "service-dry-run", "serviceDir": str(service_dir)}
        raise RuntimeError("模拟脚本默认不直接安装真实 Windows 服务；请使用正式冻结 EXE 的 GUI 安装或加 --service-dry-run")

    def handle(self, req):
        cmd = req.get("cmd")
        if cmd == "submit":
            policy = req.get("policy") or {}
            pub = enroll_v21.submit_enrollment(
                self.state_dir, self.args.base_url, self.args.issuer_pk,
                {"hospital": req.get("hospital", ""), "campus": req.get("campus", ""), "environment": req.get("environment", "")},
                {"url": req.get("atelierUrl", ""), "namespace": req.get("namespace", ""), "user": req.get("user", ""),
                 "tls_pin": req.get("atelierTlsPin", ""), "tls_url": req.get("atelierUrl", "") if req.get("atelierTlsPin") else ""},
                req.get("password", ""), policy,
                auto_service=bool(req.get("autoService", False)), relay_tls_pin=self.args.relay_tls_pin or "",
                device_name=self.args.device_name, service_dir=self.service_dir)
            return {"ok": True, "result": pub}
        if cmd == "poll":
            res = enroll_v21.poll_once(
                self.state_dir, service_dir=self.service_dir,
                expected_issuer_pk=self.args.issuer_pk or None,
                service_activator=self._service_activator,
                foreground_starter=self._start_agent)
            return {"ok": True, "result": res}
        if cmd == "status":
            bundle = enroll_v21.load_pending_bundle(self.state_dir)
            pub = enroll_v21.public_state(bundle) if bundle else {"status": "none"}
            return {"ok": True, "result": pub, "agentRunning": bool(self.agent_thread and self.agent_thread.is_alive())}
        if cmd == "agent_status":
            return {"ok": True, "agentRunning": bool(self.agent_thread and self.agent_thread.is_alive()),
                    "agent": self.agent.get_status() if self.agent else None}
        if cmd == "cancel":
            return {"ok": True, "result": enroll_v21.cancel_enrollment(self.state_dir)}
        if cmd == "stop":
            self.stop()
            return {"ok": True, "stopped": True}
        return {"ok": False, "error": f"未知命令 {cmd}"}

    def stop(self):
        self.stop_event.set()
        if hasattr(self, "_agent_stop_event"):
            self._agent_stop_event.set()
        if self.agent_thread:
            self.agent_thread.join(timeout=5)

    def run_auto(self):
        self.stop_event.clear()

        def on_sig(signum, frame):
            self.stop_event.set()

        signal.signal(signal.SIGINT, on_sig)
        signal.signal(signal.SIGTERM, on_sig)
        if hasattr(signal, "SIGBREAK"):
            signal.signal(signal.SIGBREAK, on_sig)

        existing = enroll_v21.load_pending_bundle(self.state_dir)
        if not existing and self.args.submit_json:
            spec = json.loads(open(self.args.submit_json, encoding="utf-8-sig").read())
            res = self.handle({"cmd": "submit", **spec})
            emit({"event": "submitted", **res})
            if not res.get("ok"):
                return 2
        last_key = None
        while not self.stop_event.is_set():
            res = self.handle({"cmd": "poll"})
            pub = res.get("result") or {}
            key = (pub.get("status"), pub.get("stage"), pub.get("message"), pub.get("routeId"), pub.get("activated"))
            if key != last_key:
                last_key = key
                emit({"event": "progress", **res})
            if pub.get("status") in ("rejected", "expired", "cancelled"):
                return 3
            if pub.get("activated") and self.args.exit_after_active and self.args.exit_after_active > 0:
                if not hasattr(self, "_active_since"):
                    self._active_since = time.time()
                elif time.time() - self._active_since >= self.args.exit_after_active:
                    self.stop()
                    return 0
            self.stop_event.wait(max(0.2, self.args.poll_interval))
        self.stop()
        return 0


def main(argv=None):
    p = argparse.ArgumentParser(description="2.1 合成院端测试驱动（JSONL stdin/stdout 或 --auto 自动轮询）")
    p.add_argument("--state-dir", required=True)
    p.add_argument("--base-url", required=True)
    p.add_argument("--issuer-pk", required=True)
    p.add_argument("--service-dir", default="")
    p.add_argument("--device-name", default="合成院端-2.1")
    p.add_argument("--relay-tls-pin", default="")
    p.add_argument("--poll-interval", type=float, default=1.0)
    p.add_argument("--service-dry-run", action="store_true")
    p.add_argument("--auto", action="store_true")
    p.add_argument("--submit-json", default="", help="--auto 模式下本机无待审申请时读取的申请 JSON 文件")
    p.add_argument("--exit-after-active", type=float, default=0.0, help="--auto 模式上线后持续运行指定秒数再退出（0=持续运行）")
    args = p.parse_args(argv)
    os.makedirs(args.state_dir, exist_ok=True)
    driver = Driver(args)
    if args.auto:
        return driver.run_auto()
    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
            except ValueError:
                emit({"ok": False, "error": "无效 JSON 行"})
                continue
            try:
                res = driver.handle(req)
            except Exception as exc:
                res = {"ok": False, "error": str(exc)[:300], "errorType": type(exc).__name__}
            emit(res)
            if req.get("cmd") == "stop":
                break
    finally:
        driver.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
