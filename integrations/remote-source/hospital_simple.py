"""Hospital source helper with optional Windows service and the 1.2 project picker."""
import hmac
from pathlib import Path
import queue
import sys
import tempfile
import threading
import time
import tkinter as tk
from tkinter import ttk

import enroll_v21
import exchange
import net_v2
import simple_service
from simple_cert import CertificateDialog
from simple_link import Link, VERSION
from simple_profiles import Book, FIELDS, LABELS, key_for, label, normalized, validate, with_binding
from simple_widgets import box, btn, caption, heading, size_text, theme, DIM, FONT, INK, LINE, PAPER, SOFT, TEAL

BASE = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
DEFAULT_TEXT = "首次配对可留空清单，直接点「推送云端」。"


def friendly(exc):
    msg = str(exc)
    if isinstance(exc, net_v2.NetError):
        if exc.code == "TLS":
            return "云端中转的 HTTPS 连接失败，请检查这台电脑的外网和系统时间。"
        return "云端中转连接失败，" + msg.replace("\n", " ")[:85]
    if msg.startswith("院内 Web"):
        return msg
    if msg.startswith("TLS "):
        # Keep noninteractive errors short enough for the status line.
        detail = msg.split("。", 1)[0].replace("\n", " ")[:65]
        if msg.startswith(("TLS 62 ", "TLS 64 ")):
            return "院内 Web 地址与证书不匹配，请使用证书对应的服务器名。"
        if msg.startswith(("TLS 18 ", "TLS 19 ", "TLS 20 ", "TLS 21 ")):
            return "院内 Web " + detail + "。请在「编辑连接」中查看证书。"
        return "院内 Web " + detail + "。"
    if "服务器证书已变化" in msg:
        return "院内 Web 证书与原来绑定的不同，请在「编辑连接」中查看证书。"
    if "证书" in msg or "CERTIFICATE_VERIFY_FAILED" in msg:
        return "院内 Web " + msg.split("。", 1)[0][:72] + "。"
    if "HTTP 403" in msg:
        return "院内 Web 拒绝读取，请检查当前账号对目标文件的权限。"
    if "HTTP 401" in msg or "密码错误" in msg:
        return "院内 Web 登录失败，请检查账号和密码。"
    if isinstance(exc, ValueError):
        return msg.replace("\n", " ")[:115]
    if isinstance(exc, OSError):
        return "连接或文件保存失败，请检查网络和当前用户目录。"
    return "操作未完成，" + type(exc).__name__


