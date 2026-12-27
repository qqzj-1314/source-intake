"""Hospital source helper 2.1 UI: unified self-enrollment (no per-site .sib2) + 2.0 compat + 1.2 manual window."""
import json
import os
import queue
import sys
import threading
import time
import tkinter as tk
from tkinter import ttk, messagebox, filedialog, scrolledtext
from pathlib import Path

import agent_v2
import crypto_v2
import enroll_v21
import exchange
import net_v2
import scope_v2
import service_v2
import vault_v2

HOME = Path(sys.executable if getattr(sys, "frozen", False) else __file__).resolve().parent
DEFAULT_USER_STATE = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "SourceIntake" / "HospitalV2"
FIELDS = [("project", "医院名称（申请核验用）"), ("campus", "院区（申请核验用）"), ("environment", "环境名称（如 生产 / 测试）"),
          ("url", "Atelier Web 地址"), ("namespace", "命名空间"), ("user", "账号"), ("password", "密码")]


def default_policy():
    return scope_v2.validate_policy({"version": 1, "classes": [], "packages": [], "webDirs": []})


def read_status_file(path):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except Exception:
        return None


class App:
    def __init__(self, root, smoke=False, state_dir=None, service_dir=None, service_backend=None,
                 is_admin_fn=None, service_activator=None, enroll_poll_interval=4.0, auto_resume=True):
        self.root = root
        self.smoke = smoke
        self.state_dir = Path(state_dir) if state_dir else DEFAULT_USER_STATE
        self.service_dir = Path(service_dir) if service_dir else service_v2.default_service_dir()
        self.service_backend = service_backend
        self.is_admin_fn = is_admin_fn or service_v2.is_elevated_admin
        self.service_activator = service_activator
        self.enroll_poll_interval = float(enroll_poll_interval)
        self.busy = False
        self.results = queue.Queue()
        self.policy = default_policy()
        self.policy_path = self.state_dir / "policy.json"
        self.manual_windows = []
        self.agent = None
        self.agent_thread = None
        self.agent_stop = threading.Event()
        self._fg_lock = threading.Lock()
        self.enroll_stop = threading.Event()
        self.enroll_thread = None
        self.enroll_events = queue.Queue()
        self.tls_pin = None
        self.tls_url = None
        self.cert_info = None
        self.relay_tls_pin = ""
        try:
            self.preset = enroll_v21.load_preset(HOME)
        except Exception as exc:
            self.preset = {"baseUrl": enroll_v21.DEFAULT_RELAY_BASE_URL, "issuerPublicKey": "", "relayTlsPin": ""}
            self._preset_error = str(exc)
        else:
            self._preset_error = ""

        root.title("院内源码助手 2.1  /  自主注册配对 + 1.2 手动模式")
        root.geometry("1020x860")
        root.minsize(920, 720)
        root.configure(bg="#eef3f5")
        root.option_add("*Font", ("Microsoft YaHei UI", 10))
        style = ttk.Style()
        style.theme_use("clam")
        style.configure("TButton", padding=(8, 5))
        style.configure("Accent.TButton", foreground="white", background="#00685e", borderwidth=0)

        banner = tk.Frame(root, bg="#123c42", padx=16, pady=8)
        banner.pack(fill="x")
        tk.Label(banner, text="院内源码助手 2.1（统一包自主注册）", font=("Microsoft YaHei UI", 14, "bold"), bg="#123c42", fg="white").pack(side="left")
        ttk.Button(banner, text="打开 1.2 手动模式窗口", command=self.open_manual).pack(side="right")

        top = tk.Frame(root, bg="white", padx=12, pady=6)
        top.pack(fill="x", padx=10, pady=(8, 0))
        self.consent = tk.BooleanVar(value=False)
        ttk.Checkbutton(top, text="我已获院内明确授权开启无人值守只读导出（默认关闭，旧 1.2 配置不会自动开通）",
                        variable=self.consent).pack(side="left")

        body = ttk.Notebook(root)
        body.pack(fill="both", expand=True, padx=10, pady=8)
        tab = tk.Frame(body, bg="white", padx=12, pady=8)
        body.add(tab, text="无人值守 v2 配置与控制")

        self.message = tk.StringVar(value="2.1 统一包自主注册：填写下方数据库与白名单范围后，点击“连接远程并提交审核”即可，无需 .sib2。")
        tk.Label(root, textvariable=self.message, wraplength=960, anchor="w", justify="left",
                 bg="#e9f5f2", fg="#115950", padx=12, pady=8).pack(side="bottom", fill="x", padx=10, pady=(0, 8))

        self.status_text = tk.StringVar(value="尚未读取状态")
        tk.Label(root, textvariable=self.status_text, justify="left", anchor="w", bg="#123c42", fg="#d5f3ee",
                 padx=12, pady=8, font=("Consolas", 10)).pack(side="bottom", fill="x", padx=10)

        canvas = tk.Canvas(tab, bg="white", highlightthickness=0)
        sb = ttk.Scrollbar(tab, orient="vertical", command=canvas.yview)
        inner = tk.Frame(canvas, bg="white")
        inner.bind("<Configure>", lambda e: canvas.configure(scrollregion=canvas.bbox("all")))
        canvas.create_window((0, 0), window=inner, anchor="nw")
        canvas.configure(yscrollcommand=sb.set)
        canvas.pack(side="left", fill="both", expand=True)
        sb.pack(side="right", fill="y")

        def section(title_text):
            tk.Label(inner, text=title_text, bg="white", fg="#133c42", font=("Microsoft YaHei UI", 10, "bold")).pack(anchor="w", pady=(8, 3))

        section("00  2.1 院内自主注册（统一预设云端地址，不再逐院生成或拷贝 .sib2 / 路由 JSON）")
        relay_row = tk.Frame(inner, bg="white")
        relay_row.pack(fill="x", pady=2)
        self.relay_base_var = tk.StringVar(value=self.preset["baseUrl"])
        self.issuer_pk_var = tk.StringVar(value=self.preset["issuerPublicKey"])
        self.relay_pin_var = tk.StringVar(value=self.preset["relayTlsPin"])
        tk.Label(relay_row, bg="white", text="云端 v2 地址", fg="#35545b").pack(side="left")
        ttk.Entry(relay_row, textvariable=self.relay_base_var, width=44).pack(side="left", padx=6)
        ttk.Button(relay_row, text="测试云端 HTTPS", command=self.test_relay_v21).pack(side="left", padx=4)
        key_row = tk.Frame(inner, bg="white")
        key_row.pack(fill="x", pady=2)
        tk.Label(key_row, bg="white", text="签发方公钥（公开非秘密）", fg="#35545b").pack(side="left")
        ttk.Entry(key_row, textvariable=self.issuer_pk_var, width=50).pack(side="left", padx=6)
        tk.Label(key_row, bg="white", text="证书指纹绑定(可选)", fg="#35545b").pack(side="left")
        ttk.Entry(key_row, textvariable=self.relay_pin_var, width=24).pack(side="left", padx=4)

        self.scope_ok = tk.BooleanVar(value=False)
        ttk.Checkbutton(inner, text="我已测试本地连接并确认上方只读白名单允许范围（默认拒绝，远端不可修改）", variable=self.scope_ok).pack(anchor="w")
        svc_row = tk.Frame(inner, bg="white")
        svc_row.pack(fill="x", pady=2)
        self.auto_service_var = tk.BooleanVar(value=False)
        ttk.Checkbutton(svc_row, text="审批通过后自动安装并启动 Windows 服务（LocalService，开机自启；需管理员权限运行 EXE）",
                        variable=self.auto_service_var).pack(side="left")
        ttk.Button(svc_row, text="以管理员身份重新运行", command=self.relaunch_as_admin).pack(side="left", padx=10)

        code_bar = tk.Frame(inner, bg="#eef7f5", padx=10, pady=8)
        code_bar.pack(fill="x", pady=4)
        tk.Label(code_bar, bg="#eef7f5", text="现场核验码：", fg="#133c42", font=("Microsoft YaHei UI", 11, "bold")).pack(side="left")
        self.enroll_code_var = tk.StringVar(value="—")
        tk.Label(code_bar, bg="#eef7f5", textvariable=self.enroll_code_var, fg="#00685e", font=("Consolas", 18, "bold")).pack(side="left", padx=6)
        self.enroll_state_var = tk.StringVar(value="尚未提交 2.1 申请")
        tk.Label(code_bar, bg="#eef7f5", textvariable=self.enroll_state_var, fg="#133c42", wraplength=560, justify="left").pack(side="left", padx=12)

        act_row = tk.Frame(inner, bg="white")
        act_row.pack(fill="x", pady=4)
        ttk.Button(act_row, text="连接远程并提交审核", style="Accent.TButton", command=self.submit_enrollment).pack(side="left")
        ttk.Button(act_row, text="恢复/查询审核进度", command=lambda: self.resume_enrollment(manual=True)).pack(side="left", padx=6)
        ttk.Button(act_row, text="取消待审申请", command=self.cancel_enrollment).pack(side="left", padx=4)
        tk.Label(inner, bg="white", fg="#516972", wraplength=920, justify="left",
                 text="密码、库地址、私钥与源码文件名清单绝不上传云端；设备私钥与申请证明以当前用户 DPAPI 加密保存于本机，待审中断网或重启后自动恢复轮询，通过后自动配对上线（无需二次点击）。").pack(anchor="w")

        section("01  Atelier 连接（只读，支持证书指纹绑定）")
        self.fields = {}
        grid = tk.Frame(inner, bg="white")
        grid.pack(fill="x")
        for i, (key, label) in enumerate(FIELDS):
            r, c = divmod(i, 2)
            tk.Label(grid, bg="white", text=label, fg="#35545b").grid(row=r, column=c * 2, padx=(0 if c == 0 else 12, 6), sticky="w")
            var = tk.StringVar()
            self.fields[key] = var
            ttk.Entry(grid, textvariable=var, show="*" if key == "password" else "", width=34).grid(row=r, column=c * 2 + 1, sticky="ew", padx=4, pady=2)
        bar1 = tk.Frame(inner, bg="white")
        bar1.pack(fill="x", pady=3)
        ttk.Button(bar1, text="测试本地 Atelier", command=self.test_atelier).pack(side="left")
        ttk.Button(bar1, text="测试中转连接", command=self.test_relay).pack(side="left", padx=6)
        ttk.Button(bar1, text="保存连接表单（不含密码）", command=self.save_form).pack(side="left", padx=6)
        ttk.Button(bar1, text="载入连接表单", command=self.load_form).pack(side="left")

        section("02  院内预批准白名单策略（默认拒绝，策略指纹锁定，远端不可修改）")
        pol_bar = tk.Frame(inner, bg="white")
        pol_bar.pack(fill="x")
        self.policy_path_var = tk.StringVar(value=str(self.policy_path))
        ttk.Entry(pol_bar, textvariable=self.policy_path_var, width=62).pack(side="left")
        ttk.Button(pol_bar, text="载入策略", command=self.load_policy).pack(side="left", padx=4)
        ttk.Button(pol_bar, text="编辑白名单", command=self.edit_policy).pack(side="left", padx=4)
        self.policy_label = tk.StringVar(value="当前策略为空：默认拒绝所有文件")
        tk.Label(inner, textvariable=self.policy_label, bg="white", fg="#516972", justify="left", wraplength=880).pack(anchor="w")

        section("03  旧 2.0 .sib2 配对注册（仅兼容已有 2.0 路由/任务；新接入请使用上方 2.1 自主注册）")
        form_row = tk.Frame(inner, bg="white")
        form_row.pack(fill="x")
        self.pair_path = tk.StringVar(value="")
        self.pair_pin = tk.StringVar(value="")
        ttk.Entry(form_row, textvariable=self.pair_path, width=52).pack(side="left")
        ttk.Button(form_row, text="选择 .sib2", command=self.pick_pair).pack(side="left", padx=4)
        tk.Label(form_row, bg="white", text="解锁口令").pack(side="left", padx=(8, 2))
        ttk.Entry(form_row, textvariable=self.pair_pin, show="*", width=16).pack(side="left")
        reg_bar = tk.Frame(inner, bg="white")
        reg_bar.pack(fill="x", pady=3)
        ttk.Button(reg_bar, text="配对注册（保存本机用户凭据）", style="Accent.TButton", command=self.register_local).pack(side="left")
        ttk.Button(reg_bar, text="交接凭据给 Windows 服务（机器 DPAPI+ACL）", command=self.handoff_service).pack(side="left", padx=6)
        ttk.Button(reg_bar, text="清除本机用户凭据", command=self.forget_user).pack(side="left", padx=6)

        section("04  运行、Windows 服务与在线状态")
        run_bar = tk.Frame(inner, bg="white")
        run_bar.pack(fill="x", pady=2)
        ttk.Button(run_bar, text="启动前台无人值守（免安装）", command=self.start_foreground).pack(side="left")
        ttk.Button(run_bar, text="停止前台", command=self.stop_foreground).pack(side="left", padx=6)
        svc_bar = tk.Frame(inner, bg="white")
        svc_bar.pack(fill="x", pady=2)
        for label, cmd in [("安装并自启服务", self.svc_install), ("启动服务", self.svc_start), ("停止服务", self.svc_stop),
                           ("停用(禁自启)", self.svc_disable), ("启用自启", self.svc_enable), ("卸载并清除服务凭据", self.svc_uninstall),
                           ("刷新服务状态", self.refresh_service_status)]:
            ttk.Button(svc_bar, text=label, command=cmd).pack(side="left", padx=(0, 5))

        self.refresh_policy_label()
        self.load_form(initial=True)
        self._restore_local_policy()
        root.protocol("WM_DELETE_WINDOW", self.close)
        if self._preset_error:
            self.message.set("读取 preset-v21.json 失败（仅允许公开字段）：" + self._preset_error[:160])
        self._restore_enrollment_on_start(auto_resume=auto_resume)
        self._tick_id = root.after(1000, self.tick)

    def _restore_local_policy(self):
        p = self.state_dir / "policy.json"
        if p.is_file():
            try:
                self.policy = scope_v2.validate_policy(json.loads(p.read_text(encoding="utf-8")))
                self.policy_path = p
                self.policy_path_var.set(str(p))
                self.refresh_policy_label()
            except Exception:
                pass

    @staticmethod
    def _bundle_needs_resume(bundle):
        if not bundle:
            return False
        terminal = bundle.get("status") in ("rejected", "expired", "cancelled") and not bundle.get("completePending")
        if terminal:
            return False
        return bool(bundle.get("status") in ("pending", "approved") or bundle.get("credentialsSaved")
                    or bundle.get("completePending"))

    def _restore_enrollment_on_start(self, auto_resume=True):
        try:
            bundle = enroll_v21.load_pending_bundle(self.state_dir)
        except Exception as exc:
            self.enroll_state_var.set(f"本地待审状态读取失败：{str(exc)[:100]}")
            return
        progress = enroll_v21.read_public_progress(self.state_dir)
        # Prefer authoritative current bundle state over possibly stale progress file.
        if bundle:
            self._apply_enroll_progress(enroll_v21.progress_from_bundle(bundle))
        elif progress:
            self._apply_enroll_progress(progress)
        if bundle and auto_resume and self._bundle_needs_resume(bundle):
            self.enroll_state_var.set(f"已恢复上次申请 {bundle['appId'][:10]}…，正在自动恢复上线/进度…")
            self._start_enroll_poller()

    def _apply_enroll_progress(self, st):
        if not st:
            return
        code = st.get("verificationCode") or "—"
        self.enroll_code_var.set(code)
        status = st.get("status", "")
        activated = bool(st.get("activated"))
        if status == "approved":
            label = "已自动启动上线" if activated else ("已批准，恢复上线启动中（未上线）" if st.get("credentialsSaved") else "已批准，待自动上线（未上线）")
        else:
            labels = {
                "pending": "待审核/准备中（未上线）", "rejected": "已拒绝（未上线）",
                "expired": "已过期（未上线）", "cancelled": "已取消（未上线）", "none": "未申请",
            }
            label = labels.get(status, status)
        msg = st.get("message") or ""
        reason = st.get("reason") or ""
        text = f"{label} ｜ {msg}"
        if reason and reason not in msg:
            text += f" ｜ 原因：{reason}"
        if st.get("routeId"):
            text += f" ｜ 路由 {st['routeId'][:8]}…"
        self.enroll_state_var.set(text)

    def test_relay_v21(self):
        base = self.relay_base_var.get().strip()
        pin = self.relay_pin_var.get().strip().upper()
        self.run(lambda: net_v2.ping(base, tls_pin=pin, tls_url=base if pin else ""),
                 lambda ok: self.message.set("2.1 云端 v2 服务连接正常（HTTPS 校验通过）" if ok else "云端 v2 未返回预期标识"),
                 "正在测试云端 v2 HTTPS 连通性…")

    def submit_enrollment(self):
        if not self.require_consent():
            return
        if not self.scope_ok.get():
            self.message.set("请先勾选“已测试本地连接并确认只读白名单允许范围”。")
            return
        auto_svc = bool(self.auto_service_var.get())
        if auto_svc and not self.is_admin_fn():
            self.message.set("已勾选服务自启：请先用管理员权限运行（点击右侧“以管理员身份重新运行”完成 UAC 提权），再提交申请（管理员权限前置）。")
            return
        issuer_pk = self.issuer_pk_var.get().strip()
        try:
            crypto_v2.decode_key32(issuer_pk)
        except Exception:
            self.message.set("请填写部署方提供的签发方 Ed25519 公钥（issuerPublicKey，公开非秘密，也可配置在 preset-v21.json）。")
            return
        base_url = self.relay_base_var.get().strip()
        relay_pin = self.relay_pin_var.get().strip().upper()
        identity = {"hospital": self.fields["project"].get().strip(), "campus": self.fields["campus"].get().strip(),
                    "environment": self.fields["environment"].get().strip()}
        at_cfg = self.form()
        pwd = self.password()
        policy = self.policy

        self.save_form(quiet=True)

        def job():
            pub = enroll_v21.submit_enrollment(
                self.state_dir, base_url, issuer_pk, identity, at_cfg, pwd, policy,
                auto_service=auto_svc, relay_tls_pin=relay_pin,
                device_name=f"{identity['hospital']}-{identity['campus']}-助手", service_dir=self.service_dir)
            return pub

        self.run(job, self._on_enroll_submitted, "正在测试本地 Atelier、中转 HTTPS 并提交 2.1 自主接入申请…")

    def _on_enroll_submitted(self, st):
        self._apply_enroll_progress(st)
        self.message.set(f"已提交审核（申请 {st['appId'][:10]}…），请将现场核验码告知管理员；批准后本机将自动配对上线。")
        self._start_enroll_poller()

    def _start_enroll_poller(self):
        if self.enroll_thread and self.enroll_thread.is_alive():
            return
        self.enroll_stop = threading.Event()

        def loop():
            while not self.enroll_stop.is_set():
                try:
                    # Recovery always uses issuerPk pinned inside the DPAPI bundle, never editable form/preset fields.
                    res = enroll_v21.poll_once(
                        self.state_dir, service_dir=self.service_dir,
                        expected_issuer_pk=None,
                        service_backend=self.service_backend, service_activator=self.service_activator,
                        foreground_starter=self._auto_start_foreground)
                except Exception as exc:
                    res = {"status": "pending", "activated": False, "credentialsSaved": False,
                           "message": f"进度处理异常（继续重试）：{str(exc)[:160]}", "verificationCode": self.enroll_code_var.get()}
                self.enroll_events.put(res)
                status = res.get("status")
                if status in ("rejected", "expired", "cancelled", "none"):
                    return
                if status == "approved" and res.get("activated") and not res.get("completePending"):
                    return
                self.enroll_stop.wait(max(0.05, self.enroll_poll_interval))

        self.enroll_thread = threading.Thread(target=loop, daemon=True)
        self.enroll_thread.start()

    def _auto_start_foreground(self, envelope):
        with self._fg_lock:
            if self.agent_thread and self.agent_thread.is_alive():
                enroll_v21.require_same_activation(self.agent.env if self.agent else None, envelope)
                return {"mode": "foreground", "alreadyRunning": True}
            stop = threading.Event()
            agent = agent_v2.HospitalAgent(envelope, self.state_dir, heartbeat_interval=10.0, claim_interval=2.0)
            thread = threading.Thread(target=agent.run_forever, args=(stop,), daemon=True)
            self.agent_stop = stop
            self.agent = agent
            self.agent_thread = thread
            thread.start()
            return {"mode": "foreground"}

    def resume_enrollment(self, manual=False):
        bundle = enroll_v21.load_pending_bundle(self.state_dir)
        if not bundle:
            if manual:
                self.message.set("本机暂无 2.1 申请记录，请填写资料后点击“连接远程并提交审核”。")
            return
        self._apply_enroll_progress(enroll_v21.progress_from_bundle(bundle))
        if self._bundle_needs_resume(bundle):
            self._start_enroll_poller()
            if manual:
                self.message.set("已恢复自动轮询审核进度。")

    def cancel_enrollment(self):
        self.enroll_stop.set()
        self.run(lambda: enroll_v21.cancel_enrollment(self.state_dir),
                 lambda st: (self._apply_enroll_progress(st), self.message.set("已取消云端与本机待审申请，未发放工作凭据。")),
                 "正在取消待审申请…")

    def relaunch_as_admin(self):
        if os.name != "nt":
            self.message.set("仅 Windows 支持 UAC 提权重启。")
            return
        import ctypes
        try:
            if getattr(sys, "frozen", False):
                rc = ctypes.windll.shell32.ShellExecuteW(None, "runas", sys.executable, "", None, 1)
            else:
                rc = ctypes.windll.shell32.ShellExecuteW(None, "runas", sys.executable, f'"{__file__}"', None, 1)
            if rc <= 32:
                self.message.set("UAC 提权被取消或失败，请右键 EXE 选择“以管理员身份运行”。")
            else:
                self.message.set("已请求 UAC 提权新窗口（可保留或关闭当前窗口；待审状态保存在本机用户目录）。")
        except Exception as exc:
            self.message.set("提权启动失败：" + str(exc)[:160])

    def form(self):
        d = {k: v.get().strip() for k, v in self.fields.items() if k != "password"}
        if self.tls_pin and self.tls_url == d["url"]:
            d["tls_pin"], d["tls_url"] = self.tls_pin, self.tls_url
        return d

    def password(self):
        return self.fields["password"].get()

    def refresh_policy_label(self):
        d = scope_v2.policy_sha256(self.policy)
        self.policy_label.set(
            f"指纹 {d[:16]}… ｜ 精确类 {len(self.policy['classes'])} ｜ 类包 {len(self.policy['packages'])} ｜ "
            f"Web 目录 {len(self.policy['webDirs'])} ｜ 单批最多 {self.policy['maxFiles']} 文件 / {self.policy['maxBytes'] // 1024 // 1024} MiB")

    def load_policy(self):
        p = Path(self.policy_path_var.get().strip())
        try:
            policy = scope_v2.validate_policy(json.loads(p.read_text(encoding="utf-8")))
        except Exception as exc:
            self.message.set("载入策略失败：" + str(exc))
            return
        self.policy = policy
        self.policy_path = p
        self.refresh_policy_label()
        self.message.set("已载入本地白名单策略；远端下发任务不能修改该策略。")

    def edit_policy(self):
        w = tk.Toplevel(self.root)
        w.title("编辑院内本地白名单策略 JSON")
        w.geometry("680x500")
        text = scrolledtext.ScrolledText(w, font=("Consolas", 10))
        text.pack(fill="both", expand=True, padx=10, pady=10)
        text.insert("1.0", json.dumps(self.policy, ensure_ascii=False, indent=2))

        def save():
            try:
                policy = scope_v2.validate_policy(json.loads(text.get("1.0", "end")))
                p = Path(self.policy_path_var.get().strip())
                p.parent.mkdir(parents=True, exist_ok=True)
                tmp = p.with_suffix(".tmp")
                tmp.write_text(json.dumps(policy, ensure_ascii=False, indent=2), encoding="utf-8")
                os.replace(tmp, p)
            except Exception as exc:
                messagebox.showerror("策略无效", str(exc), parent=w)
                return
            self.policy = policy
            self.refresh_policy_label()
            self.message.set("本地白名单策略已保存；已注册凭据内策略指纹不变，修改范围需重新配对签发。")
            w.destroy()

        ttk.Button(w, text="校验并保存到本地策略文件", command=save).pack(pady=8)

    def pick_pair(self):
        path = filedialog.askopenfilename(parent=self.root, filetypes=[("v2 配对绑定", "*.sib2"), ("所有文件", "*.*")])
        if path:
            self.pair_path.set(path)

    def open_manual(self):
        try:
            import hospital
            win = tk.Toplevel(self.root)
            win.geometry("920x690")
            app = hospital.App(win, smoke=self.smoke)
            self.manual_windows.append((win, app))
            self.message.set("已打开原 1.2 手动接收/预览/发布窗口；旧配置不会自动开启无人值守。")
        except Exception as exc:
            self.message.set("打开 1.2 手动窗口失败：" + str(exc)[:200])

    def run(self, job, done, msg):
        if self.busy:
            return
        self.busy = True
        self.message.set(msg)

        def worker():
            try:
                self.results.put((True, job()))
            except Exception as exc:
                self.results.put((False, str(exc)[:300] or type(exc).__name__))

        def poll():
            if self.results.empty():
                self.root.after(100, poll)
                return
            ok, val = self.results.get()
            self.busy = False
            if ok:
                done(val)
            else:
                self.message.set("操作未通过：" + val)

        threading.Thread(target=worker, daemon=True).start()
        self.root.after(100, poll)

    def test_atelier(self):
        cfg = self.form()
        pwd = self.password()
        if not cfg.get("namespace") or not pwd:
            self.message.set("测试 Atelier 请填写命名空间与密码。")
            return
        self.run(lambda: exchange.test_connection(cfg, pwd),
                 lambda info: self.message.set(f"Atelier 连接成功 · API {info.get('api')} · 命名空间候选 {', '.join(info.get('namespaces', []))}"),
                 "正在测试本地 Atelier（校验证书与账号）…")

    def test_relay(self):
        try:
            pack_base = self._pair_base_url_hint()
            pin = self.relay_tls_pin
            self.run(lambda: net_v2.ping(pack_base, tls_pin=pin, tls_url=pack_base if pin else ""),
                     lambda ok: self.message.set("中转服务 v2 连接正常（HTTPS/证书校验通过）" if ok else "中转服务未返回 v2 标识"),
                     "正在测试中转服务连通性…")
        except Exception as exc:
            self.message.set("中转地址无效：" + str(exc))

    def _pair_base_url_hint(self):
        if (self.state_dir / "user-credential.bin").exists():
            try:
                return vault_v2.load_user_credentials(self.state_dir)["baseUrl"]
            except Exception:
                pass
        raise ValueError("请先完成配对注册后再测试中转连通性")

    def save_form(self, quiet=False):
        d = self.form()
        d["relay_base"] = self.relay_base_var.get().strip()
        d["issuer_pk"] = self.issuer_pk_var.get().strip()
        d["relay_pin"] = self.relay_pin_var.get().strip()
        self.state_dir.mkdir(parents=True, exist_ok=True)
        tmp = self.state_dir / "form.tmp"
        tmp.write_text(json.dumps(d, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, self.state_dir / "form.json")
        if not quiet:
            self.message.set("连接表单已保存（不含密码、私钥或令牌）。")

    def load_form(self, initial=False):
        p = self.state_dir / "form.json"
        if not p.exists():
            return
        try:
            d = json.loads(p.read_text(encoding="utf-8"))
            for k, v in self.fields.items():
                if k != "password" and isinstance(d.get(k), str):
                    v.set(d[k])
            if d.get("tls_pin") and d.get("tls_url") == d.get("url"):
                self.tls_pin, self.tls_url = d["tls_pin"], d["tls_url"]
            if isinstance(d.get("relay_base"), str) and d["relay_base"]:
                self.relay_base_var.set(d["relay_base"])
            if isinstance(d.get("issuer_pk"), str) and d["issuer_pk"] and not self.issuer_pk_var.get().strip():
                self.issuer_pk_var.set(d["issuer_pk"])
            if isinstance(d.get("relay_pin"), str):
                self.relay_pin_var.set(d["relay_pin"])
            if not initial:
                self.message.set("已载入保存的连接表单（密码需现场输入，待审恢复不需要重输密码）。")
        except Exception:
            if not initial:
                self.message.set("连接表单读取失败。")

    def require_consent(self):
        if not self.consent.get():
            self.message.set("请先勾选“我已获院内明确授权开启无人值守只读导出”。")
            return False
        return True

    def register_local(self):
        if not self.require_consent():
            return
        path = self.pair_path.get().strip()
        pin = self.pair_pin.get()
        if not path or not pin:
            self.message.set("请选择 .sib2 配对文件并输入解锁口令。")
            return
        cfg = self.form()
        pwd = self.password()
        policy = self.policy

        def job():
            raw = Path(path).read_bytes()
            pub = agent_v2.enroll_from_pairing(raw, pin, cfg, pwd, policy, state_dir=self.state_dir)
            return pub

        self.run(job, lambda pub: self.message.set(
            f"配对注册成功：设备 {pub['deviceId'][:8]}… 已绑定策略 {pub['policySha256'][:12]}…；可启动前台或交接给服务。"),
            "正在预检 Atelier/中转证书并消耗一次性配对令牌…")

    def handoff_service(self):
        if not self.require_consent():
            return
        try:
            env = vault_v2.load_user_credentials(self.state_dir)
            vault_v2.save_service_credentials(self.service_dir, env, restrict=True)
            self.message.set(f"服务凭据已交接（机器域 DPAPI + NTFS ACL 限当前用户/SYSTEM）：{self.service_dir}。凭据未离开院内。")
        except Exception as exc:
            self.message.set("服务凭据交接失败：" + str(exc))

    def forget_user(self):
        (self.state_dir / "user-credential.bin").unlink(missing_ok=True)
        self.message.set("本机用户无人值守凭据已删除（Windows 服务凭据需在卸载或停用服务处单独处理）。")

    def start_foreground(self):
        if not self.require_consent():
            return
        if self.agent_thread and self.agent_thread.is_alive():
            self.message.set("前台无人值守已在运行。")
            return
        try:
            env = vault_v2.load_user_credentials(self.state_dir)
            self.agent_stop = threading.Event()
            self.agent = agent_v2.HospitalAgent(env, self.state_dir, heartbeat_interval=10.0, claim_interval=2.0)
            self.agent_thread = threading.Thread(target=self.agent.run_forever, args=(self.agent_stop,), daemon=True)
            self.agent_thread.start()
            self.message.set("前台无人值守已启动（仅当前用户、窗口关闭即停）；凭据由当前用户 DPAPI 保护。")
        except Exception as exc:
            self.message.set("启动失败：" + str(exc))

    def stop_foreground(self):
        self.agent_stop.set()
        self.message.set("已请求停止前台无人值守循环（立即停止领取新任务）。")

    def _svc_mgr(self):
        return service_v2.ServiceManager(backend=self.service_backend, state_dir=self.service_dir)

    def _svc_action(self, fn, label):
        if fn in ("install", "enable"):
            if not self.require_consent():
                return
        mgr = self._svc_mgr()
        actions = {
            "install": lambda: mgr.install(auto_start=True), "start": mgr.start, "stop": mgr.stop,
            "disable": mgr.disable, "enable": mgr.enable, "uninstall": lambda: mgr.uninstall(purge_credentials=True),
        }
        self.run(actions[fn], lambda info: self.message.set(
            f"{label} 完成，服务当前状态：{(info or {}).get('state', 'unknown')}；运行账户：{(info or {}).get('account') or 'NT AUTHORITY\\LocalService（LocalService）'}"),
                 f"正在{label}…")

    def svc_install(self):
        self._svc_action("install", "安装并启动服务（LocalService，仅冻结 EXE）")

    def svc_start(self):
        self._svc_action("start", "启动服务")

    def svc_stop(self):
        self._svc_action("stop", "停止服务")

    def svc_disable(self):
        self._svc_action("disable", "停用服务并禁止自启")

    def svc_enable(self):
        self._svc_action("enable", "恢复服务开机自启")

    def svc_uninstall(self):
        self._svc_action("uninstall", "卸载服务")

    def refresh_service_status(self):
        mgr = self._svc_mgr()
        self.run(mgr.status, lambda info: self.message.set(
            f"服务状态：{info.get('state')}（安装={info.get('installed')}，自启={info.get('autoStart')}，禁用={info.get('disabled')}）"),
            "正在查询服务状态…")

    def _render_status(self):
        lines = []
        try:
            mgr = self._svc_mgr()
            s = mgr.status()
            acct = s.get('account') or 'NT AUTHORITY\\LocalService（LocalService）'
            lines.append(f"服务: {s.get('state')}  账户: {acct}  自启: {s.get('autoStart')}  禁用: {s.get('disabled')}")
        except Exception as exc:
            lines.append("服务: 查询受限（" + str(exc)[:50] + "）")
        st = None
        if self.agent is not None:
            st = self.agent.get_status()
        else:
            st = read_status_file(self.service_dir / "agent-status.json")
        if st:
            lines.append(
                f"Agent: {st.get('state')} 在线={st.get('online')}  环境/命名空间={self.env_label(st)}  "
                f"已完成={st.get('processedTasks')} 失败={st.get('failedTasks')}\n"
                f"最近错误: {st.get('lastError') or '无'}  任务提示: {st.get('lastTaskError') or '无'}")
        else:
            lines.append("Agent: 未运行")
        self.status_text.set("\n".join(lines))

    @staticmethod
    def env_label(st):
        return st.get("namespace", "")

    def tick(self):
        try:
            self._render_status()
        except Exception:
            pass
        try:
            while True:
                st = self.enroll_events.get_nowait()
                self._apply_enroll_progress(st)
                if st.get("status") == "approved" and st.get("activated"):
                    self.message.set(st.get("message") or "审批通过，已自动配对上线（可正常拉取）。")
                elif st.get("status") == "rejected":
                    self.message.set(f"申请被拒绝：{st.get('reason') or '未填写原因'}（云端未发放任何凭据）。")
                elif st.get("status") in ("expired", "cancelled"):
                    self.message.set(st.get("reason") or st.get("message") or "申请已结束")
        except queue.Empty:
            pass
        self._tick_id = self.root.after(1000, self.tick)

    def close(self):
        self.enroll_stop.set()
        self.agent_stop.set()
        try:
            self.root.after_cancel(self._tick_id)
        except Exception:
            pass
        self.root.destroy()


def run_smoke():
    import tempfile
    root = tk.Tk()
    root.withdraw()
    errors = []
    root.report_callback_exception = lambda t, e, tb: errors.append(e)
    with tempfile.TemporaryDirectory(prefix="si21-smoke-") as td:
        app = App(root, smoke=True, state_dir=Path(td) / "state", service_dir=Path(td) / "svc")
        try:
            app.open_manual()
            assert len(app.manual_windows) == 1
            assert "campus" in app.fields and app.fields["campus"].get() == ""
            assert app.policy["classes"] == [] and app.policy["webDirs"] == []
            assert not app.consent.get(), "unattended must default to unconsented"
            assert not app.scope_ok.get() and not app.auto_service_var.get(), "2.1 scope/service opt-in must default off"
            assert app.relay_base_var.get() == app.preset["baseUrl"] and app.preset["baseUrl"].endswith("/source-exchange/v2")
            app.save_form(quiet=True)
            saved = json.loads((app.state_dir / "form.json").read_text(encoding="utf-8"))
            assert "password" not in saved and "adminToken" not in saved
            root.update_idletasks()
            app.enroll_stop.set()
            app.agent_stop.set()
            for win, _ in app.manual_windows:
                win.destroy()
            root.after(50, root.destroy)
            root.mainloop()
            assert not errors, errors
        finally:
            try:
                root.destroy()
            except tk.TclError:
                pass
    print(json.dumps({"ok": True, "smoke": "hospital_v2", "release": "2.1"}))


def dispatch_service_if_requested(argv):
    if "--service" not in list(argv):
        return None
    import service_v2
    return service_v2.main(list(argv))


if __name__ == "__main__":
    service_rc = dispatch_service_if_requested(sys.argv[1:])
    if service_rc is not None:
        raise SystemExit(service_rc)
    if "--smoke" in sys.argv:
        run_smoke()
    else:
        root = tk.Tk()
        App(root)
        root.mainloop()
