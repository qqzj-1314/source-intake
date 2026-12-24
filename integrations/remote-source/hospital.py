"""Portable, foreground-only hospital publisher. No remote database commands."""
import sys
import json
import ssl
import queue
import threading
import time
from pathlib import Path
import tkinter as tk
from tkinter import ttk, messagebox, simpledialog, scrolledtext
import exchange
import vault
from exchange import fetch, prepare, transfer

HOME = Path(sys.executable if getattr(sys,"frozen",False) else __file__).resolve().parent
CONFIG = HOME/"院内连接.json"
BINDING = HOME/"发布绑定.sib"
TEMPLATES = HOME/"导出模板.json"
FIELDS = [("project","医院项目"),("environment","环境名称"),("url","Web 地址"),("namespace","命名空间"),("user","账号"),("password","密码")]

def inspect_certificate(url):
    return exchange.inspect_certificate(url)

def test_connection(config,password):
    return exchange.test_connection(config,password)

class App:
    def __init__(self, root, smoke=False):
        self.root=root
        self.busy=False
        self.active=None
        self.results=queue.Queue()
        self.tls_pin=None
        self.tls_url=None
        self.cert_info=None
        self.cert_url=""
        self.cert_dialog=None
        self.bind_confirm=None
        self.bind_btn=None
        self.ns_candidates=[]
        self.test_seq=0
        self._suppress_url_trace=False
        root.title("院内源码助手 1.2  /   Caché · IRIS")
        root.geometry("920x%d"%max(610,min(710,root.winfo_screenheight()-85)))
        root.minsize(810,610)
        root.configure(bg="#eef3f5")
        root.option_add("*Font",("Microsoft YaHei UI",10))
        style=ttk.Style()
        style.theme_use("clam")
        style.configure("TButton",padding=(10,6),font=("Microsoft YaHei UI",10))
        style.configure("Accent.TButton",foreground="white",background="#00685e",borderwidth=0)
        style.map("Accent.TButton",background=[("disabled","#92aaa8"),("active","#00564c")])
        style.configure("TEntry",padding=5)
        banner=tk.Frame(root,bg="#123c42",padx=20,pady=10)
        banner.pack(fill="x")
        tk.Label(banner,text="院内源码助手 1.2",font=("Microsoft YaHei UI",15,"bold"),bg="#123c42",fg="white").pack(side="left")
        tk.Label(banner,text="只读导出    /    授权 15 分钟",bg="#123c42",fg="#b3e7de").pack(side="right")
        body=tk.Frame(root,bg="white",padx=16,pady=10)
        body.pack(fill="both",expand=True,padx=12,pady=10)
        self.body=body
        def title(s):
            tk.Label(body,text=s,bg="white",fg="#133c42",font=("Microsoft YaHei UI",11,"bold")).pack(anchor="w",pady=(2,4))

        # Bottom-anchored status and actions stay reachable on small screens.
        self.message=tk.StringVar(value="未授权。读取和预览均在院内完成。")
        tk.Label(body,textvariable=self.message,wraplength=800,anchor="w",justify="left",bg="#e9f5f2",fg="#115950",padx=12,pady=8).pack(side="bottom",fill="x",pady=(6,0))
        foot=tk.Frame(body,bg="white")
        foot.pack(side="bottom",fill="x",pady=(6,0))
        self.start=ttk.Button(foot,text="读取并预览",style="Accent.TButton",command=self.read)
        self.start.pack(side="right")
        self.stop=ttk.Button(foot,text="结束授权",state="disabled",command=self.end)
        self.stop.pack(side="left")
        self.clock=tk.StringVar()
        tk.Label(foot,textvariable=self.clock,bg="white",fg="#00685e").pack(side="left",padx=6)

        title("01   连接院内 Web 服务")
        bar=tk.Frame(body,bg="white")
        bar.pack(fill="x")
        self.profiles={}
        if not smoke and CONFIG.exists():
            try:
                self.profiles=json.loads(CONFIG.read_text(encoding="utf-8"))
                if not isinstance(self.profiles,dict) or not all(isinstance(v,dict) for v in self.profiles.values()):
                    raise ValueError()
            except Exception:
                self.profiles={}
                messagebox.showwarning("连接配置","无法读取院内连接.json，请检查文件后再保存。")
        self.pick=ttk.Combobox(bar,state="readonly",values=list(self.profiles))
        self.pick.pack(side="left",expand=True,fill="x")
        self.pick.bind("<<ComboboxSelected>>",self.load)
        ttk.Button(bar,text="保存连接及清单",command=self.save).pack(side="left",padx=(8,0))
        ttk.Button(bar,text="忘记密码",command=self.forget).pack(side="left",padx=(8,0))
        ttk.Button(bar,text="清空表单",command=self.clear).pack(side="left",padx=(8,0))

        box=tk.Frame(body,bg="white")
        box.pack(fill="x",pady=4)
        box.columnconfigure(1,weight=3)
        box.columnconfigure(3,weight=2)
        self.fields={}
        for i,(key,label) in enumerate(FIELDS):
            r,c=divmod(i,2)
            tk.Label(box,bg="white",text=label,fg="#35545b").grid(row=r,column=c*2,padx=(0 if c==0 else 12,8),sticky="w")
            var=tk.StringVar()
            self.fields[key]=var
            if key=="namespace":
                self.namespace_box=ttk.Combobox(box,textvariable=var,values=self.ns_candidates,width=20)
                self.namespace_box.grid(row=r,column=c*2+1,sticky="ew",pady=2)
            else:
                ttk.Entry(box,textvariable=var,show="*" if key=="password" else "",width=20).grid(row=r,column=c*2+1,sticky="ew",pady=2)

        self.tls_status=tk.StringVar(value="证书指纹绑定：未绑定（默认使用系统 TLS 校验）")
        tk.Label(body,textvariable=self.tls_status,bg="white",fg="#35545b",anchor="w",justify="left",wraplength=820).pack(fill="x",pady=(4,0))
        tls_bar=tk.Frame(body,bg="white")
        tls_bar.pack(fill="x",pady=3)
        ttk.Button(tls_bar,text="查看证书",command=self.inspect_cert).pack(side="left")
        ttk.Button(tls_bar,text="核对后绑定",command=self.open_bind_dialog).pack(side="left",padx=(6,0))
        ttk.Button(tls_bar,text="解除绑定",command=self.unbind_tls).pack(side="left",padx=(6,0))
        ttk.Button(tls_bar,text="测试连接",style="Accent.TButton",command=self.test_conn).pack(side="left",padx=(12,0))
        self.test_status=tk.StringVar(value="测试连接免填命名空间和源码，后台执行并获取命名空间候选。")
        tk.Label(tls_bar,textvariable=self.test_status,bg="white",fg="#35545b",anchor="w",justify="left",wraplength=420).pack(side="left",padx=(10,0),fill="x",expand=True)
        self.password_note=tk.StringVar(value="测试成功或保存连接后，当前 Windows 用户可复用密码。自签名证书须独立核对指纹后绑定。")
        tk.Label(body,textvariable=self.password_note,bg="white",fg="#516972",wraplength=800,justify="left").pack(anchor="w")

        title("02   指定源码   ·   每行一个类名、Web 路径或文件名前缀")
        self.templates={}
        if not smoke and TEMPLATES.exists():
            try:
                items=json.loads(TEMPLATES.read_bytes())
                if not isinstance(items,dict) or not all(isinstance(v,str) for v in items.values()):
                    raise ValueError()
                self.templates=items
            except (ValueError,OSError):
                self.message.set("导出模板.json 读取失败，请检查模板。")
        actions=ttk.Frame(body)
        actions.pack(fill="x",pady=(0,4))
        self.template=ttk.Combobox(actions,width=14,state="readonly",values=list(self.templates))
        self.template.pack(side="left",fill="x",expand=True)
        for label,fn in [("套用",self.apply_template),("存为模板",self.save_template),("删除模板",self.delete_template),
                         ("接收清单",self.receive),("展开匹配",lambda:self.read(True))]:
            ttk.Button(actions,text=label,command=fn).pack(side="left",padx=(4,0))
        self.names=scrolledtext.ScrolledText(body,height=4,font=("Consolas",10),wrap="none",relief="solid",borderwidth=1,padx=8,pady=6)
        self.names.pack(fill="both",expand=True)
        tk.Label(body,text="示例  web.Demo.cls  或  imedical/web/csp/dhcem*     ·    匹配当前目录 CSP / JS / CSS，展开后可编辑",bg="white",fg="#516972").pack(anchor="w",pady=(2,0))

        self.fields["url"].trace_add("write",self.on_url_change)
        for k in ("user","project","environment"):
            self.fields[k].trace_add("write",self.identity_changed)
        if len(self.profiles)==1:
            self.pick.current(0)
            self.load()
        root.protocol("WM_DELETE_WINDOW",self.close)
        self.tick()

    def identity_changed(self,*args):
        if not self._suppress_url_trace:
            self.test_seq+=1
            self.fields["password"].set("")
            self.password_hint()

    def password_hint(self):
        self.password_note.set("已记住当前连接的密码，留空自动使用。输入新密码可更新。" if
            (vault.DIR/vault.account(self.form())).exists() else "测试成功或保存连接后，当前 Windows 用户可复用密码。自签名证书须独立核对指纹后绑定。")

    def password(self,cfg):
        try:
            pwd=self.fields["password"].get() or vault.studio(cfg)
        except (ValueError,OSError):
            return self.message.set("无法读取已保存的密码，请重新输入。")
        if not pwd:
            return self.message.set("请先输入数据库密码。")
        return pwd

    def remember(self,cfg,pwd):
        if not pwd or not cfg["url"] or not cfg["user"]:
            return ""
        try:
            vault.write(vault.account(cfg),pwd.encode())
            if vault.account(cfg)==vault.account(self.form()):
                self.password_hint()
            return "密码已由 Windows 加密保存。"
        except (ValueError,OSError):
            return "密码保存失败，请检查 Windows 账户或目录权限。"

    def forget(self):
        if self.busy: return
        self.fields["password"].set("")
        try:
            vault.forget(self.form())
            self.password_hint()
            self.message.set("当前连接的密码已清除。")
        except OSError:
            self.message.set("清除失败，请检查权限。")

    def replace_names(self,s):
        self.names.delete("1.0","end")
        self.names.insert("1.0",s)

    def apply_template(self):
        if self.template.get() in self.templates and not self.busy:
            self.replace_names(self.templates[self.template.get()])

    def store_templates(self,items,name):
        try:
            temp=TEMPLATES.with_suffix(".tmp")
            temp.write_bytes(exchange.pack(items))
            temp.replace(TEMPLATES)
            self.templates=items
            self.template.configure(values=list(items))
            self.template.set(name)
            self.message.set("已更新本机导出模板。")
        except OSError:
            self.message.set("模板保存失败，请检查程序目录写入权限。")

    def save_template(self):
        if self.busy: return
        content=self.form()["names"]
        try:
            exchange.check_patterns([s.strip() for s in content.splitlines() if s.strip()])
        except ValueError as e:
            return self.message.set(str(e))
        name=(simpledialog.askstring("保存模板","模板名称",initialvalue=self.template.get(),parent=self.root) or "").strip()
        if not name: return
        if name in self.templates and not messagebox.askyesno("覆盖模板","替换模板 "+name+"？"): return
        self.store_templates(self.templates|{name:content},name)

    def delete_template(self):
        name=self.template.get()
        if name in self.templates and messagebox.askyesno("删除模板","删除 "+name+"？"):
            self.store_templates({k:v for k,v in self.templates.items() if k!=name},"")

    def receive(self):
        if self.busy: return
        cfg=self.form()
        if not cfg["project"] or not cfg["namespace"]:
            return self.message.set("先选择医院项目和命名空间，再接收清单。")
        def done(items):
            if self.form()!=cfg:
                return self.message.set("连接或清单已变更，请重新接收。")
            self.replace_names("\n".join(items))
            self.message.set("已载入 %d 条需求，尚未读取数据库。请核对环境和源码范围。"%len(items))
        self.run(lambda:exchange.receive(cfg,*vault.pair(BINDING)),done,"正在接收清单，将替换输入框内容…")

    def paired_binding(self):
        pin=self.tls_pin
        url=self.tls_url
        if isinstance(pin,str) and isinstance(url,str) and pin and url and url==self.fields["url"].get().strip():
            return url,pin
        return None,None

    def form(self):
        data={k:v.get().strip() for k,v in self.fields.items() if k!="password"} | {"names":self.names.get("1.0","end").strip()}
        url,pin=self.paired_binding()
        if url and pin:
            data["tls_url"]=url
            data["tls_pin"]=pin
        return data

    def apply_tls_from_profile(self,data):
        pin=data.get("tls_pin")
        url=data.get("tls_url")
        if isinstance(pin,str) and isinstance(url,str) and pin and url==data.get("url","") and url==self.fields["url"].get().strip():
            self.tls_pin=pin.upper()
            self.tls_url=url
        else:
            self.tls_pin=None
            self.tls_url=None
        self.update_tls_label()

    def on_url_change(self,*_args):
        if self._suppress_url_trace:
            return
        self.test_seq+=1
        self.fields['password'].set('')
        had_pin=bool(self.tls_pin or self.tls_url)
        self.tls_pin=None
        self.tls_url=None
        self.cert_info=None
        self.ns_candidates=[]
        self.password_hint()
        self.namespace_box.configure(values=[])
        self.tls_status.set("证书指纹绑定：未绑定（默认使用系统 TLS 校验）")
        if had_pin:
            self.test_status.set("地址已变更，原证书绑定与命名空间候选已清除。")
        else:
            self.test_status.set("测试连接免填命名空间和源码，后台执行并获取命名空间候选。")

    def load(self,event=None):
        self.test_seq+=1
        data=self.profiles.get(self.pick.get(),{})
        self._suppress_url_trace=True
        try:
            for k,v in self.fields.items():
                v.set(data.get(k,"") if k!="password" else "")
        finally:
            self._suppress_url_trace=False
        self.names.delete("1.0","end")
        self.names.insert("1.0",data.get("names",""))
        self.cert_info=None
        self.apply_tls_from_profile(data)
        self.password_hint()
        saved_ns=data.get("namespace","").strip()
        self.ns_candidates=[saved_ns] if saved_ns else []
        self.namespace_box.configure(values=self.ns_candidates)
        self.test_status.set("已载入保存的连接配置；可点“测试连接”刷新命名空间候选。")

    def update_tls_label(self):
        if self.tls_pin and self.tls_url:
            self.tls_status.set("已绑定证书指纹（仅限 %s）：\n%s"%(self.tls_url,self.tls_pin))
        else:
            self.tls_status.set("证书指纹绑定：未绑定（默认使用系统 TLS 校验）")

    def clear(self):
        self.pick.set("")
        self.load()

    def connection_payload(self):
        return self.form()

    def valid_url(self,show_error=True):
        url=self.fields["url"].get().strip()
        if not url or "@" in url or "?" in url or not (url.startswith("https://") or url.startswith("http://127.0.0.1") or url.startswith("http://localhost")):
            if show_error:
                self.message.set("请填写有效 Web 地址（HTTPS，不含账号或查询参数；仅本机回环可用 HTTP）。")
            return None
        return url

    def inspect_cert(self):
        if self.busy:
            return
        url=self.valid_url()
        if not url:
            return
        seq=self.test_seq
        self.run(lambda:inspect_certificate(url),lambda info:self.show_cert(url,info,seq),"正在无凭据读取证书（未发送账号密码）…",fail=lambda err:self.cert_failed(err,seq,url))

    def cert_failed(self,err,seq,url):
        if seq==self.test_seq and self.fields["url"].get().strip()==url:
            self.cert_info=None
            self.test_status.set('证书读取失败，请查看下方提示')
            self.message.set("查看证书失败："+str(err))

    def open_bind_dialog(self):
        if self.busy: return
        if self.cert_info and self.cert_url==self.fields["url"].get().strip():
            return self.show_cert(self.cert_url,self.cert_info,self.test_seq)
        self.inspect_cert()

    def show_cert(self,url,info,seq,fail=None):
        if seq!=self.test_seq or self.fields["url"].get().strip()!=url:
            return
        self.cert_info=info
        self.cert_url=url
        if self.cert_dialog and self.cert_dialog.winfo_exists():
            self.cert_dialog.destroy()
        w=tk.Toplevel(self.root)
        self.cert_dialog=w
        w.title("查看服务证书 · 与院方独立核实后绑定")
        w.geometry("780x470")
        w.minsize(680,380)
        w.transient(self.root)
        w.grab_set()
        text=scrolledtext.ScrolledText(w,height=14,font=("Microsoft YaHei UI",10),wrap="word",relief="solid",borderwidth=1,padx=10,pady=8)
        text.pack(fill="both",expand=True,padx=14,pady=10)
        lines=[
            "请通过电话等独立渠道向院方管理员核对以下证书 SHA-256 指纹、域名/地址与有效期，勿仅凭当前页面信息绑定。",
            "",
            "服务地址 host:   %s"%info.get("host",""),
            "SHA-256 指纹:   %s"%info.get("fingerprint",""),
            "颁发对象 Subject: %s"%info.get("subject",""),
            "颁发机构 Issuer:  %s"%info.get("issuer",""),
            "有效期截止:      %s"%info.get("expires",""),
            "",
            "绑定后仅对完全相同的 Web 地址（含端口与前缀）生效；连接时先核对指纹与有效期再发送账号密码。切换地址会自动解除绑定。",
        ]
        text.insert("1.0","\n".join(lines))
        text.configure(state="disabled")
        self.bind_confirm=tk.BooleanVar(value=False)
        check=ttk.Checkbutton(w,text="我已通过独立渠道与院方核对以上 SHA-256 指纹和有效期，确认无误",variable=self.bind_confirm,command=self.update_bind_state)
        check.pack(anchor="w",padx=16,pady=4)
        footer=ttk.Frame(w,padding=(14,8))
        footer.pack(fill="x")
        ttk.Button(footer,text="关闭",command=w.destroy).pack(side="left")
        self.bind_btn=ttk.Button(footer,text="确认绑定到此 Web 地址",style="Accent.TButton",state="disabled",command=self.confirm_bind)
        self.bind_btn.pack(side="right")

    def update_bind_state(self):
        if self.bind_btn:
            self.bind_btn.configure(state="normal" if self.bind_confirm.get() else "disabled")

    def confirm_bind(self):
        if not self.bind_confirm or not self.bind_confirm.get():
            return messagebox.showinfo("尚未核对","请先勾选确认已与院方独立核实证书指纹",parent=self.cert_dialog)
        url=self.fields["url"].get().strip()
        info=self.cert_info
        fp=str((info or {}).get("fingerprint","")).upper()
        if not info or url!=self.cert_url or len(fp)!=64 or not all(c in "0123456789ABCDEF" for c in fp):
            self.unbind_tls()
            if self.cert_dialog and self.cert_dialog.winfo_exists():
                self.cert_dialog.destroy()
            return messagebox.showerror("无法绑定","Web 地址已变化或证书指纹格式无效，请重新查看证书",parent=self.root)
        self.tls_pin=fp
        self.tls_url=url
        self.update_tls_label()
        self.password_hint()
        self.message.set("已绑定当前 Web 地址，请保存连接。")
        if self.cert_dialog and self.cert_dialog.winfo_exists():
            self.cert_dialog.destroy()

    def unbind_tls(self):
        if self.busy: return
        self.tls_pin=None
        self.tls_url=None
        self.cert_info=None
        self.update_tls_label()
        self.identity_changed()
        self.message.set("已解除证书指纹绑定，恢复默认系统 TLS 校验。保存连接后写入配置。")

    def test_conn(self):
        if self.busy:
            return
        url=self.valid_url()
        if not url:
            return
        cfg=self.connection_payload()
        pwd=self.password(cfg)
        if not pwd: return
        seq=self.test_seq
        self.test_status.set("正在后台测试连接…")
        def done(result):
            if seq!=self.test_seq or self.fields["url"].get().strip()!=url:
                return
            raw_ns=result.get("namespaces") or []
            seen=set()
            names=[]
            for item in raw_ns:
                if isinstance(item,str) and item.strip() and item.strip() not in seen:
                    seen.add(item.strip())
                    names.append(item.strip())
            self.ns_candidates=names
            current=self.fields["namespace"].get().strip()
            self.namespace_box.configure(values=names)
            selected=next((n for n in names if n.upper()==current.upper()),None)
            if selected:
                self.fields["namespace"].set(selected)
                note="已保留 "+selected+"。"
            elif not names:
                note="服务器未返回候选，请核对权限或手动填写命名空间。"
            elif current:
                self.fields["namespace"].set("")
                note="原命名空间未在返回列表中，请重新选择。"
            elif len(names)==1:
                self.fields["namespace"].set(names[0])
                note="已选 "+names[0]+"。"
            else:
                note="请从下拉框选择命名空间。"
            self.test_status.set("连接成功 · API %s · %d 个命名空间"%(result.get("api","?"),len(names)))
            self.message.set("%s\n%s%s"%(result.get("version","版本未知"),note,self.remember(cfg,pwd)))
        def failed(err):
            if seq!=self.test_seq or self.fields["url"].get().strip()!=url:
                return
            self.namespace_box.configure(values=[])
            self.ns_candidates=[]
            self.test_status.set('测试失败，请查看下方提示')
            self.message.set("测试连接失败："+str(err))
        self.run(lambda:test_connection(cfg,pwd),done,"正在后台测试连接（先校验证书与指纹，再发送账号密码）…",fail=failed)

    def save(self):
        data=self.form()
        if not all(data[k] for k in ("project","environment","namespace","url")):
            return messagebox.showinfo("保存连接","请填写项目、环境、命名空间和地址")
        label=" / ".join(data[k] for k in ("project","environment","namespace"))
        if label in self.profiles and not messagebox.askyesno("更新连接","更新 "+label+" 的配置和清单？"):
            return
        if "@" in data["url"] or "?" in data["url"]:
            return messagebox.showerror("地址有误","地址不能包含账号、口令或查询参数")
        self.profiles[label]=data
        try:
            tmp=CONFIG.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.profiles,ensure_ascii=False,indent=2),encoding="utf-8")
            tmp.replace(CONFIG)
            self.pick.configure(values=list(self.profiles))
            self.pick.set(label)
            self.message.set("已保存连接和清单。"+self.remember(data,self.fields["password"].get()))
        except OSError:
            messagebox.showerror("保存失败","请检查当前文件夹是否可写")

    def tick(self):
        if self.active:
            left=max(0,int(self.active[2]-time.time()))
            self.clock.set("剩余 %02d:%02d"%divmod(left,60))
            if time.time()>=self.active[2]:
                self.finished()
        self.start.configure(state="disabled" if self.busy or self.active else "normal")
        self.stop.configure(state="normal" if self.active and not self.busy else "disabled")
        self.root.after(300,self.tick)

    def run(self,job,done,msg,fail=None):
        if self.busy:
            return
        self.busy=True
        self.message.set(msg)
        def worker():
            try:
                self.results.put((True,job()))
            except ssl.SSLError:
                self.results.put((False,"TLS 校验失败，请检查服务证书和主机名。"))
            except ValueError as exc:
                self.results.put((False,str(exc)[:300]))
            except Exception as exc:
                self.results.put((False,"请检查网络、绑定文件和服务响应。错误类型 "+type(exc).__name__))
        def poll():
            if self.results.empty():
                self.root.after(100,poll)
                return
            ok,value=self.results.get()
            self.busy=False
            if ok:
                done(value)
            elif fail:
                fail(value)
            else:
                self.message.set(value)
        threading.Thread(target=worker,daemon=True).start()
        self.root.after(100,poll)

    def read(self,only_names=False):
        if self.active or self.busy:
            return
        cfg=self.form()
        if not cfg["project"] or not cfg["environment"]:
            return self.message.set("请填写医院项目与环境名称")
        if not cfg["namespace"]:
            return self.message.set("请先测试连接选择或手动填写命名空间")
        pwd=self.password(cfg)
        if not pwd: return
        names=[s.strip() for s in cfg["names"].splitlines() if s.strip()]
        def done(result):
            if cfg!=self.form():
                return self.message.set("表单已更改，本次结果已丢弃。")
            self.remember(cfg,pwd)
            if only_names:
                self.replace_names("\n".join(result))
                self.message.set("已展开 %d 项，可编辑后再读取。"%len(result))
            else:
                self.preview(cfg,result)
        self.run(lambda:fetch(cfg,pwd,names,only_names),done,"正在展开文件名…" if only_names else "仅读取指定文档，尚未发布…")

    def preview(self,cfg,files):
        self.message.set("已在本机读取 %d 项，未授权前不会发送。"%len(files))
        w=tk.Toplevel(self.root)
        w.title("审核本次发布范围")
        w.geometry("890x570")
        w.minsize(700,420)
        w.transient(self.root)
        w.grab_set()
        label=" / ".join(cfg[k] for k in ("project","environment","namespace"))
        tk.Label(w,text=label+"    ·    %d 项    ·    %d 字节"%(len(files),sum(map(len,files.values()))),wraplength=800,pady=10).pack()
        footer=ttk.Frame(w,padding=10)
        footer.pack(side="bottom",fill="x")
        pane=ttk.Frame(w)
        pane.pack(fill="y",side="left",padx=8)
        left=tk.Listbox(pane,width=36,exportselection=False)
        scroll=ttk.Scrollbar(pane,command=left.yview)
        horiz=ttk.Scrollbar(pane,orient="horizontal",command=left.xview)
        left.configure(yscrollcommand=scroll.set,xscrollcommand=horiz.set)
        horiz.pack(side="bottom",fill="x")
        scroll.pack(side="right",fill="y")
        left.pack(fill="both",expand=True)
        right=scrolledtext.ScrolledText(w,font=("Consolas",10),state="disabled")
        right.pack(fill="both",expand=True,padx=8)
        for name in files:
            left.insert("end",name)
        def show(event=None):
            if left.curselection():
                name=left.get(left.curselection()[0])
                data=files[name]
                right.configure(state="normal")
                right.delete("1.0","end")
                try:
                    enc,text=exchange.decode_text(data)
                    right.insert("1.0",text[:200000]+("\n…仅预览前 20 万字符" if len(text)>200000 else ""))
                    w.title(name+" · "+enc.upper()+" · 审核发布范围")
                except UnicodeError:
                    w.title(name+" · 未识别编码")
                    right.insert("1.0","无法识别文本编码，请核实原文件。")
                right.configure(state="disabled")
        left.bind("<<ListboxSelect>>",show)
        left.selection_set(0)
        show()
        def publish():
            def job():
                token,key=vault.pair(BINDING)
                session,expires,raw=prepare(cfg,files,key)
                transfer(token,session,raw)
                return token,session,expires
            w.destroy()
            self.run(job,lambda result:self.started(result,label),"正在发布加密批次。如中途断网，请核实接收端状态，批次最长保留 15 分钟。")
        ttk.Button(footer,text="取消",command=w.destroy).pack(side="left")
        ttk.Label(footer,text="仅向绑定端发布 · 加密暂存 15 分钟 · 下载后可保留副本").pack(side="left",padx=10)
        ttk.Button(footer,text="授权发布全部 %d 项"%len(files),style="Accent.TButton",command=publish).pack(side="right")

    def started(self,result,label):
        self.active=result
        self.message.set(label+" 已发布。可在源码导入助手中拉取，结束授权只阻止后续下载。")

    def finished(self):
        self.active=None
        self.message.set("本次授权已结束。")
        self.clock.set("")

    def end(self,close=False):
        if self.active and not self.busy:
            token,session,_=self.active
            def done(_):
                self.finished()
                if close:
                    self.root.destroy()
            self.run(lambda:transfer(token,session),done,"正在结束授权…")

    def close(self):
        if self.busy:
            return messagebox.showinfo("处理中","请等待本次操作结束")
        if self.active:
            if messagebox.askyesno("当前仍在授权","结束授权并退出？"):
                self.end(True)
        else:
            self.root.destroy()

if __name__=="__main__":
    root=tk.Tk()
    smoke=sys.argv[1:]==["--smoke"]
    if smoke:
        root.withdraw()
    app=App(root,smoke)
    if smoke:
        app.preview({"project":"模拟医院","environment":"测试","namespace":"DEMO"},{"demo.js":b"// test"})
        for child in root.winfo_children():
            if isinstance(child,tk.Toplevel):
                child.withdraw()
        root.after(250,root.destroy)
    root.mainloop()
