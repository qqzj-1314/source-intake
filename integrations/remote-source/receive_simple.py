"""Open separately on the workstation which paired the hospital. No manual file list."""
import os
from pathlib import Path
import queue
import sys
import threading
import time
import tkinter as tk
from tkinter import ttk

from simple_inbox import DOWNLOADS, VERSION, list_received
from simple_pair import Pairer, PairView
from simple_pull import Pull, available
from simple_pull_ui import PullView
from simple_widgets import box, btn, caption, heading, size_text, theme, DIM, FONT, INK, LINE, PAPER, SOFT, TEAL


class Inbox:
    def __init__(self, root, lookup=list_received, directory=DOWNLOADS, reveal=None, pairer=None,
                 devices=available, request=Pull):
        self.root = root
        self.rows = []
        self.pairer = pairer or Pairer()
        self.pairing = False
        self.pulling = False
        self.devices = devices
        self.notice = None
        self.lookup = lookup
        self.directory = Path(directory)
        self.reveal = reveal or (lambda path: os.startfile(str(path)))
        self.pending = None
        self.q = queue.Queue()
        self.timer = None
        self.closed = False
        theme(root, "云端收件  "+VERSION, 834, 465)
        bar = heading(root, "云端收件")
        self.refresh_btn = btn(bar, "刷新", self.refresh)
        self.refresh_btn.pack(side="right")
        self.pair_btn = btn(bar, "配对医院", self.switch)
        self.pair_btn.pack(side="right",padx=(0,12))
        self.pull_btn=btn(bar,"远程拉取",self.toggle_pull)
        self.pull_btn.pack(side="right",padx=(0,12))
        self.foot = foot = box(root, padx=24, pady=14)
        foot.pack(side="bottom",fill="x")
        self.get_btn = btn(foot, "收取并打开", self.receive, "Action")
        self.get_btn.pack(side="right")
        self.open_btn = btn(foot, "收件目录", self.open_folder)
        self.open_btn.pack(side="right", padx=12)
        self.info = caption(foot, "", DIM, 9, justify="left", wraplength=370)
        self.info.pack(side="left",fill="x",expand=True)
        tk.Frame(root,bg=LINE,height=1).pack(side="bottom",fill="x")
        self.pair = PairView(root, self.approve)
        self.pull=PullView(root,self.get_btn,self.info,request)
        self.wrap = wrap = box(root, padx=24, pady=16)
        wrap.pack(fill="both",expand=True)
        self.title = caption(wrap, "院端推送", INK, 11, True)
        self.title.pack(anchor="w",pady=(0,12))
        style=ttk.Style(root)
        style.configure("Treeview", font=(FONT,10), rowheight=36, relief="flat",
                        fieldbackground=PAPER,background=PAPER,bordercolor=LINE,foreground=INK)
        style.configure("Treeview.Heading",font=(FONT,9),foreground=DIM,background=SOFT,
                        bordercolor=SOFT,relief="flat",padding=(7,7))
        style.map("Treeview",background=[("selected","#e3f2ef")],foreground=[("selected",TEAL)])
        table = box(wrap)
        table.pack(fill="both", expand=True)
        self.list = ttk.Treeview(table,columns=("site","count","size","sent"),show="headings",selectmode="browse")
        for k,title,width,anchor in (("site","项目 / 环境 / 命名空间",320,"w"),("count","文件",66,"center"),
                                     ("size","大小",94,"center"),("sent","推送时间",158,"center")):
            self.list.heading(k,text=title,anchor=anchor)
            self.list.column(k, width=width, minwidth=46, stretch=(k=="site"), anchor=anchor)
        scroll = ttk.Scrollbar(table, command=self.list.yview)
        self.list.configure(yscrollcommand=scroll.set)
        scroll.pack(side="right",fill="y")
        self.list.pack(fill="both",expand=True)
        self.list.bind("<<TreeviewSelect>>",self.select)
        self.list.bind("<Double-1>",self.receive)
        self.list.bind("<Return>",self.receive)
        self.empty = tk.Label(self.list, text="", font=(FONT,10), bg=PAPER, fg=DIM,
                              justify="center", wraplength=460)
        self.empty.place(relx=.5,rely=.55,anchor="center")
        self.root.protocol("WM_DELETE_WINDOW", self.close)
        self.timer=self.root.after(120, self.tick)
        self.refresh()

    def toggle_pull(self):
        if self.pending is not None or self.pairing:
            return
        self.pulling=not self.pulling
        self.notice=None
        if self.pulling:
            self.wrap.pack_forget()
            self.pull_btn.configure(text="返回收件箱")
            self.pair_btn.pack_forget()
            self.get_btn.configure(text="拉取并打开",command=self.start_pull,state="disabled")
            self.pull.panel.pack(fill="both",expand=True)
        else:
            self.pull.panel.pack_forget()
            self.pull_btn.configure(text="远程拉取")
            self.pair_btn.pack(side="right",padx=(0,12),before=self.pull_btn)
            self.get_btn.configure(text="收取并打开",command=self.receive,state="disabled")
            self.wrap.pack(fill="both",expand=True)
        self.refresh()

    def start_pull(self):
        if not self.pulling or self.pending is not None or not self.pull.request:
            return
        request=self.pull.request
        names=self.pull.lines()
        directory=self.directory
        def done(out):
            self.pull.choose()
            if out is None:
                self.info.configure(text="院端还在处理，稍后点「继续收取」。",fg=DIM)
                return
            path,confirmed=out
            message=(f"已拉取 {len(set(names))} 个文件，保存在收件目录。" if confirmed else
                     "文件已保存，回执待确认。请继续收取原任务。")
            try:
                self.reveal(path)
            except OSError:
                message="已保存到 "+str(path)
            self.info.configure(text=message,fg=TEAL if confirmed else "#a04d14")
        self.run(lambda:request.execute(names,directory),done,
                 "正在收取上次的文件…" if self.pull.pending else "正在从院端拉取代码…")

    def switch(self):
        if self.pending is not None or self.pulling:
            return
        self.pairing = not self.pairing
        self.notice = None
        if self.pairing:
            self.wrap.pack_forget()
            self.get_btn.pack_forget()
            self.open_btn.pack_forget()
            self.pull_btn.pack_forget()
            self.pair_btn.configure(text="返回收件箱")
            self.pair.panel.pack(fill="both",expand=True)
        else:
            self.pair.panel.pack_forget()
            self.pull_btn.pack(side="right",padx=(0,12))
            self.pair_btn.configure(text="配对医院")
            self.get_btn.pack(side="right",before=self.info)
            self.open_btn.pack(side="right",padx=12,before=self.info)
            self.wrap.pack(fill="both",expand=True)
        self.refresh()

    def show_pending(self, items):
        self.pair.load(items)
        self.info.configure(text="请核对院端窗口右上角的配对码。" if items else "院端申请配对后，请刷新。",fg=DIM)

    def approve(self):
        item=self.pair.current()
        name=self.pair.name.get().strip()
        if not self.pairing or self.pending is not None or not item or not name:
            return
        pairer=self.pairer
        def done(_):
            self.switch()
            self.notice=("已配对 " + name + "，院端会自动连接。",TEAL)
        self.run(lambda:pairer.confirm_match(item,name),done,"正在配对…")

    def select(self,event=None):
        if self.pairing or self.pulling:
            return
        selected = self.list.selection()
        self.get_btn.configure(state="normal" if selected and self.pending is None else "disabled")
        if self.notice and self.pending is None:
            self.info.configure(text=self.notice[0],fg=self.notice[1])
        elif selected and self.pending is None:
            delivery = self.rows[int(selected[0])]
            self.info.configure(text="来自设备尾号 "+delivery.item["deviceId"][-8:]+"  ·  收件后保存在本机",fg=DIM)

    def run(self, work, done, title):
        if self.pending is not None:
            return
        self.info.configure(text=title,fg=DIM)
        self.refresh_btn.configure(state="disabled")
        self.pair_btn.configure(state="disabled")
        self.pull_btn.configure(state="disabled")
        if self.pulling:
            self.pull.lock(True)
        self.pair.lock(True)
        self.get_btn.configure(state="disabled")
        self.pending=done
        q = self.q
        def run():
            try:
                q.put((None,work()))
            except Exception as exc:
                q.put((exc,None))
        threading.Thread(target=run,daemon=True).start()

    def refresh(self):
        if self.pending is not None:
            return
        self.notice=None
        if self.pulling:
            self.run(self.devices,self.pull.load,"正在读取配对设备…")
        elif self.pairing:
            self.pair.load([])
            self.run(self.pairer.pending,self.show_pending,"正在查找院端申请…")
        else:
            self.run(self.lookup,self.show,"正在刷新…")

    def show(self, result):
        self.rows, failures, count = result
        self.list.delete(*self.list.get_children())
        for i,r in enumerate(self.rows):
            item=r.item
            sent=time.strftime("%Y-%m-%d %H:%M",time.localtime(item["createdAt"]))
            self.list.insert("","end",iid=str(i),values=(r.title,item["fileCount"],size_text(item["totalBytes"]),sent))
        self.title.configure(text=f"院端推送  ·  {len(self.rows)} 批待收")
        note="未收取的推送一直保留，收取后自动清理云端副本。"
        if any(row.item.get("expiresAt") for row in self.rows):
            note="有连接使用旧版中转，请及时收取。"
        self.info.configure(text=f"{failures} 条连接暂时不可用，请稍后刷新。" if failures else note,fg=DIM)
        if self.rows:
            self.empty.place_forget()
            if len(self.rows)==1:
                self.list.selection_set("0")
        else:
            text=("首次使用请点右上角的「配对医院」。" if not count else
                  "暂时无法读取收件箱，请稍后刷新。" if failures else "目前没有待收文件。")
            self.empty.configure(text=text)
            self.empty.place(relx=.5,rely=.56,anchor="center")
        self.select()

    def receive(self,event=None):
        selected = self.list.selection()
        if self.pairing or self.pulling or not selected or self.pending is not None:
            return
        if event is not None and getattr(event,"num",None)==1:
            if self.list.identify_row(event.y) not in selected:
                return
        self.notice=None
        row=self.rows[int(selected[0])]
        directory=self.directory
        self.run(lambda:row.receive(directory),self.received,"正在收取并校验文件…")

    def open_folder(self):
        try:
            self.directory.mkdir(parents=True,exist_ok=True)
            self.reveal(self.directory)
        except OSError:
            self.info.configure(text="无法打开收件目录，请检查文档目录权限。",fg="#a54a18")

    def received(self, result):
        path, confirmed=result
        self.refresh()
        try:
            self.reveal(path)
        except OSError:
            self.notice=("已保存到 "+str(path),TEAL)
        if not confirmed:
            self.notice=("已保存，暂未确认云端清理。可对同一批次重新收取。","#a54a18")
        if self.notice:
            self.info.configure(text=self.notice[0],fg=self.notice[1])

    def tick(self):
        if self.closed:
            return
        if not self.q.empty():
            err,result = self.q.get_nowait()
            callback=self.pending
            self.pending=None
            self.refresh_btn.configure(state="normal")
            self.pair_btn.configure(state="normal")
            self.pull_btn.configure(state="normal")
            if self.pulling:
                self.pull.lock(False)
                if err:
                    self.pull.choose()
            self.pair.lock(False)
            self.select()
            if err:
                self.info.configure(text=(str(err)[:100] if isinstance(err,ValueError)
                                          else "收件未完成，请检查网络或文档目录权限。"),fg="#a54a18")
            else:
                callback(result)
        self.timer=self.root.after(120,self.tick)

    def close(self):
        self.closed=True
        if self.timer:
            self.root.after_cancel(self.timer)
        self.root.destroy()


def smoke():
    root=tk.Tk()
    root.withdraw()
    app=Inbox(root,lookup=lambda:([],0,0))
    root.update_idletasks()
    assert app.get_btn.cget("text")=="收取并打开"
    assert app.pair_btn.cget("text")=="配对医院"
    assert app.pull_btn.cget("text")=="远程拉取"
    assert app.list.heading("sent")["text"]=="推送时间"
    assert app.pairer.call("check")["ok"]
    app.close()


if __name__ == "__main__":
    if "--smoke" in sys.argv:
        smoke()
    else:
        root=tk.Tk()
        app=Inbox(root)
        root.mainloop()
