"""One paired project per window. Only one reader runs during service handoff."""
from contextlib import contextmanager
import time
from pathlib import Path
import threading

import agent_v2
import enroll_v21
import exchange
import scope_v2
import simple_profiles
import simple_push
import simple_service
import vault_v2

VERSION = "2.3.0"


class Foreground(agent_v2.HospitalAgent):
    def _http(self, method, suffix, payload, timeout=20, auth=True):
        if suffix == "/agent/heartbeat":
            payload = {**payload, "agentVersion": VERSION}
        return super()._http(method, suffix, payload, timeout, auth)


class Reader:
    """Coordinate SCM with the foreground poller while keeping manual pushes available."""
    def __init__(self, link, service):
        self.link=link
        self.service=service
        self.hold=threading.Event()
        self.idle=threading.Lock()
        self.mode="missing"
        self.next_check=0

    def refresh(self):
        self.mode=self.service.status(self.link.env) if self.service else "missing"
        self.next_check=time.monotonic()+1.5
        return self.mode

    def is_set(self):
        if self.hold.is_set() or self.link.stop_event.is_set():
            return True
        if time.monotonic()>=self.next_check:
            self.refresh()
        return self.mode in simple_service.ACTIVE

    def wait(self,seconds):
        end=time.monotonic()+seconds
        while not self.is_set():
            left=end-time.monotonic()
            if left<=0:
                return False
            self.link.stop_event.wait(min(.20,left))
        return True

    def run(self):
        while not self.link.stop_event.is_set():
            if self.is_set():
                self.link.stop_event.wait(.25)
                continue
            with self.idle:
                if not self.is_set():
                    self.link.agent.run_forever(self)

    @contextmanager
    def handoff(self):
        self.hold.set()
        try:
            if not self.idle.acquire(timeout=35):
                raise simple_service.ControlError(16)
            try:
                yield
            finally:
                self.next_check=0
                self.idle.release()
        finally:
            self.hold.clear()


class Link:
    """Worker emits simple events. No Tk access outside the main thread."""
    def __init__(self, state, preset, cfg, password, notify, poll_delay=3.0, *, binding=None, service=None):
        self.state = Path(state)
        self.preset = preset
        self.cfg = simple_profiles.validate(cfg)
        self.binding = binding
        self.endpoint = simple_profiles.with_binding(self.cfg, binding)
        self.password = password
        self.notify = notify
        self.poll_delay = poll_delay
        self.stop_event = threading.Event()
        self.reader = Reader(self,service)
        self.env = self.agent = None
        self._worker = None
        self.replay = None

    def start(self, *, create):
        self._worker = threading.Thread(target=self._run, args=(create,), daemon=True, name="source-link")
        self._worker.start()

    def stop(self):
        self.stop_event.set()

    def _emit(self, event, value=None):
        if not self.stop_event.is_set():
            self.notify(event, value)

    def _check(self, data):
        if (data["baseUrl"] != self.preset["baseUrl"] or data.get("autoService") or
                data.get("issuerPk", self.preset["issuerPublicKey"]) != self.preset["issuerPublicKey"] or
                data["policySha256"] != scope_v2.policy_sha256(scope_v2.paired_source_policy()) or
                (data["hospital"], data["campus"], data["environment"], data["namespace"]) !=
                tuple(self.cfg[k] for k in ("project", "campus", "environment", "namespace"))):
            raise ValueError("当前连接与已配对的项目不同，请切回原连接")
        if (data.get("atelier", {}).get("url") and
                simple_profiles.with_binding(simple_profiles.normalized(data["atelier"]), self.binding)
                != self.endpoint):
            raise ValueError("院端连接已切换，请重新选择项目")

    def connect(self, create=True):
        pending = enroll_v21.load_pending_bundle(self.state)
        if pending:
            self._check(pending)
        active = pending and pending.get("status") not in ("rejected", "expired", "cancelled")
        if not active:
            if not create:
                raise ValueError("请点击推送云端重新连接")
            identity = {"hospital": self.cfg["project"], "campus": self.cfg["campus"],
                        "environment": self.cfg["environment"]}
            response = enroll_v21.submit_enrollment(
                self.state, self.preset["baseUrl"], self.preset["issuerPublicKey"],
                identity, self.endpoint, self.password, scope_v2.paired_source_policy(),
                relay_tls_pin=self.preset.get("relayTlsPin", ""), auto_service=False,
                device_name=self.cfg["project"][:70] + " · 源码助手 " + VERSION + "（按文件名取码）")
            self._emit("pairing", response["verificationCode"])
        while not self.stop_event.is_set():
            status = enroll_v21.poll_once(self.state, expected_issuer_pk=self.preset["issuerPublicKey"])
            if status.get("activated"):
                break
            code = status.get("status")
            if code in ("expired", "cancelled", "rejected", "none"):
                raise ValueError({"expired": "配对已过期", "rejected": "配对未通过",
                                  "cancelled": "配对已取消", "none": "配对信息已清除"}[code])
            self._emit("pairing", status.get("verificationCode", ""))
            if self.stop_event.wait(self.poll_delay):
                return
        if self.stop_event.is_set():
            return
        env = vault_v2.load_user_credentials(self.state)
        self._check(env)
        if (env["routeId"], env["deviceId"]) != (status["routeId"], status["deviceId"]):
            raise ValueError("连接与设备不一致")
        # Keep the paired identity stable on certificate renewal. Use the
        # same exact-address binding for the foreground agent as for preview.
        env["atelier"] = simple_profiles.with_binding(env["atelier"], self.binding)
        if env["atelier"]["password"] != self.password:
            # A changed password should only replace the saved one after a successful login.
            exchange.test_connection(self.endpoint, self.password)
            env["atelier"]["password"] = self.password
            vault_v2.save_user_credentials(self.state, env)
        if self.stop_event.is_set():
            return
        self.agent = Foreground(env, self.state)
        self.env = env
        self.reader.refresh()
        self._emit("connected", env["deviceId"][-8:])
        return env

    def _run(self, create):
        try:
            if not self.connect(create):
                return
            self.reader.run()
        except Exception as exc:
            self._emit("error", exc)

    def refresh_certificate(self, binding):
        """Swap the whole endpoint for subsequent reads, leaving any in-flight read intact."""
        updated = simple_profiles.with_binding(self.cfg, binding)
        self.binding = binding
        self.endpoint = updated
        if self.env and self.agent:
            login = simple_profiles.with_binding(self.env["atelier"], binding)
            self.env["atelier"] = login
            self.agent.env["atelier"] = dict(login)
            self.reader.next_check=0

    def send(self, files):
        if self.stop_event.is_set() or self.env is None:
            raise ValueError("尚未连接")
        if not self.replay or self.replay[0] is not files:
            self.replay = (files, simple_push.prepare_push(self.env, files))
        if self.stop_event.is_set():
            raise ValueError("已切换连接")
        return simple_push.publish(self.env, self.replay[1])