class App:
    def __init__(self, root, book=None, preset=None, link_factory=Link, service=None):
        self.root = root
        self.book = book or Book()
        self.preset = preset or enroll_v21.load_preset(BASE)
        self.factory = link_factory
        self.service = service
        if self.service is None and sys.platform=="win32":
            self.service = simple_service.Controller()
        self.service_mode = None
        self.events = queue.Queue()
        self.busy = self.closed = self.editing = False
        self.link = self.waiting = self.job = self.batch = self.sent = None
        self.pair_code = ""
        self.session = 0
        self.identity_version = 0
        self.pair_prompt = False
        self.dialog = None
        self.after_id = None
        self.previous_stats = (0, 0)
        self.status_text = ""
        self.compact = None
        self.source = {}
        self.title = "院内源码助手"
        theme(root, self.title + "  " + VERSION, 790, 534)
        self.bar = bar = heading(root, self.title)
        self.indicator = caption(bar, "●  本地", DIM)
        self.indicator.pack(side="right")
        self.service_btn=btn(bar,"启动 Windows 服务",self.service_menu)
        self.service_options=tk.Menu(root,tearoff=False,font=(FONT,10))
        self._bottom()
        self.main = box(root, padx=24, pady=18)
        self.main.pack(fill="both", expand=True)
        self._profile()
        self._editor()
        self._preview()
        self._choose(self.book.current)
        root.bind("<Configure>",self.fit,add="+")
        self.after_id = root.after(120, self.tick)
        root.protocol("WM_DELETE_WINDOW", self.close)
        root.bind("<Control-Return>", lambda e:self.run_action(False))
        root.bind("<Control-Shift-Return>", lambda e:self.run_action(True))

    def fit(self,event):
        if event.widget != self.root:
            return
        compact = event.height < 510 * self.root.winfo_fpixels("1i") / 96
        if self.compact == compact:
            return
        self.compact = compact
        self.bar.configure(pady=6 if compact else 16)
        self.main.configure(pady=9 if compact else 18)
        self.foot.configure(pady=8 if compact else 15)
        self.section.pack_configure(pady=(9 if compact else 18,0))
        if self.form.winfo_manager():
            self.form.pack_configure(pady=(5 if compact else 12,0))

    def _bottom(self):
        wrap = box(self.root)
        wrap.pack(fill="x", side="bottom")
        tk.Frame(wrap, height=1, bg=LINE).pack(fill="x")
        self.foot = row = box(wrap, padx=24, pady=15)
        row.pack(fill="x")
        self.push = btn(row, "推送云端", lambda:self.run_action(True), "Action")
        self.push.pack(side="right")
        self.pull = btn(row, "拉取本地代码", lambda:self.run_action(False), "Soft")
        self.pull.pack(side="right", padx=(8,10))
        self.status = caption(row, "", DIM, 9, justify="left", wraplength=380)
        self.status.pack(side="left", fill="x", expand=True)
        row.bind("<Configure>", lambda e:self.status.configure(
            wraplength=max(140, e.width-self.pull.winfo_reqwidth()-self.push.winfo_reqwidth()-78)))

    def _profile(self):
        line = box(self.main)
        line.pack(fill="x")
        caption(line,"当前项目",INK,10,True).pack(side="left",padx=(0,14))
        self.edit = btn(line,"编辑连接",self.toggle_form)
        self.edit.pack(side="right",padx=(9,0))
        self.pick = ttk.Combobox(line, state="readonly", font=(FONT,10))
        self.pick.pack(side="left",expand=True,fill="x")
        self.pick.bind("<<ComboboxSelected>>", self.swap)
        self.form = box(self.main)
        self.form.columnconfigure(1,weight=1)
        self.form.columnconfigure(3,weight=1)
        self.fields, self.controls = {}, {}
        for j, k in enumerate(FIELDS[:5]+("password",)):
            r, c = divmod(j,2)
            v = tk.StringVar()
            text = "密码" if k == "password" else LABELS[j]
            caption(self.form, text, DIM, 9).grid(row=r,column=c*2,sticky="w",padx=(18 if c else 0,12))
            entry = ttk.Entry(self.form,textvariable=v,show="*" if k=="password" else "",width=14)
            entry.grid(row=r,column=c*2+1,sticky="ew",pady=3)
            self.controls[k], self.fields[k] = entry, v
            v.trace_add("write", self._on_identity)
        details = box(self.form)
        details.grid(row=3,column=0,columnspan=4,sticky="ew",pady=(2,0))
        self.certificate_btn = btn(details, "查看证书", self.certificate)
        self.certificate_btn.pack(side="right")
        self.saved_hint = caption(details, "", DIM, 9)
        self.saved_hint.pack(side="left")

    def _editor(self):
        self.section = box(self.main)
        self.section.pack(fill="both",expand=True,pady=(18,0))
        self.head = box(self.section)
        self.head.pack(fill="x",pady=(0,9))
        self.headline = caption(self.head,"源码清单",INK,10,True)
        self.headline.pack(side="left")
        self.subtitle = caption(self.head, "每行一个文件或前缀",DIM,9)
        self.subtitle.pack(side="left",padx=(12,0))
        self.templates = ttk.Combobox(self.head, state="readonly", width=16, font=(FONT,9))
        self.templates.bind("<<ComboboxSelected>>", self.choose_list)
        self.edit_list = btn(self.head,"返回清单",self.back)
        self.editor_box = tk.Frame(self.section, bg=LINE,padx=1,pady=1)
        self.editor_box.pack(fill="both", expand=True)
        self.names = tk.Text(self.editor_box, height=2,width=1,undo=True,wrap="none",bg=PAPER,
                             font=("Consolas",11),fg=INK,padx=13,pady=12,spacing3=3,bd=0,
                             highlightthickness=0,insertbackground=TEAL,selectbackground="#ccebe4",
                             selectforeground=INK,relief="flat")
        y = ttk.Scrollbar(self.editor_box,orient="vertical",command=self.names.yview)
        self.names.configure(yscrollcommand=y.set)
        y.pack(side="right",fill="y")
        self.names.pack(fill="both",expand=True)
        self.placeholder = caption(self.names, "输入类名或 Web 路径，例如 web.Demo.cls 或 csp/app/Demo.js",
                                   "#82959c",10,justify="left",wraplength=510)
        self.placeholder.bind("<Button-1>", lambda e:self.names.focus_set())
        self.names.bind("<FocusIn>",lambda e:self._focus(True))
        self.names.bind("<FocusOut>",lambda e:self._focus(False))
        self.names.bind("<<Modified>>",self._changed)
        self.names.bind("<Control-a>", self._select_all)
        self.names.bind("<Control-A>", self._select_all)
        self.names.bind("<Control-Return>", lambda e:self.run_action(False))
        self.names.bind("<Control-Shift-Return>", lambda e:self.run_action(True))

    def _preview(self):
        self.preview_box = tk.Frame(self.section, bg=LINE,padx=1,pady=1)
        self.files = tk.Listbox(self.preview_box, width=23, height=2,bg=SOFT,fg=INK,
                                bd=0,highlightthickness=0,exportselection=False,
                                selectbackground="#d9eee9", selectforeground=TEAL,activestyle="none")
        self.files.pack(side="left",fill="y",padx=(0,1))
        self.files.bind("<<ListboxSelect>>",self.show_file)
        self.view = tk.Text(self.preview_box,width=2,height=2,bd=0,highlightthickness=0,wrap="none",
                            font=("Consolas",10),bg=PAPER,fg=INK,spacing3=2,padx=12,pady=10,state="disabled")
        sy=ttk.Scrollbar(self.preview_box,command=self.view.yview)
        sx=ttk.Scrollbar(self.preview_box,orient="horizontal",command=self.view.xview)
        sy.pack(side="right",fill="y")
        sx.pack(side="bottom",fill="x")
        self.view.configure(yscrollcommand=sy.set,xscrollcommand=sx.set)
        self.view.pack(fill="both",expand=True)

    def message(self,text,color=DIM):
        self.status_text = text
        self.status.configure(text=text,fg=color)

    def _select_all(self,event):
        self.names.tag_add("sel","1.0","end-1c")
        return "break"

    def _focus(self, active):
        self.editor_box.configure(bg=TEAL if active else LINE)
        if active or self.names.get("1.0","end-1c").strip():
            self.placeholder.place_forget()
        else:
            self.placeholder.place(x=0,y=0)

    def _changed(self,event=None):
        if self.names.edit_modified():
            self.names.edit_modified(False)
            self.batch = self.sent = None
            self._focus(self.root.focus_get() == self.names)
            if self.pair_code:
                self.push.configure(state="normal" if not self.busy and self.waiting is None and self.lines() else "disabled")
            if not self.busy and not self.pair_code and not self.editing:
                self.message("推送时会自动拉取当前清单。" if self.lines() else self.idle_text())

    def lines(self):
        return list(dict.fromkeys(v.strip() for v in self.names.get("1.0","end-1c").splitlines() if v.strip()))

    def idle_text(self):
        return "已连接，等待 Orca 发送文件名。" if self.link and self.link.env else DEFAULT_TEXT

    def _config(self):
        return normalized({**self.source, **{k:v.get().strip() for k,v in self.fields.items() if k!="password"}})

    def _on_identity(self,*unused):
        if self.editing:
            return
        self.identity_version += 1
        self.batch = self.sent = None
        if self.link:
            self.stop_link()
        if unused and self.preview_box.winfo_manager():
            self.back()
        if unused and unused[0] != str(self.fields["password"]) and self.fields["password"].get():
            self.fields["password"].set("")
        cfg=self._config()
        stored=self.book.has_password(cfg)
        self.saved_hint.configure(text="密码已记住，留空即可。" if stored else "连接成功后自动记住，下一次直接用。")
        self.pick.set(label(cfg) or "新建连接")

    def _controls(self):
        frozen = self.busy or self.dialog is not None or self.waiting is not None
        enabled = "disabled" if frozen else "normal"
        self.pick.configure(state="disabled" if frozen else "readonly")
        self.templates.configure(state="disabled" if frozen else "readonly")
        for control in [self.edit, self.edit_list, self.certificate_btn, self.service_btn, self.pull, self.names, *self.controls.values()]:
            control.configure(state=enabled)
        self.push.configure(state="disabled" if frozen or (self.pair_code and not self.lines()) else "normal")

    def toggle_form(self):
        if self.busy or self.waiting is not None:
            return
        if self.form.winfo_manager():
            self.form.pack_forget()
            self.edit.configure(text="编辑连接")
        else:
            self.form.pack(before=self.section,fill="x",pady=(5 if self.compact else 12,0))
            self.edit.configure(text="收起")
        self._focus(False)

    def update_service(self,mode):
        if self.service_mode==mode:
            return
        self.service_mode=mode
        self.service_btn.pack_forget()
        if not self.service or mode is None:
            return
        label={"missing":"启动 Windows 服务", "running":"管理服务 ▾", "stopped":"Windows 服务 ▾",
               "changed":"更新服务 ▾", "transition":"服务切换中", "other":"查看服务", "unavailable":"查看服务"}
        self.service_btn.configure(text=label.get(mode,"Windows 服务"))
        self.service_btn.pack(side="right",padx=(0,14))

    def service_menu(self):
        mode=self.service_mode
        if mode=="missing":
            return self.change_service("start")
        if mode in ("unavailable","transition","other"):
            return self.message({"unavailable":"无法查询 Windows 服务，请检查本机权限。",
                                 "transition":"服务正在切换，请稍候。",
                                 "other":"本机服务已用于其他配对，当前项目继续在窗口中收发。"}[mode])
        if mode not in ("running","changed","stopped"):
            return
        menu=self.service_options
        menu.delete(0,"end")
        if mode=="stopped":
            menu.add_command(label="启动并开机自启",command=lambda:self.change_service("start"))
        else:
            menu.add_command(label="同步当前连接并重启",command=lambda:self.change_service("refresh"))
            menu.add_command(label="停止服务并取消自启",command=lambda:self.change_service("stop"))
        menu.add_separator()
        menu.add_command(label="卸载服务，保留项目配对",command=lambda:self.change_service("remove"))
        widget=self.service_btn
        try:
            menu.tk_popup(widget.winfo_rootx(),widget.winfo_rooty()+widget.winfo_height())
        finally:
            menu.grab_release()

    def change_service(self,action):
        if self.busy or self.closed or self.dialog or self.waiting is not None:
            return
        link=self.link
        if not self.service or not link or not link.env:
            self.message("请先连接已配对的项目。")
            return
        def done(mode):
            link.reader.mode=mode
            self.update_service(mode)
            self.message({"running":"服务已启动，开机自启。现在可以关闭窗口。",
                          "stopped":"服务已停用。窗口打开时仍可远程取码。",
                          "missing":"服务已卸载，配对已保留。"}[mode],TEAL)
        prompt={"start":"正在启动 Windows 服务并启用开机自启…",
                "stop":"正在停止服务并取消开机自启…",
                "remove":"正在卸载 Windows 服务…","refresh":"正在同步配置并重启服务…"}
        self.worker(prompt[action],lambda:self.service.request(action,link),done)

    def stop_link(self):
        self.update_service(None)
        if self.link:
            self.link.stop()
            self.link = None
        self.session += 1
        self.pair_prompt = False
        self.pair_code = ""
        self.previous_stats = (0,0)
        self.indicator.configure(text="●  本地",fg=DIM)

    def _projects(self):
        self.keys = self.book.project_keys()
        labels = [label(self.book.connections[k]) for k in self.keys]
        self.pick.configure(values=[(t if labels.count(t)==1 else t+" · "+self.book.connections[k]["user"])
                                    for k,t in zip(self.keys,labels)]+["＋  新建连接"])

    def swap(self,event=None):
        if not self.busy and not self.waiting:
            i = self.pick.current()
            self._choose(self.keys[i] if 0<=i<len(self.keys) else "")

    def _choose(self, key):
        self.stop_link()
        self.source = self.book.connections.get(key, {})
        self._projects()
        self.editing=True
        for k,v in self.fields.items():
            v.set(self.source.get(k,""))
        self.fields["password"].set("")
        self.editing=False
        self._on_identity()
        self.names.delete("1.0","end")
        self.names.edit_reset()
        self.names.edit_modified(False)
        self.back()
        if not self.source or not self.book.has_password(self.source):
            if not self.form.winfo_manager():
                self.toggle_form()
            self.message(DEFAULT_TEXT)
        elif self.form.winfo_manager():
            self.toggle_form()
        self._focus(False)
        if self.book.problem:
            self.message(self.book.problem,"#a04d14")
        elif self.source and self.book.auto(self.source):
            password = self.book.password(self.source)
            if password:
                self.connect(self.source,password,create=False)

    def choose_list(self,event=None):
        text = self.book.lists(self._config()).get(self.templates.get())
        if text:
            self.names.delete("1.0","end")
            self.names.insert("1.0",text)
        self.templates.set("历史清单")

    def back(self):
        self.preview_box.pack_forget()
        self.edit_list.pack_forget()
        self.editor_box.pack(fill="both",expand=True)
        self.headline.configure(text="源码清单")
        self.subtitle.configure(text="每行一个文件或前缀")
        self.templates.pack_forget()
        options = list(self.book.lists(self._config()))
        if options:
            self.templates.configure(values=options)
            self.templates.set("历史清单")
            self.templates.pack(side="right")
        self.message(self.idle_text())
        self._focus(False)
        self._controls()

    def request_trust(self, exc, push):
        # Only a typed error from the local Atelier handshake can trigger this.
        # Invalid dates, unrecognized algorithms, known-pin changes, login and
        # relay errors never get converted into first-use prompts.
        if (not isinstance(exc, exchange.HospitalCertificateError) or
                exc.verify_code not in (18,19,20,21,62,64) or
                self.book.binding(self._config()["url"]) or self.dialog):
            return False
        self.certificate(push)
        return True

    def certificate(self, resume=None):
        if self.closed or self.busy or self.dialog or self.waiting is not None:
            return
        cfg = self._config()
        url = cfg["url"]
        try:
            if exchange._endpoint(url).scheme != "https":
                raise ValueError("请先填写院内 HTTPS Web 地址。")
        except ValueError:
            self.message("请先核对院内 HTTPS Web 地址。", "#a04d14")
            return
        identity = self.identity_version
        names = self.lines()
        binding = self.book.binding(url)
        previous = binding[1] if binding else cfg.get("tls_pin")
        if not previous and resume is None:
            try:
                previous = self.book.for_action(cfg).get("tls_pin")
            except ValueError:
                # Viewing a certificate requires only an address, no password.
                pass

        def unchanged():
            return (not self.closed and self.identity_version == identity
                    and self._config() == cfg and (resume is None or names == self.lines()))

        def stale():
            self.message("连接或清单已改变，请重新操作。", "#a04d14")

        def close_dialog():
            dialog, self.dialog = self.dialog, None
            if dialog:
                dialog.destroy()
            self._controls()

        def cancel():
            close_dialog()
            self.message("已关闭证书窗口。" if resume is None else "已取消，没有继续本次操作。")

        def display(info):
            if not unchanged():
                return stale()
            pin = info["fingerprint"].upper()
            if resume is None:
                action = ""
            elif not resume:
                action = "继续拉取"
            else:
                action = "继续推送" if names else "继续配对"

            def save(live):
                if not unchanged():
                    return stale()
                if not hmac.compare_digest(live["fingerprint"].upper(), pin):
                    self.message("院内 Web 证书在核对期间发生变化，未保存，请重新查看。", "#a04d14")
                    return
                self.book.confirm_certificate(url, pin)
                if self.link:
                    self.link.refresh_certificate(self.book.binding(url))
                if resume is not None:
                    self.run_action(resume)
                else:
                    if self.service_mode in ("running","changed"):
                        self.message("已记住证书，请在「更新服务」中同步当前连接。",TEAL)
                    else:
                        self.message("已记住此地址的院内证书。",TEAL)

            def accept():
                if not self.dialog:
                    return
                close_dialog()
                if not unchanged():
                    return stale()
                # Recheck the same leaf without credentials before persisting.
                # The regular pinned client checks it again on every socket.
                self.worker("正在核对院内证书…",lambda:exchange.inspect_certificate(url),save)

            self.message("请核对院内 Web 证书。")
            self.dialog = CertificateDialog(self.root,url,info,previous,action,accept,cancel)
            self._controls()

        self.worker("正在读取院内 Web 证书…",lambda:exchange.inspect_certificate(url),display)

    def run_action(self, push):
        if self.closed or self.busy or self.dialog or self.waiting is not None:
            return "break"
        try:
            original = validate(self._config())
            cfg = self.book.for_action(original)
            # Only use a password already saved for the selected account/project.
            pwd = self.book.password(original, self.fields["password"].get())
            if not pwd:
                raise ValueError("请填写密码。")
        except ValueError as exc:
            if not self.form.winfo_manager():
                self.toggle_form()
            self.message(friendly(exc),"#a04d14")
            return "break"
        names = self.lines()
        if not names:
            if push and not self.link:
                self.connect(cfg,pwd,create=True)
            elif push:
                self.message(self.idle_text())
            else:
                self.names.focus_set()
                self.message("请输入要拉取的文件名或选择历史清单。")
            return "break"
        if push and self.batch and self.batch[:2] == (cfg,names):
            if self.sent is self.batch[2]:
                self.message("这批已推送。要发送更新的内容，请先重新拉取。", TEAL)
            else:
                self.offer(cfg,pwd,self.batch[2])
            return "break"

        def fetched(files):
            self._remember(cfg,pwd,names=names)
            self.batch = (cfg,names,files)
            self.show_preview(files)
            if push:
                self.offer(cfg,pwd,files)
            else:
                self.message(f"已拉取 {len(files)} 个文件，尚未推送。",TEAL)
        endpoint = with_binding(cfg,self.book.binding(cfg["url"]))
        self.worker("正在拉取代码…",lambda:exchange.fetch(endpoint,pwd,names),fetched,
                    trust_action=push)
        return "break"

    def _remember(self, cfg, pwd, names=None, online=None):
        self.book.remember(cfg,pwd,names=None if names is None else "\n".join(names),online=online)
        self.source = cfg
        key = key_for(cfg)
        self.editing = True
        self.fields["password"].set("")
        self.editing = False
        self.saved_hint.configure(text="密码已记住，留空即可。")
        self._projects()
        self.pick.current(self.keys.index(key))
        if self.form.winfo_manager():
            self.form.pack_forget()
            self.edit.configure(text="编辑连接")

    def show_preview(self,files):
        self.editor_box.pack_forget()
        self.templates.pack_forget()
        self.headline.configure(text="本地预览")
        self.subtitle.configure(text=f"{len(files)} 个文件  ·  {size_text(sum(map(len,files.values())))}")
        self.edit_list.pack(side="right")
        self.preview_box.pack(fill="both",expand=True)
        self.files.delete(0,"end")
        for name in files:
            self.files.insert("end", "  "+name.rsplit("/",1)[-1])
        self.files.selection_set(0)
        self.show_file()

    def show_file(self,event=None):
        if not self.batch or not self.files.curselection():
            return
        files = self.batch[2]
        name = list(files)[self.files.curselection()[0]]
        data = files[name]
        try:
            encoding, content = exchange.decode_text(data)
            preview = content[:150000]
            if len(content)>150000:
                preview += "\n…预览已截短，发送时保留完整文件。"
        except UnicodeError:
            encoding, preview = "原始字节","无法识别文本编码，仍可发送原始文件。"
        self.view.configure(state="normal")
        self.view.delete("1.0","end")
        self.view.tag_configure("name",foreground=TEAL)
        self.view.insert("end",f"{name}   ·   {encoding.upper()}   ·   {size_text(len(data))}\n\n", "name")
        self.view.insert("end",preview)
        self.view.configure(state="disabled")

    def offer(self,cfg,password,files):
        self.waiting=files
        if self.link and self.link.env:
            self.send_pending()
        elif not self.link:
            self.connect(cfg,password,create=True)
        else:
            self._controls()
            self.message("配对成功后会自动推送这批代码。")

    def send_pending(self):
        files=self.waiting
        if not files or self.busy:
            return
        link=self.link
        self.waiting=None
        def done(result):
            self.sent=files
            if result.get("status")=="confirmed":
                self.message("对方已经收取这批代码。",TEAL)
            elif result.get("retention")=="until_ack" and result.get("expiresAt") is None:
                self.message(f"已推送 {len(files)} 个文件，云端保留至收取。",TEAL)
            elif result.get("expiresAt"):
                until=time.strftime("%m-%d %H:%M",time.localtime(result["expiresAt"]))
                self.message(f"已推送 {len(files)} 个文件，旧中转保留至 {until}。",TEAL)
            else:
                self.message(f"已推送 {len(files)} 个文件。",TEAL)
        self.worker("正在推送到云端…",lambda:link.send(files),done)

    def worker(self, label, work, done, *, trust_action=None):
        self.busy = True
        self._controls()
        self.message(label)
        events=self.events
        def target():
            try:
                result = work()
            except Exception as exc:
                events.put(("result",None,(exc,None)))
            else:
                events.put(("result",None,(None,result)))
        self.job=(done,trust_action)
        threading.Thread(target=target,daemon=True,name="local-source").start()

    def connect(self,cfg,pwd,create):
        self.stop_link()
        # Only a user-requested, empty-list pairing may continue as a new
        # pairing on first trust. Never turn an automatic reconnect into a push.
        self.pair_prompt = create and self.waiting is None
        self.busy = True
        self._controls()
        self.message("正在连接…")
        self.indicator.configure(text="●  连接中",fg=DIM)
        sink, session = self.events, self.session
        self.link = self.factory(self.book.state(cfg),self.preset,cfg,pwd,
                                 lambda k,v:sink.put((k,session,v)), binding=self.book.binding(cfg["url"]),
                                 service=self.service)
        self.link.start(create=create)

    def event(self,k,seq,value):
        if seq is not None and seq!=self.session:
            return
        if k=="result":
            exc,result=value
            callback,trust_action=self.job
            self.job=None
            self.busy=False
            self._controls()
            if exc:
                self.waiting=None
                if trust_action is not None and self.request_trust(exc,trust_action):
                    return
                self.message(friendly(exc),"#ab4e21")
            elif callback:
                callback(result)
        elif k=="pairing":
            self.pair_prompt=False
            if self.pair_code != value or not self.pair_code:
                self.pair_code=value
                self._remember(self.link.cfg,self.link.password,online=True)
                self.indicator.configure(text="配对码  "+value,fg="#9b5517")
                self.message("在电脑上打开「云端收件」→「配对医院」。" + ("配对后自动推送。" if self.waiting else ""))
                self.busy=False
        elif k=="connected":
            self.pair_prompt=False
            self.pair_code=""
            self._remember(self.link.cfg,self.link.password,online=True)
            binding=self.book.binding(self.link.cfg["url"])
            if binding:
                self.link.refresh_certificate(binding)
            self.indicator.configure(text="●  已配对",fg=TEAL)
            self.update_service(self.link.reader.mode)
            if self.job is None:
                self.busy=False
                if self.sent is None:
                    self.message("服务运行中，关掉窗口也能远程取码。" if self.service_mode=="running" else
                                 "已连接。启动 Windows 服务后可关闭窗口，开机自动运行。",TEAL)
                self.send_pending()
        elif k=="error":
            retry_pairing=self.pair_prompt and not self.lines()
            self.stop_link()
            self.waiting=None
            if not self.job:
                self.busy=False
                if retry_pairing and self.request_trust(value,True):
                    return
            self.message(friendly(value),"#a04d14")
        self._controls()

    def tick(self):
        if self.closed:
            return
        try:
            while not self.events.empty():
                self.event(*self.events.get_nowait())
            if self.link and self.link.agent:
                state=self.link.agent.get_status()
                text,fg=("●  自动收发中",TEAL) if state["online"] else (
                    ("●  已停用",DIM) if state["state"]=="disabled" else ("●  正在连接",DIM))
                self.update_service(self.link.reader.mode)
                if self.service_mode=="running":
                    text,fg="●  服务运行中",TEAL
                elif self.service_mode=="changed":
                    text,fg="●  服务待同步","#a04d14"
                elif self.service_mode=="transition":
                    text,fg="●  切换中",DIM
                if text!=self.indicator.cget("text"):
                    self.indicator.configure(text=text,fg=fg)
                stats=state["processedTasks"],state["failedTasks"]
                if stats!=self.previous_stats and not self.busy:
                    if stats[1]>self.previous_stats[1]:
                        self.message("自动取码未完成，请检查入口文件和命名空间。","#a04d14")
                    else:
                        self.message("已自动取码并发送至 Orca。",TEAL)
                    self.previous_stats=stats
        except Exception as exc:
            self.busy=False
            self.waiting=None
            self._controls()
            self.message(friendly(exc),"#a04d14")
        finally:
            self.after_id=self.root.after(150,self.tick)

    def close(self):
        self.closed=True
        if self.dialog:
            self.dialog.destroy()
            self.dialog=None
        if self.after_id:
            self.root.after_cancel(self.after_id)
        self.stop_link()
        self.root.destroy()


