"""Tk actions driven in an isolated directory against local mock services."""
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic
from tkinter import ttk
from http.server import HTTPServer
import tkinter as tk
import hospital, exchange, relay, vault
from simulate import FakeAtelier, running, get

def test(tmp,source,server,binding,reader):
    hospital.CONFIG=tmp/"connection.json"
    hospital.TEMPLATES=tmp/"templates.json"
    vault.DIR=tmp/"keys"
    hospital.BINDING=tmp/"writer"
    hospital.BINDING.write_bytes(binding)
    hospital.transfer=lambda *args:exchange.transfer(*args,base=server)
    hospital.messagebox.showinfo=lambda *args,**kwargs:None
    def unexpected(*args,**kwargs):
        raise AssertionError("Unexpected password or approval prompt")
    hospital.messagebox.askyesno=unexpected
    hospital.simpledialog.askstring=unexpected
    pair=vault.pair
    vault.pair=lambda path:pair(path,server)
    root=tk.Tk()
    root.withdraw()
    app=hospital.App(root)
    errors=[]
    root.report_callback_exception=lambda kind,value,tb: errors.append(value)
    def step_until(predicate):
        deadline=monotonic()+30
        while not predicate():
            root.update()
            if errors:
                raise errors[0]
            if monotonic()>deadline:
                raise TimeoutError(app.message.get())
    try:
        for name,value in dict(project="Demo",environment="Demo",namespace="DEMO",url=source,user="demo",password="local-only").items():
            app.fields[name].set(value)
        app.names.insert("1.0","Demo.Sample.cls\n/csp/demo/demo.js")
        app.save()
        assert "local-only" not in hospital.CONFIG.read_text(encoding="utf8")
        app.clear()
        app.pick.current(0)
        app.load()
        assert app.fields["password"].get()==""
        assert vault.studio(app.form())=="local-only"
        assert not vault.studio(app.form()|{"user":"somebody"})
        hospital.simpledialog.askstring=lambda *a,**k:"demo"
        app.save_template()
        app.replace_names("")
        app.apply_template()
        assert app.form()["names"].startswith("Demo.Sample")
        hospital.simpledialog.askstring=unexpected
        app.test_conn()
        step_until(lambda:not app.busy)
        assert "连接成功" in app.test_status.get()
        app.fields["namespace"].set("DEMO")
        app.start.invoke()
        step_until(lambda:not app.busy)
        top=next(w for w in root.winfo_children() if isinstance(w,tk.Toplevel))
        top.withdraw()
        assert get(server,"/manifest",reader["readerToken"])[0]==404
        action=next(x for holder in top.winfo_children() for x in holder.winfo_children()
                    if isinstance(x,ttk.Button) and x.cget("text").startswith("授权发布"))
        action.invoke()
        step_until(lambda:app.active is not None and not app.busy and not app.stop.instate(["disabled"]))
        assert get(server,"/manifest",reader["readerToken"])[0]==200
        app.stop.invoke()
        step_until(lambda:not app.busy)
        assert not app.active and get(server,"/manifest",reader["readerToken"])[0]==404
        assert not errors,errors
        app.forget()
        assert not vault.studio(app.form())
        print("Tk: DPAPI reuse, template, test, preview, no PIN, publish, revoke and forget OK")
    finally:
        root.destroy()

roles,reader,binding=exchange.credentials("test-ui-pin")
server=relay.create(0,roles)
with TemporaryDirectory() as tmp, running(HTTPServer(("127.0.0.1",0),FakeAtelier)) as src, running(server) as srv:
    server.state=Path(tmp)
    ticket,ident,wrap=vault.new_ticket(*exchange.unlock(binding,"test-ui-pin"))
    (server.state/ident).write_bytes(wrap)
    test(Path(tmp),src,srv+relay.ROOT,ticket,reader)
