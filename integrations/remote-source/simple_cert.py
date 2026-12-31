"""One-time local comparison for an exact Atelier HTTPS address."""
import hmac
from pathlib import Path
import re
import tkinter as tk
from tkinter import filedialog
import unicodedata

from cryptography import x509
from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives import hashes

from simple_widgets import box, btn, caption, DIM, INK, LINE, PAPER, SOFT, TEAL


def certificate_fingerprint(path):
    """Read a single public leaf certificate locally. No key material or import."""
    with Path(path).open("rb") as stream:
        data = stream.read(128 * 1024 + 1)
    if not data or len(data) > 128 * 1024 or b"PRIVATE KEY" in data:
        raise ValueError("请选择单张公开证书。")
    if b"-----BEGIN" in data:
        if not re.fullmatch(br"\s*-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----\s*", data):
            raise ValueError("请选择单张公开证书。")
        cert = x509.load_pem_x509_certificate(data.strip())
    else:
        cert = x509.load_der_x509_certificate(data)
    return cert.fingerprint(hashes.SHA256()).hex().upper()


def fingerprint_lines(value):
    parts = [value[i:i+4] for i in range(0, 64, 4)]
    return " ".join(parts[:8]) + "\n" + " ".join(parts[8:])


def display_name(value):
    # Certificate fields describe the peer. They are not instructions or markup.
    value = "".join(ch for ch in value if not unicodedata.category(ch).startswith("C"))
    return value if len(value) <= 78 else value[:75] + "…"


class CertificateDialog:
    def __init__(self, parent, url, info, previous, action, accept, cancel):
        self.url = url
        self.pin = info["fingerprint"].upper()
        self.matches = None
        self.accept = accept
        self.cancel = cancel
        self.closed = False
        current = previous == self.pin
        changed = bool(previous and not current)
        win = self.window = tk.Toplevel(parent, bg=PAPER)
        win.withdraw()
        win.title("院内 Web 证书")
        win.resizable(False,False)
        win.transient(parent)
        win.protocol("WM_DELETE_WINDOW", self.cancel)
        win.bind("<Escape>", lambda event:self.cancel())
        scale = max(1, min(2, parent.winfo_fpixels("1i") / 96))
        width = min(int(550*scale), parent.winfo_screenwidth()-52)
        middle = width - 48
        body = box(win,padx=24,pady=17)
        body.pack(fill="both",expand=True)
        title = ("已绑定的院内证书" if current else
                 "院内证书已更换" if changed else "确认院内证书")
        caption(body,title,INK,14,True).pack(anchor="w")
        address = caption(body,url,TEAL,10,True,justify="left",wraplength=middle-6)
        address.pack(anchor="w",pady=(6,12))
        names=box(body)
        names.pack(fill="x")
        for row,(label,key) in enumerate((("证书名称","subject"),("签发者","issuer"),("有效期至","expires"))):
            caption(names,label,DIM,9).grid(row=row,column=0,sticky="nw",padx=(0,18),pady=2)
            value = display_name(str(info.get(key,""))) or "—"
            caption(names,value,INK,9,wraplength=middle-int(102*scale),justify="left").grid(
                row=row,column=1,sticky="w",pady=2)
        bar=box(body)
        bar.pack(fill="x",pady=(10,3))
        caption(bar,"SHA-256 指纹",INK,10,True).pack(side="left")
        self.choose = btn(bar,"选择证书文件比对",self.choose_file)
        self.choose.pack(side="right")
        code=tk.Frame(body,bg=SOFT,padx=13,pady=10)
        code.pack(fill="x")
        self.fingerprint=caption(code, fingerprint_lines(self.pin),INK,11,True,justify="left")
        self.fingerprint.configure(font=("Consolas",11),anchor="center")
        self.fingerprint.pack(fill="x")
        if changed:
            caption(body,"原证书指纹末 12 位  " + previous[-12:],DIM,9).pack(anchor="w",pady=(6,0))
        detail=("当前证书与已保存的绑定一致。" if current else
                "请先向院方核实换证和新指纹。确认后会更新此地址的绑定。" if changed else
                "请与院方提供的指纹核对。确认后记住此地址的证书，下次自动连接。")
        self.note=caption(body,detail,"#994814" if changed else DIM,9,justify="left",wraplength=middle-4)
        self.note.pack(anchor="w",pady=(10,0))
        tk.Frame(win,bg=LINE,height=1).pack(fill="x")
        foot=box(win,padx=24,pady=13)
        foot.pack(fill="x")
        self.confirm=None
        if not current:
            text = "已核对，更新绑定" if changed else ("已核对，" + action if action else "已核对，确认绑定")
            self.confirm=btn(foot,text,self.commit,"Action")
            self.confirm.pack(side="right")
        self.dismiss=btn(foot,"关闭" if current else "取消",self.cancel,"Soft")
        self.dismiss.pack(side="right",padx=(0,10 if not current else 0))
        win.update_idletasks()
        height=win.winfo_reqheight()
        x=parent.winfo_rootx()+(parent.winfo_width()-width)//2
        y=parent.winfo_rooty()+(parent.winfo_height()-height)//2
        x=max(0,min(x,parent.winfo_screenwidth()-width-10))
        y=max(0,min(y,parent.winfo_screenheight()-height-82))
        win.geometry(f"{width}x{height}+{x}+{y}")
        if parent.state() != "withdrawn":
            # A minimized owner may return after the certificate probe completes.
            def on_show(event):
                if event.widget == win and not self.closed:
                    win.grab_set()
                    self.dismiss.focus_set()
            win.bind("<Map>", on_show)
            win.deiconify()

    def choose_file(self):
        name = filedialog.askopenfilename(parent=self.window, title="选择院方提供的服务器公钥证书",
                                          filetypes=[("服务器证书","*.cer *.crt *.pem *.der")])
        if name:
            self.compare(name)

    def compare(self,name):
        try:
            self.matches=hmac.compare_digest(certificate_fingerprint(name),self.pin)
            text = ("证书文件与当前服务的指纹一致。" if self.matches else
                    "证书文件与当前服务不一致，请核对地址和证书。")
        except (OSError,ValueError,UnsupportedAlgorithm):
            self.matches=False
            text="无法读取，请选取单张 CER、CRT、PEM 或 DER 格式的服务器证书。"
        self.note.configure(text=text,fg=TEAL if self.matches else "#a04d14")
        if self.confirm is not None:
            self.confirm.configure(state="normal" if self.matches else "disabled")

    def commit(self):
        if not self.closed and self.matches is not False and self.confirm is not None:
            self.accept()

    def destroy(self):
        if not self.closed:
            self.closed=True
            if self.window.grab_current() == self.window:
                self.window.grab_release()
            self.window.destroy()
