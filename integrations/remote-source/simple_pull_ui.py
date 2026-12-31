"""Workstation-only picker and exact list. No submission on selection or refresh."""
import tkinter as tk
from tkinter import ttk
from simple_widgets import box, caption, FONT, DIM, INK, LINE, PAPER, TEAL


class PullView:
    def __init__(self,root,submit,info,make_request):
        self.submit=submit
        self.info=info
        self.make_request=make_request
        self.targets=[]
        self.drafts={}
        self.target=None
        self.request=None
        self.pending=None
        self.panel=panel=box(root,padx=24,pady=18)
        line=box(panel)
        line.pack(fill="x")
        caption(line,"院端设备",INK,10,True).pack(side="left",padx=(0,16))
        self.picker=ttk.Combobox(line,state="readonly",font=(FONT,10))
        self.picker.pack(side="left",fill="x",expand=True)
        self.picker.bind("<<ComboboxSelected>>",self.choose)
        head=box(panel)
        head.pack(fill="x",pady=(19,10))
        caption(head,"源码清单",INK,10,True).pack(side="left")
        caption(head,"每行一个类名或完整 Web 路径",DIM,9).pack(side="left",padx=(14,0))
        border=tk.Frame(panel,bg=LINE,padx=1,pady=1)
        border.pack(fill="both",expand=True)
        scroll=ttk.Scrollbar(border)
        scroll.pack(side="right",fill="y")
        self.names=tk.Text(border,bg=PAPER,fg=INK,font=("Consolas",11),height=4,width=30,
                           padx=12,pady=12,borderwidth=0,highlightthickness=0,wrap="none",
                           yscrollcommand=scroll.set,insertbackground=TEAL,undo=True)
        self.names.pack(side="left",fill="both",expand=True)
        scroll.configure(command=self.names.yview)
        self.hint=caption(self.names,"例如  csp/app/Visit.js  或  web.Visit.cls",DIM,10)
        self.hint.bind("<Button-1>",lambda e:self.names.focus_set())
        self.names.bind("<<Modified>>",self.changed)
        self.names.bind("<Control-Return>",lambda e:self.submit.invoke() or "break")
        self.busy=False
        self.lock(True)

    def lines(self):
        return [line.strip() for line in self.names.get("1.0","end-1c").splitlines() if line.strip()]

    def changed(self,event=None):
        if event is not None:
            if not self.names.edit_modified():
                return
            self.names.edit_modified(False)
        lines=self.lines()
        if lines or not self.target:
            self.hint.place_forget()
        else:
            self.hint.place(x=12,y=12)
        valid=not self.busy and bool(self.request and (self.pending or self.target.online) and lines)
        if self.panel.winfo_manager():
            self.submit.configure(text="继续收取" if self.pending else "拉取并打开",
                                  state="normal" if valid else "disabled")

    def lock(self,busy):
        self.busy=busy
        self.picker.configure(state="disabled" if busy or not self.targets else "readonly")
        self.names.configure(state="disabled" if busy or self.pending or not self.target else "normal")
        self.changed()

    def load(self,result):
        rows,errors=result
        previous=(self.target.site,self.target.device) if self.target else None
        self.targets=rows
        self.picker.set("")
        self.picker.configure(values=[r.label for r in rows])
        idx=next((i for i,r in enumerate(rows) if (r.site,r.device)==previous),None)
        if idx is not None:
            self.picker.current(idx)
        elif len(rows)==1 and previous is None:
            self.picker.current(0)
        elif rows:
            self.picker.set("选择医院、环境和已配对的设备")
        else:
            self.picker.set("暂无可用设备")
        self.choose()
        if errors and not rows:
            self.info.configure(text="暂时无法读取配对信息，请检查网络后刷新。",fg="#a04d14")

    def choose(self,event=None):
        if self.target and not self.pending:
            self.drafts[(self.target.site,self.target.device)]=self.names.get("1.0","end-1c")
        i=self.picker.current()
        self.target=self.targets[i] if 0<=i<len(self.targets) else None
        self.request=None
        self.pending=None
        self.names.configure(state="normal")
        self.names.delete("1.0","end")
        if self.target:
            try:
                request=self.make_request(self.target)
                self.pending=request.pending()
                self.request=request
                if self.pending:
                    self.names.insert("1.0","\n".join(self.pending["names"]))
                    note="上次拉取尚未完成，继续收取原任务。"
                else:
                    self.names.insert("1.0",self.drafts.get((self.target.site,self.target.device),""))
                    note=("文件会保存为独立批次，院端无需手动推送。" if self.target.online else
                          "设备离线。请开院端助手或启动 Windows 服务后刷新。")
                    self.names.focus_set()
            except (ValueError,OSError,TypeError,KeyError):
                note="无法读取上次任务，请切回原 Windows 账号。"
        else:
            note="请选择要拉取的设备。" if self.targets else "请先在收件箱中配对医院，再刷新设备。"
        self.names.edit_reset()
        self.names.edit_modified(False)
        self.info.configure(text=note,fg=DIM)
        self.lock(False)
