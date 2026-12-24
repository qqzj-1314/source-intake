"""Hidden self-signed HTTPS UI test using only loopback and mock data."""
from pathlib import Path
import tempfile, json, time, threading
import tkinter as tk
from runpy import run_path
import hospital
from tkinter import ttk

fixture=run_path(str(Path(__file__).with_name("simulate-tls.py")))
def run(tmp):
    with fixture["Server"](("127.0.0.1",0),fixture["Demo"]) as server:
        server.context,pin=fixture["cert_pair"](tmp)
        server.spaces=["%SYS","DHC-APP","USER"]
        server.switch=None
        server.hits=[]
        threading.Thread(target=server.serve_forever,daemon=True).start()
        url=f"https://127.0.0.1:{server.server_port}"
        hospital.CONFIG=tmp/"config.json"
        hospital.vault.DIR=tmp/"keys"
        hospital.TEMPLATES=tmp/"templates.json"
        old={"project":"Demo","environment":"Test","namespace":"DHC-APP","url":url,"user":"demo","names":"Demo.cls"}
        hospital.CONFIG.write_text(json.dumps({"Legacy":old}),encoding="utf8")
        root=tk.Tk()
        root.withdraw()
        errors=[]
        root.report_callback_exception=lambda typ,e,tb:errors.append(e)
        hospital.messagebox.showinfo=lambda *a,**k:None
        hospital.messagebox.askyesno=lambda *a,**k:True
        app=hospital.App(root)
        def pump():
            due=time.monotonic()+15
            while app.busy:
                root.update()
                if time.monotonic()>due:
                    raise TimeoutError("async operation stalled")
            root.update()
            if errors:
                raise errors[0]
        try:
            app.pick.set("Legacy")
            app.load()
            assert app.form()["namespace"]=="DHC-APP" and not app.form().get("tls_pin")
            app.names.delete("1.0","end")
            app.fields["namespace"].set("")
            app.fields["password"].set("sample")
            app.test_conn()
            pump()
            assert not server.hits and "TLS" in app.message.get()
            app.inspect_cert()
            pump()
            assert not server.hits and app.cert_info["fingerprint"]==pin
            assert app.bind_btn.instate(["disabled"]) and not app.form().get("tls_pin")
            app.bind_confirm.set(True)
            app.update_bind_state()
            app.bind_btn.invoke()
            assert app.form()["tls_pin"]==pin
            app.fields["password"].set("sample")
            app.test_conn()
            pump()
            assert tuple(app.namespace_box.cget("values"))==tuple(server.spaces)
            assert app.fields["namespace"].get()==""
            app.fields["namespace"].set("DHC-APP")
            app.names.insert("1.0","Demo.cls")
            app.save()
            label=app.pick.get()
            assert "sample" not in hospital.CONFIG.read_text(encoding="utf8")
            app.clear()
            app.pick.set(label)
            app.load()
            assert app.form().get("tls_pin")==pin and app.form().get("tls_url")==url
            assert hospital.vault.studio(app.form())=="sample"
            app.test_conn()
            pump()
            assert app.form()["namespace"]=="DHC-APP"
            shown=[]
            app.preview=lambda cfg,docs:shown.append(docs)
            app.read()
            pump()
            assert shown[0]["Demo.cls"].startswith(b"Class Demo")
            app.pick.set("Legacy")
            app.load()
            assert not app.form().get("tls_pin")
            app.pick.set(label)
            app.load()
            app.fields["url"].set(url+"/other")
            assert not app.form().get("tls_pin") and not app.namespace_box.cget("values")
            print("PASS UI: legacy profile, trust failure, no-HTTP cert view, explicit confirmation, namespace choices, save/load, TLS document preview, clear on endpoint change")
        finally:
            root.destroy()
            server.shutdown()
if __name__=="__main__":
    with tempfile.TemporaryDirectory() as folder:
        run(Path(folder))
