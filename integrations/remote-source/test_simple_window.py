"""Exercise the actual Tk buttons with an isolated relay and simulated Atelier."""
from pathlib import Path
from functools import partial
import gc
import hashlib
import json
import os
import runpy
import threading
import time
import tkinter as tk
import unittest
from unittest.mock import patch

import exchange
import hospital_simple
import net_v2
import receive_simple
import simple_inbox
import simple_profiles
import simple_link
import test_v2
import test_v21 as helpers
from test_simple_link import NAME, BODY, make_pairer, node_call
import vault


@unittest.skipUnless(os.name == "nt", "requires Windows DPAPI")
class WindowTests(helpers.Relay21Base):
    def setUp(self):
        super().setUp()
        self.dir = Path(self.td.name)
        self.cfg = {"project":"演示医院", "environment":"测试库", "url":self.atelier_url,
                    "namespace":"DHC-APP","user":"demo","campus":"-"}
        self.preset = {"baseUrl":self.base,"issuerPublicKey":helpers.ISSUER_PUB_B64,"relayTlsPin":""}
        self.atelier.docs[NAME]=BODY
        self.atelier.docs['csp/demo/two.js']=b'// second\r\n'
        self.root=tk.Tk()
        self.root.withdraw()
        self.errors=[]
        self.root.report_callback_exception=lambda t,e,tb:self.errors.append(e)
        vault_dir=patch.object(vault,"DIR",self.dir/"old-storage")
        vault_dir.start()
        self.addCleanup(vault_dir.stop)
        self.app=None

    def tearDown(self):
        if self.app and not self.app.closed:
            self.finish()
        elif not self.app:
            self.root.destroy()
        super().tearDown()
        self.assertEqual([],self.errors)

    def finish(self):
        link=getattr(self.app,'link',None)
        self.app.close()
        if link and link._worker:
            link._worker.join(8)
            self.assertFalse(link._worker.is_alive())

    def show(self):
        self.app=hospital_simple.App(self.root,simple_profiles.Book(self.dir,self.dir),self.preset,
                                     partial(simple_link.Link,poll_delay=.15),service=getattr(self,"service",None))
        self.root.update()
        return self.app

    def wait(self, predicate, timeout=13):
        until=time.monotonic()+timeout
        while time.monotonic()<until:
            self.root.update()
            if self.errors:
                raise self.errors[0]
            if predicate():
                return
            time.sleep(.03)
        self.fail('wait timed out, UI status: '+getattr(self.app,'status_text',''))

    def approve(self):
        row=self.store.admin_overview(helpers.ADMIN_TOKEN)['applications'][0]
        self.assertEqual(row["verificationCode"],self.app.pair_code)
        ap,key,_=helpers.provision_grant_for_app(self.store,helpers.ADMIN_TOKEN,row["appId"],self.app.pair_code)
        import crypto_v2
        return {"routeId":ap["routeId"],"baseUrl":self.base,"routeKey":crypto_v2.b64(key),
                "requesterToken":ap["requesterToken"]}

    def local_tls(self, valid=True, web=False):
        fixture=runpy.run_path(str(Path(__file__).with_name("simulate-tls.py")))
        class Web(test_v2.MockAtelier):
            def do_GET(self):
                self.server.hits.append(self.path)
                super().do_GET()
        class ProbeHandler(Web if web else fixture["Demo"]):
            def handle(self):
                # Certificate-only inspection ends before the first HTTP byte.
                # Windows may report a TLS probe close as WinError 10053/10054.
                try:
                    super().handle()
                except (ConnectionResetError,ConnectionAbortedError) as exc:
                    if getattr(self, "requestline", "") or getattr(exc, "winerror", 0) not in (10053,10054):
                        raise
        server=fixture["Server"](("127.0.0.1",0),ProbeHandler)
        server.user,server.password="demo","sample"
        server.doc_hits=[]
        self.csp="imedical/web/csp/dhcem.consultwrite.csp"
        server.docs={self.csp:b"<html>test-only</html>\r\n", NAME:BODY}
        server.context,pin=fixture["cert_pair"](self.dir,valid=valid)
        server.hits=[]
        server.switch=None
        server.spaces=["DHC-APP"]
        thread=threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join,5)
        self.addCleanup(server.shutdown)
        url="https://127.0.0.1:"+str(server.server_port)
        return server,{**self.cfg,"url":url,"tls_url":url,"tls_pin":pin}

    def two_profiles(self, old):
        (self.dir/"院内连接.json").write_text(json.dumps({"legacy":old}),encoding="utf-8")
        vault.write(vault.account(old),b"old-password-never-reused")
        new={**self.cfg, "url":old["url"],"project":"演示医院新名称","environment":"测试"}
        form=self.dir/"HospitalV2"/"form.json"
        form.parent.mkdir(exist_ok=True)
        form.write_text(json.dumps(new),encoding="utf-8")
        app=self.show()
        app.pick.current(1)
        app.swap()
        self.assertEqual(app._config(),new)
        self.assertFalse(app.book.password(new))
        app.fields["password"].set("sample")
        return app

    def test_prior_verified_binding_used_on_empty_list_pair_then_preview_restart(self):
        server,old=self.local_tls()
        app=self.two_profiles(old)
        legacy_bytes=(self.dir/"院内连接.json").read_bytes()
        app.push.invoke()
        self.wait(lambda:bool(app.pair_code) or app.link is None)
        self.assertTrue(app.pair_code,app.status_text)
        self.assertEqual(server.hits,["/api/atelier/"])
        self.assertEqual(app.link.cfg["tls_pin"],old["tls_pin"])
        self.approve()
        self.wait(lambda:app.link and app.link.env and not app.pair_code and not app.busy)
        self.assertEqual(app.link.env["atelier"]["tls_pin"],old["tls_pin"])
        self.assertEqual(len(app.keys),2)
        self.assertEqual(len(set(app.pick["values"])),3)
        app.names.insert("1.0","Demo.cls")
        self.root.update()
        app.pull.invoke()
        self.wait(lambda:not app.busy)
        self.assertIn("Class Demo",app.view.get("1.0","end"))
        self.assertEqual((self.dir/"院内连接.json").read_bytes(),legacy_bytes)
        book=simple_profiles.Book(self.dir,self.dir)
        latest=book.connections[book.current]
        self.assertEqual(latest["tls_pin"],old["tls_pin"])
        self.assertEqual(book.password(latest),"sample")
        self.assertTrue(book.auto(latest))
        self.assertEqual(book.state(latest),app.link.state)
        self.assertEqual(len(book.project_keys()),2)
        self.assertIn(book.current,book.project_keys())

    def test_link_rejects_different_certificate_before_credentials(self):
        server,old=self.local_tls()
        app=self.two_profiles({**old,"tls_pin":"F"*64})
        app.push.invoke()
        self.wait(lambda:not app.busy)
        self.assertIn("院内 Web 证书与原来绑定的不同",app.status_text)
        self.assertFalse(server.hits)
        self.assertFalse(app.book.file.exists())
        self.assertFalse(self.store.admin_overview(helpers.ADMIN_TOKEN)["pendingCount"])

    def test_expired_binding_rejected_before_http(self):
        server,old=self.local_tls(valid=False)
        app=self.two_profiles(old)
        app.names.insert("1.0","Demo.cls")
        app.pull.invoke()
        self.wait(lambda:not app.busy)
        self.assertIn("证书已过期",app.status_text)
        self.assertFalse(server.hits)
        self.assertFalse(app.book.file.exists())

    def test_unrecognized_cert_never_sent_a_password_or_saved(self):
        server,old=self.local_tls()
        app=self.two_profiles({k:v for k,v in old.items() if not k.startswith("tls_")})
        app.push.invoke()
        self.wait(lambda:not app.busy)
        self.assertIn("院内 Web",app.status_text)
        self.assertIsNotNone(app.dialog,app.status_text)
        self.assertTrue(app.pull.instate(["disabled"]))
        self.assertEqual(app.dialog.pin,old["tls_pin"])
        app.dialog.dismiss.invoke()
        self.assertIsNone(app.dialog)
        self.assertTrue(app.push.instate(["!disabled"]))
        self.assertEqual(app.fields["password"].get(),"sample")
        self.assertFalse(server.hits)
        self.assertFalse(app.book.file.exists())
        self.assertFalse(self.store.admin_overview(helpers.ADMIN_TOKEN)["pendingCount"])

    def test_relay_certificate_error_has_correct_location(self):
        server,old=self.local_tls()
        app=self.two_profiles(old)
        with patch.object(net_v2,"ping",side_effect=net_v2.NetError("TLS 握手失败","TLS")):
            app.push.invoke()
            self.wait(lambda:not app.busy)
        self.assertEqual(server.hits,["/api/atelier/"])
        self.assertIn("云端中转",app.status_text)
        self.assertIsNone(app.dialog)
        self.assertNotIn("院内 Web",app.status_text)
        self.assertFalse(app.book.file.exists())

    def unbound(self, old):
        return self.two_profiles({k:v for k,v in old.items() if not k.startswith("tls_")})

    def confirm_dialog(self,app,server,expected):
        self.wait(lambda:app.dialog or not app.busy)
        self.assertIsNotNone(app.dialog,app.status_text)
        self.assertFalse(server.hits)
        self.assertIn(expected,app.dialog.confirm["text"])
        self.assertFalse(app.book.file.exists())
        app.dialog.confirm.invoke()
        self.assertIsNone(app.dialog)
        self.wait(lambda:not app.busy)

    def restart_sender(self):
        self.finish()
        self.root=tk.Tk()
        self.root.withdraw()
        self.root.report_callback_exception=lambda t,e,tb:self.errors.append(e)
        return self.show()

    def test_tls18_csp_click_once_resume_then_restart_no_prompt(self):
        server,old=self.local_tls(web=True)
        app=self.unbound(old)
        app.names.insert("1.0",self.csp)
        self.root.update()
        app.pull.invoke()
        self.confirm_dialog(app,server,"继续拉取")
        self.assertEqual([self.csp],server.doc_hits)
        self.assertIn("test-only",app.view.get("1.0","end"))
        self.assertFalse(app.link)
        self.assertEqual(app.book.binding(old["url"]),(old["url"],old["tls_pin"]))
        self.assertNotIn(b"sample",app.book.file.read_bytes())
        self.assertNotIn(old["tls_pin"].encode(),app.book.file.read_bytes())
        self.assertFalse(self.store.admin_overview(helpers.ADMIN_TOKEN)["pendingCount"])
        app=self.restart_sender()
        self.assertEqual(app.book.binding(old["url"]),(old["url"],old["tls_pin"]))
        self.assertFalse(app.book.binding(old["url"]+"/other"))
        app.names.insert("1.0",self.csp)
        app.pull.invoke()
        self.wait(lambda:not app.busy)
        self.assertIsNone(app.dialog)
        self.assertEqual([self.csp,self.csp],server.doc_hits)

    def test_tls18_direct_push_once_delivers_original_csp(self):
        server,old=self.local_tls(web=True)
        app=self.unbound(old)
        app.names.insert("1.0",self.csp)
        self.root.update()
        app.push.invoke()
        self.confirm_dialog(app,server,"继续推送")
        self.wait(lambda:app.pair_code)
        profile=self.approve()
        self.wait(lambda:app.sent is not None)
        self.assertEqual([self.csp],server.doc_hits)
        rows=simple_inbox.inbox(profile)
        self.assertEqual(len(rows),1)
        dest,ok=rows[0].receive(self.dir/"received")
        self.assertTrue(ok)
        self.assertEqual((dest/self.csp).read_bytes(),server.docs[self.csp])

    def test_tls18_pair_without_names_then_foreground_task_after_restart(self):
        server,old=self.local_tls(web=True)
        app=self.unbound(old)
        app.push.invoke()
        self.confirm_dialog(app,server,"继续配对")
        self.wait(lambda:bool(app.pair_code))
        self.assertFalse(server.doc_hits)
        pairer=make_pairer(self.dir,self.base)
        (item,)=pairer.pending()
        self.assertEqual(item["verificationCode"],app.pair_code)
        pairer.confirm_match(item,item["name"])
        self.wait(lambda:app.link and app.link.env and not app.pair_code and not app.busy)
        route,device=app.link.env["routeId"],app.link.env["deviceId"]
        app=self.restart_sender()
        self.wait(lambda:app.link and app.link.agent and app.link.agent.get_status()["online"])
        self.assertEqual(old["tls_pin"],app.link.agent.env["atelier"]["tls_pin"])
        result=node_call({"dir":str(self.dir),"routeId":route,"deviceId":device,"name":self.csp})
        self.assertTrue(result["ok"] and result["ack"])
        self.assertEqual(result["hash"],hashlib.sha256(server.docs[self.csp]).hexdigest())
        self.assertEqual(server.doc_hits,[self.csp])
        self.assertFalse(app.dialog)

    def test_select_file_compare_then_bind_only_with_address(self):
        server,old=self.local_tls()
        app=self.show()
        app.fields["url"].set(old["url"])
        app.certificate_btn.invoke()
        self.wait(lambda:not app.busy)
        dialog=app.dialog
        self.assertTrue(dialog,app.status_text)
        test_pem=self.dir/"local-test.pem"
        dialog.compare(test_pem)  # contains a key as well as the certificate
        self.assertTrue(dialog.confirm.instate(["disabled"]))
        leaf=self.dir/"server.crt"
        start=b"-----BEGIN CERTIFICATE-----"
        leaf.write_bytes(start+test_pem.read_bytes().split(start)[1])
        fixture=runpy.run_path(str(Path(__file__).with_name("simulate-tls.py")))
        fixture["cert_pair"](self.dir)
        other=self.dir/"other.cer"
        other.write_bytes(start+test_pem.read_bytes().split(start)[1])
        dialog.compare(other)
        self.assertTrue(dialog.confirm.instate(["disabled"]))
        self.assertFalse(app.book.file.exists())
        with patch("simple_cert.filedialog.askopenfilename",return_value=str(leaf)):
            dialog.choose.invoke()
        self.assertTrue(dialog.confirm.instate(["!disabled"]))
        self.assertTrue(dialog.matches)
        dialog.confirm.invoke()
        self.wait(lambda:not app.busy)
        self.assertEqual(app.book.binding(old["url"]),(old["url"],old["tls_pin"]))
        self.assertFalse(app.book.saved)
        self.assertFalse(app.link)
        app.certificate_btn.invoke()
        self.wait(lambda:not app.busy)
        self.assertIsNone(app.dialog.confirm)
        app.dialog.dismiss.invoke()
        self.assertFalse(server.hits)

    def test_certificate_rotation_between_view_and_confirm_refused(self):
        server,old=self.local_tls()
        app=self.unbound(old)
        app.push.invoke()
        self.wait(lambda:app.dialog)
        fixture=runpy.run_path(str(Path(__file__).with_name("simulate-tls.py")))
        server.context,new_pin=fixture["cert_pair"](self.dir)
        self.assertNotEqual(new_pin,old["tls_pin"])
        app.dialog.confirm.invoke()
        self.wait(lambda:not app.busy)
        self.assertIn("发生变化",app.status_text)
        self.assertFalse(server.hits)
        self.assertFalse(app.book.file.exists())
        self.assertFalse(app.link)

    def test_stale_dialog_never_applies_to_changed_address(self):
        server,old=self.local_tls()
        app=self.unbound(old)
        app.push.invoke()
        self.wait(lambda:app.dialog)
        app.fields["url"].set(old["url"]+"/other")
        app.dialog.confirm.invoke()
        self.assertIn("已改变",app.status_text)
        self.assertFalse(server.hits)
        self.assertFalse(app.book.file.exists())

    def test_renewal_preserves_pairing_and_updates_live_and_restarted_readers(self):
        server,old=self.local_tls(web=True)
        app=self.unbound(old)
        app.push.invoke()
        self.confirm_dialog(app,server,"继续配对")
        self.wait(lambda:app.pair_code)
        self.approve()
        self.wait(lambda:app.link and app.link.agent and app.link.agent.get_status()["online"])
        identity=app.link.env["deviceId"]
        state=app.link.state
        fixture=runpy.run_path(str(Path(__file__).with_name("simulate-tls.py")))
        server.context,new=fixture["cert_pair"](self.dir)
        self.assertNotEqual(new,old["tls_pin"])
        hits=list(server.hits)
        app.names.insert("1.0",self.csp)
        app.pull.invoke()
        self.wait(lambda:not app.busy)
        self.assertIn("查看证书",app.status_text)
        self.assertIsNone(app.dialog)
        self.assertEqual(server.hits,hits)
        if not app.form.winfo_manager():
            app.edit.invoke()
        app.certificate_btn.invoke()
        self.wait(lambda:not app.busy)
        self.assertIn("更新绑定",app.dialog.confirm["text"])
        app.dialog.confirm.invoke()
        self.wait(lambda:not app.busy)
        self.assertEqual(server.hits,hits)
        self.assertEqual(app.link.agent.env["atelier"]["tls_pin"],new)
        self.assertEqual(app.link.env["deviceId"],identity)
        app.pull.invoke()
        self.wait(lambda:not app.busy)
        self.assertEqual([self.csp],server.doc_hits)
        app=self.restart_sender()
        self.wait(lambda:app.link and app.link.agent and app.link.agent.get_status()["online"])
        self.assertEqual(app.link.agent.env["atelier"]["tls_pin"],new)
        self.assertEqual(app.link.env["deviceId"],identity)
        self.assertEqual(app.link.state,state)
        self.assertFalse(app.dialog or app.pair_code)
        self.assertFalse(self.store.admin_overview(helpers.ADMIN_TOKEN)["pendingCount"])

    def test_reenter_password_without_reconfirming_saved_certificate(self):
        server,old=self.local_tls(web=True)
        app=self.unbound(old)
        app.fields["password"].set("wrong")
        app.names.insert("1.0",self.csp)
        app.pull.invoke()
        self.confirm_dialog(app,server,"继续拉取")
        self.assertIn("登录失败",app.status_text)
        self.assertFalse(app.book.saved)
        self.assertFalse(server.doc_hits)
        app.fields["password"].set("sample")
        app.pull.invoke()
        self.wait(lambda:not app.busy)
        self.assertFalse(app.dialog)
        self.assertEqual([self.csp],server.doc_hits)

    def test_reconnect_error_cannot_start_push_or_prompt(self):
        server,old=self.local_tls(web=True)
        app=self.unbound(old)
        app.names.insert("1.0",self.csp)
        with patch.object(simple_link.Link,"connect",side_effect=exchange.HospitalCertificateError(18,"TLS 18 · 自签名证书。")):
            app.connect(app._config(),"sample",create=False)
            self.wait(lambda:not app.busy)
        self.assertIsNone(app.dialog)
        self.assertIsNone(app.link)
        self.assertIn("查看证书",app.status_text)
        self.assertFalse(server.hits)
        self.assertFalse(app.book.file.exists())
        self.assertFalse(self.store.admin_overview(helpers.ADMIN_TOKEN)["pendingCount"])

    def test_legacy_preview_then_push_one_read_confirm_receipt(self):
        (self.dir/"院内连接.json").write_text(json.dumps({"demo":{**self.cfg,"names":NAME}}),encoding="utf-8")
        vault.write(vault.account(self.cfg),b'local-only')
        app=self.show()
        self.assertFalse(app.form.winfo_manager())
        self.assertEqual(app.lines(),[])
        self.assertFalse(app.link)
        self.assertEqual(self.atelier.doc_hits,[])
        self.assertEqual(app.pull["text"],"拉取本地代码")
        self.assertEqual(app.push["text"],"推送云端")
        app.templates.current(0)
        app.choose_list()
        self.root.update()
        app.pull.invoke()
        self.wait(lambda:not app.busy)
        self.assertIn("const value",app.view.get("1.0","end"))
        self.assertEqual(self.atelier.doc_hits,[NAME])
        self.assertEqual(self.store.admin_overview(helpers.ADMIN_TOKEN)["pendingCount"],0)
        self.atelier.docs[NAME]=b'// contents changed after preview'
        app.push.invoke()
        app.push.invoke()
        self.wait(lambda:bool(app.pair_code))
        profile=self.approve()
        self.wait(lambda:app.sent is not None)
        self.assertEqual(self.atelier.doc_hits,[NAME])
        app.push.invoke()
        self.assertIn("已推送",app.status_text)
        self.finish()
        deliveries=simple_inbox.inbox(profile)
        self.assertEqual(len(deliveries),1)
        self.root=tk.Tk()
        self.root.withdraw()
        self.root.report_callback_exception=lambda t,e,tb:self.errors.append(e)
        opened=[]
        def rows():
            return simple_inbox.inbox(profile),0,1
        receiver=receive_simple.Inbox(self.root,lookup=rows,directory=self.dir/"receipt",reveal=opened.append)
        self.app=receiver
        self.wait(lambda:len(receiver.rows)==1)
        receiver.get_btn.invoke()
        self.wait(lambda:bool(opened) and receiver.pending is None)
        self.assertEqual((opened[0]/NAME).read_bytes(),BODY)
        self.assertEqual(len(receiver.rows),0)

    def test_empty_list_connect_does_not_fetch_then_direct_send(self):
        app=self.show()
        for k,v in self.cfg.items():
            if k in app.fields:
                app.fields[k].set(v)
        app.fields["password"].set("local-only")
        app.push.invoke()
        self.wait(lambda:bool(app.pair_code))
        self.assertEqual(self.atelier.doc_hits,[])
        profile=self.approve()
        self.wait(lambda:app.link and app.link.env and not app.busy)
        self.assertEqual(simple_inbox.inbox(profile),[])
        self.assertFalse(app.form.winfo_manager())
        app.names.insert("1.0",NAME)
        self.root.update()
        app.push.invoke()
        self.wait(lambda:app.sent is not None)
        self.assertEqual(self.atelier.doc_hits,[NAME])
        self.assertEqual(len(simple_inbox.inbox(profile)),1)
        app.back()
        app.names.delete("1.0","end")
        app.names.insert("1.0","csp/demo/two.js")
        self.root.update()
        app.push.invoke()
        self.wait(lambda:not app.busy and app.sent is not None)
        self.assertEqual(self.atelier.doc_hits,[NAME,"csp/demo/two.js"])
        self.assertEqual(len(simple_inbox.inbox(profile)),2)
        self.finish()
        self.root=tk.Tk()
        self.root.withdraw()
        self.root.report_callback_exception=lambda t,e,tb:self.errors.append(e)
        app=self.show()
        self.wait(lambda:app.link and app.link.env and not app.busy)
        self.assertFalse(app.fields["password"].get())
        self.assertFalse(app.lines())
        self.assertFalse(app.form.winfo_manager())
        self.assertEqual(len(simple_inbox.inbox(profile)),2)
        self.assertEqual(self.atelier.doc_hits,[NAME,"csp/demo/two.js"])

    def test_pair_button_and_offline_push_with_real_workstation_profile(self):
        app=self.show()
        for k,v in self.cfg.items():
            if k in app.fields:
                app.fields[k].set(v)
        app.fields["password"].set("local-only")
        app.push.invoke()
        self.wait(lambda:bool(app.pair_code))
        def lookup():
            routes=list((self.dir/"routes").glob("*.json"))
            if not routes:
                return [],0,0
            profile=json.loads(routes[0].read_text(encoding="utf-8"))
            return simple_inbox.inbox(profile),0,1
        desktop=tk.Toplevel(self.root)
        desktop.withdraw()
        inbox=receive_simple.Inbox(desktop,lookup=lookup,directory=self.dir/"received",
                                    pairer=make_pairer(self.dir,self.base),reveal=lambda p:None)
        self.wait(lambda:inbox.pending is None)
        self.assertFalse(inbox.pairing)
        self.assertTrue(inbox.pair_btn.instate(["!disabled"]))
        inbox.pair_btn.invoke()
        self.wait(lambda:inbox.pending is None)
        self.assertTrue(inbox.pairing)
        self.assertEqual(inbox.pair.code.cget("text"),app.pair_code)
        self.assertEqual(inbox.pair.name.get(),self.cfg["project"])
        self.assertEqual(self.store.admin_overview(helpers.ADMIN_TOKEN)["pendingCount"],1)
        inbox.pair.name.set("演示医院全名")
        inbox.pair.button.invoke()
        self.wait(lambda:inbox.pending is None and not inbox.pairing and not app.pair_code)
        self.assertIn("已配对",inbox.info.cget("text"))
        self.assertFalse(inbox.rows)
        self.assertEqual(self.atelier.doc_hits,[])
        inbox.close()
        app.names.insert("1.0",NAME)
        self.root.update()
        app.push.invoke()
        self.wait(lambda:app.sent is not None)
        self.assertIn("已推送",app.status_text)
        self.finish()
        self.root=tk.Tk()
        self.root.withdraw()
        self.root.report_callback_exception=lambda t,e,tb:self.errors.append(e)
        opened=[]
        second=receive_simple.Inbox(self.root,lookup=lookup,directory=self.dir/"received",reveal=opened.append)
        self.app=second
        self.wait(lambda:second.pending is None)
        self.assertEqual(len(second.rows),1)
        self.assertTrue(second.rows[0].title.startswith("演示医院全名"))
        second.get_btn.invoke()
        self.wait(lambda:bool(opened) and second.pending is None)
        self.assertEqual((opened[0]/NAME).read_bytes(),BODY)
        self.assertFalse(second.rows)

    def test_no_implicit_enrollment_or_repeated_credentials(self):
        app=self.show()
        app.push.invoke()
        self.assertFalse(app.link)
        self.assertIn("医院项目",app.status_text)
        for k,v in self.cfg.items():
            if k in app.fields:
                app.fields[k].set(v)
        app.fields["password"].set("wrong-test-password")
        app.names.insert("1.0",NAME)
        self.root.update()
        app.pull.invoke()
        self.wait(lambda:not app.busy)
        self.assertFalse(app.book.file.exists())
        self.assertFalse(app.link)
        app.fields["password"].set("local-only")
        app.pull.invoke()
        self.wait(lambda:app.batch)
        app.edit_list.invoke()
        self.assertFalse(app.fields["password"].get())
        app.pull.invoke()
        self.wait(lambda:not app.busy)
        self.assertEqual(self.atelier.doc_hits,[NAME,NAME])
        self.assertEqual(self.store.admin_overview(helpers.ADMIN_TOKEN)["pendingCount"],0)


if __name__=="__main__":
    gc.disable()
    unittest.main()