def smoke():
    with tempfile.TemporaryDirectory(prefix="hospital-simple-") as tmp:
        root=tk.Tk()
        root.withdraw()
        app=App(root,Book(Path(tmp),Path(tmp)))
        root.update_idletasks()
        assert app.form.winfo_manager() and not app.link
        assert app.preset["baseUrl"].startswith("https://") and len(app.preset["issuerPublicKey"])==44
        assert app.lines()==[] and not app.book.file.exists()
        assert app.pull["text"]=="拉取本地代码" and app.push["text"]=="推送云端"
        assert app.certificate_btn["text"]=="查看证书"
        assert app.service_btn["text"]=="启动 Windows 服务" and not app.service_btn.winfo_manager()
        assert simple_service.dispatch(["--service"],BASE)==2
        dialog=CertificateDialog(root,"https://demo.invalid",{"fingerprint":"A1"*32},
                                 None,"继续拉取",lambda:None,lambda:None)
        assert dialog.confirm["text"]=="已核对，继续拉取" and dialog.choose["text"]=="选择证书文件比对"
        dialog.destroy()
        app.close()


if __name__ == "__main__":
    service_exit=simple_service.dispatch(sys.argv[1:],BASE)
    if service_exit is not None:
        raise SystemExit(service_exit)
    if "--smoke" in sys.argv:
        smoke()
    else:
        root=tk.Tk()
        app=App(root)
        root.mainloop()
