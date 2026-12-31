"""A minimal, explicit device comparison on the workstation that holds the Orca profiles."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tkinter as tk
from tkinter import ttk

import scope_v2
from simple_widgets import box, btn, caption, DIM, INK, TEAL, FONT

SOURCE = (Path(sys._MEIPASS) / "integrations" / "remote-source" if getattr(sys, "frozen", False)
          else Path(__file__).resolve().parent)
POLICY = scope_v2.policy_sha256(scope_v2.paired_source_policy())
ERRORS = {
    "config": "请在原来管理医院配对的电脑上打开云端收件。",
    "changed": "配对申请已变化，请刷新后重新核对。",
    "name": "请检查 Orca 中的医院名。",
    "save": "配对未写入本机，请在医院管理中核对。",
    "unavailable": "暂时无法完成配对，请检查网络或在医院管理中核对。",
}


def node_request(data):
    # Never choose an executable placed beside the download or in the current directory.
    base = Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "nodejs" / "node.exe"
    node = str(base) if base.is_file() else shutil.which("node.exe")
    if not node or (not base.is_file() and Path(node).resolve().parent in (Path.cwd(), Path(sys.executable).parent)):
        raise ValueError("首次配对请用装有 Node.js 的开发电脑。")
    env = {k:v for k,v in os.environ.items() if k.upper() not in ("NODE_OPTIONS", "NODE_PATH", "NODE_TLS_REJECT_UNAUTHORIZED")}
    try:
        proc = subprocess.run([node, str(SOURCE / "simple_pair.mjs")], cwd=SOURCE, env=env, timeout=85,
                              input=json.dumps(data).encode(), capture_output=True, check=True,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        return json.loads(proc.stdout.decode("utf-8"))
    except (OSError, ValueError, subprocess.SubprocessError):
        raise ValueError(ERRORS["unavailable"]) from None


class Pairer:
    def __init__(self, request=node_request):
        self.request = request

    def call(self, action, **details):
        result = self.request({"action":action, "policy":POLICY, **details})
        if not isinstance(result, dict) or result.get("ok") is not True:
            error = result.get("error") if isinstance(result, dict) else ""
            raise ValueError(ERRORS.get(error, ERRORS["unavailable"]))
        return result

    def pending(self):
        return self.call("pending")["items"]

    def confirm_match(self, item, name):
        return self.call("pair", item=item, name=name, matchConfirmed=True)


class PairView:
    """Only shown after pressing 配对医院. No polling or approval at startup."""
    def __init__(self, parent, on_confirm):
        self.items = []
        self.panel = box(parent, padx=26, pady=20)
        self.prompt = caption(self.panel, "选择院端项目", INK, 11, True)
        self.prompt.pack(anchor="w")
        self.picker = ttk.Combobox(self.panel, state="readonly", font=(FONT,10))
        self.picker.pack(fill="x", pady=(9,14))
        self.picker.bind("<<ComboboxSelected>>", self.choose)
        self.detail = box(self.panel)
        self.detail.pack(fill="x")
        caption(self.detail,"院端配对码",DIM,10).pack(side="left")
        self.code = caption(self.detail,"",TEAL,18,True)
        self.code.pack(side="left",padx=18)
        line = box(self.panel)
        line.pack(fill="x",pady=(14,0))
        caption(line,"Orca 医院名",DIM,10).pack(side="left",padx=(0,16))
        self.name = tk.StringVar(master=parent)
        self.entry = ttk.Entry(line, textvariable=self.name, font=(FONT,10))
        self.entry.pack(side="left", expand=True, fill="x")
        self.note = caption(self.panel,"如院端用的是简称，在这里改成需求单上的医院名。",DIM,9)
        self.note.pack(anchor="w",pady=(7,0))
        self.button = btn(self.panel,"配对码一致，确认连接",on_confirm,"Action")
        self.button.pack(anchor="e",pady=(12,0))
        self.name.trace_add("write",self.enable)
        self.lock(True)

    def enable(self,*args):
        available = not self.busy and self.current() and 0 < len(self.name.get().strip()) <= 100
        self.button.configure(state="normal" if available else "disabled")

    def current(self):
        i = self.picker.current()
        return self.items[i] if 0 <= i < len(self.items) else None

    def lock(self, busy):
        self.busy=busy
        self.picker.configure(state="disabled" if busy or not self.items else "readonly")
        self.entry.configure(state="disabled" if busy or not self.current() else "normal")
        self.enable()

    def choose(self,event=None):
        item=self.current()
        self.code.configure(text=item["verificationCode"] if item else "—")
        self.name.set(item["name"] if item else "")
        self.lock(self.busy)

    def load(self, items):
        self.items=items
        self.picker.set("")
        self.picker.configure(values=["  /  ".join(str(v) for v in (a["hospital"],a["campus"],a["environment"],
                                      a["namespace"],a["verificationCode"]) if v and v!="-") for a in items])
        if len(items)==1:
            self.picker.current(0)
        elif items:
            self.picker.set("选择要配对的医院和设备")
        else:
            self.picker.set("尚无申请。请在院端点「推送云端」，然后点右上角刷新。")
        self.busy=False
        self.choose()
