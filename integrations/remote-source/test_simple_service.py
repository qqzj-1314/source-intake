"""Windows-only, loopback relay + Atelier. SCM and elevation are simulated.
The real pollers, service dispatcher, DPAPI, paired credentials and Tk buttons run.
"""
import json
import os
from pathlib import Path
import runpy
import threading
import time
import tkinter as tk
import unittest
from unittest.mock import patch

import net_v2
import receive_simple
import service_v2 as win
import simple_inbox
import simple_link
import simple_profiles
import simple_pull
import simple_service
import test_simple_window as windows
from test_simple_link import node_call,make_pairer
import vault_v2


class FakeScm:
    def __init__(self,path):
        self.path=path
        self.state="not_installed"
        self.auto=False
        self.thread=None
        self.stop_callback=None
        self.calls=[]
        self.command=""
        self.account=""
        self.fail=False

    def query(self):
        return dict(installed=self.state!="not_installed", state=self.state,
                    autoStart=self.auto, binaryPath=self.command, account=self.account)

    def install(self,cmd,display_name,auto_start,account):
        assert self.state=="not_installed" and account==win.SERVICE_ACCOUNT
        self.command,self.account,self.auto,self.state=cmd,account,auto_start,"stopped"
        self.calls.append("install")

    def start(self):
        self.calls.append("start")
        if self.fail:
            raise win.ServiceError(1053,"simulated startup failure")
        assert self.state=="stopped"
        self.state="start_pending"
        self.thread=threading.Thread(target=win.run_service_dispatch,
             args=(self.path,self,simple_service.run_background),daemon=True)
        self.thread.start()

    def stop(self):
        self.calls.append("stop")
        if self.thread and self.thread.is_alive():
            self.stop_callback(win.SERVICE_CONTROL_STOP)
            self.thread.join(12)
            assert not self.thread.is_alive()

    def delete(self):
        assert self.state=="stopped"
        self.state="not_installed"
        self.calls.append("delete")

    def set_startup(self,kind):
        self.auto=kind==win.SERVICE_AUTO_START

    def register_ctrl_handler(self,callback):
        self.stop_callback=callback
        return 1

    def report_status(self,handle,state,exit_code=0,wait_hint=0):
        self.state=win.STATE_LABELS[state]

    def run_dispatcher(self,run):
        run()


@unittest.skipUnless(os.name=="nt","Windows DPAPI")
class ServiceTests(unittest.TestCase):
    def setUp(self):
        self.w=w=windows.WindowTests()
        self.addCleanup(w.doCleanups)
        w.setUp()
        self.addCleanup(w.tearDown)
        self.dir=w.dir
        state=self.dir/"data"/"HospitalServiceV2"
        program=self.dir/"program"/"HospitalServiceV2"
        exe=self.dir/"院内助手.exe"
        exe.write_bytes(b"synthetic executable placeholder")
        self.scm=FakeScm(state)
        manager=win.ServiceManager(self.scm,state,program,is_admin_fn=lambda:True,frozen_exe=exe)
        self.controller=w.service=simple_service.Controller(manager,self.elevate)
        # Only temp folders, no changes to machine ACLs or installed services.
        for name in ("apply_protected_acl","verify_protected_acl"):
            mock=patch.object(win,name,return_value=True)
            mock.start()
            self.addCleanup(mock.stop)
        self.addCleanup(self.scm.stop)
        self.server,old=w.local_tls(web=True)
        self.old=old
        self.app=w.unbound(old)
        self.wait=w.wait

    def elevate(self,action,key,owner):
        self.assertFalse(self.app.link.agent.get_status()["activeTask"])
        self.assertTrue(self.app.link.reader.hold.is_set())
        env=simple_service.verified_profile(key,owner,simple_profiles.Book(self.dir,self.dir),self.w.preset)
        self.controller.apply(action,env)

    def pair(self,orca=False):
        app=self.app
        self.assertFalse(app.service_btn.winfo_manager())
        app.push.invoke()
        self.w.confirm_dialog(app,self.server,"继续配对")
        self.wait(lambda:app.pair_code)
        if orca:
            pairer=make_pairer(self.dir,self.w.base)
            [item]=pairer.pending()
            pairer.confirm_match(item,item["name"])
            self.profile=json.loads(next((self.dir/"routes").glob("*.json")).read_text(encoding="utf-8"))
        else:
            self.profile=self.w.approve()
        self.wait(lambda:app.link and app.link.agent and app.link.agent.get_status()["online"]
                  and not app.busy and not app.pair_code and app.service_mode=="missing")
        self.assertTrue(app.service_btn.winfo_manager())
        self.target=simple_pull.devices(self.profile)[0]
        self.assertTrue(self.target.online)
        self.request=simple_pull.Pull(self.target,self.dir/"requests")
        self.name=self.w.csp
        self.out=self.dir/"收件"

    def start(self):
        app=self.app
        app.service_btn.invoke()
        self.wait(lambda:not app.busy)
        self.assertEqual(self.scm.state,"running",app.status_text)
        self.assertEqual(self.app.service_mode,"running")
        self.assertTrue(self.scm.auto)
        self.assertIn("服务运行中",app.indicator.cget("text"))
        self.assertFalse(app.link.agent.get_status()["online"])
        self.wait(lambda:self.status().get("online"))

    def status(self):
        try:
            return json.loads((self.scm.path/"agent-status.json").read_text(encoding="utf-8"))
        except (OSError,ValueError):
            return {}

    def test_service_owns_reader_with_closed_window_and_after_reboot(self):
        self.pair(orca=True)
        self.start()
        app=self.app
        original=app.link.env["deviceId"]
        saved=vault_v2.load_service_credentials(self.scm.path)
        self.assertEqual(saved["deviceId"],original)
        self.assertEqual(saved["atelier"]["tls_pin"],self.old["tls_pin"])
        marker=self.controller.marker.read_bytes()
        for secret in (b"sample", saved["agentToken"].encode(), self.old["url"].encode(),original.encode()):
            self.assertNotIn(secret,marker)
        self.w.finish()
        res=node_call({"dir":str(self.dir),"orca":True,"hospital":self.target.route["standardName"],"name":self.name})
        self.assertTrue(res["ok"] and res["online"] and res["ack"])
        self.assertEqual([self.name],self.server.doc_hits)
        self.scm.stop()
        self.assertTrue(self.scm.auto)
        self.scm.start()
        self.wait_without_tk(lambda:self.status().get("online"))
        out,ack=self.request.execute([self.name],self.out,wait=10)
        self.assertTrue(ack)
        self.assertEqual((out/self.name).read_bytes(),self.server.docs[self.name])
        self.assertEqual([self.name]*2,self.server.doc_hits)
        self.assertEqual(self.scm.calls.count("install"),1)

    def wait_without_tk(self,fn):
        end=time.monotonic()+10
        while not fn():
            if time.monotonic()>end:
                self.fail("Background service did not connect")
            time.sleep(.05)

    def test_reopen_manual_push_and_switch_back_to_window_and_uninstall(self):
        self.pair()
        self.start()
        app=self.app=self.w.restart_sender()
        self.wait(lambda:app.link and app.link.env and app.service_mode=="running")
        self.assertFalse(app.link.agent.get_status()["online"])
        app.names.insert("1.0",self.name)
        app.push.invoke()
        self.wait(lambda:app.sent or not app.busy)
        self.assertIn("保留至收取",app.status_text)
        [delivery]=simple_inbox.inbox(self.profile)
        self.assertTrue(delivery.receive(self.out)[1])
        app.change_service("stop")
        self.wait(lambda:not app.busy and app.link.agent.get_status()["online"])
        self.assertFalse(self.scm.auto)
        self.assertEqual(self.scm.state,"stopped")
        self.assertTrue(self.request.execute([self.name],self.out,wait=9)[1])
        app.change_service("start")
        self.wait(lambda:not app.busy)
        self.assertEqual(self.scm.state,"running",app.status_text)
        self.assertEqual(self.scm.calls.count("install"),1)
        app.change_service("remove")
        self.wait(lambda:not app.busy and app.link.agent.get_status()["online"])
        self.assertEqual(self.scm.state,"not_installed")
        self.assertFalse((self.scm.path/"service-credential.bin").exists())
        self.assertTrue((app.link.state/"user-credential.bin").is_file())
        self.assertEqual([self.name]*2,self.server.doc_hits)

    def test_cancel_uac_and_failed_start_resume_foreground(self):
        self.pair()
        app=self.app
        with patch.object(self.controller,"elevate",side_effect=simple_service.ControlError(1223)):
            app.service_btn.invoke()
            self.wait(lambda:not app.busy)
        self.assertIn("已取消",app.status_text)
        self.assertFalse(self.scm.calls)
        self.scm.fail=True
        app.service_btn.invoke()
        self.wait(lambda:not app.busy)
        self.wait(lambda:app.link.agent.get_status()["online"])
        self.assertFalse(self.scm.auto)
        self.assertEqual(self.scm.state,"stopped")
        self.assertTrue(self.request.execute([self.name],self.out,wait=9)[1])

    def test_unrelated_service_and_mismatched_credentials_never_replaced(self):
        self.pair()
        self.start()
        env=self.app.link.env
        foreign={**env,"deviceId":"c"*32}
        before=(self.scm.path/"service-credential.bin").read_bytes()
        for action in ("stop","remove","start","refresh"):
            with self.assertRaisesRegex(simple_service.ControlError,"另有"):
                self.controller.apply(action,foreign)
        with self.assertRaises(simple_service.ControlError):
            simple_service.verified_profile(self.app.book.current,"f"*64,self.app.book,self.w.preset)
        self.assertEqual(before,(self.scm.path/"service-credential.bin").read_bytes())
        self.assertEqual(self.scm.calls,["install","start"])
        self.scm.command="other app"
        with self.assertRaises(simple_service.ControlError):
            self.controller.apply("stop",env)
        self.assertEqual(self.scm.state,"running")

    def test_service_refresh_preserves_device_on_verified_certificate_renewal(self):
        self.pair()
        self.start()
        fixture=runpy.run_path(str(Path(__file__).with_name("simulate-tls.py")))
        self.server.context,pin=fixture["cert_pair"](self.dir)
        app=self.app
        app.edit.invoke()
        app.certificate_btn.invoke()
        self.wait(lambda:app.dialog)
        app.dialog.confirm.invoke()
        self.wait(lambda:not app.busy and app.service_mode=="changed")
        previous=vault_v2.load_service_credentials(self.scm.path)
        self.assertEqual(previous["atelier"]["tls_pin"],self.old["tls_pin"])
        app.change_service("refresh")
        self.wait(lambda:not app.busy)
        self.assertEqual(self.scm.state,"running",app.status_text)
        current=vault_v2.load_service_credentials(self.scm.path)
        self.assertEqual(current["atelier"]["tls_pin"],pin)
        self.assertEqual(previous["deviceId"],current["deviceId"])
        self.assertTrue(self.request.execute([self.name],self.out,wait=8)[1])

    def test_direct_pull_window_exact_file_no_duplicate_or_bos(self):
        self.pair()
        opened=[]
        top=tk.Toplevel(self.w.root)
        inbox=receive_simple.Inbox(top,lookup=lambda:([],0,1),directory=self.out,reveal=opened.append,
                  devices=lambda:([self.target],0),request=lambda t:self.request)
        self.addCleanup(inbox.close)
        self.wait(lambda:inbox.pending is None)
        inbox.pull_btn.invoke()
        self.wait(lambda:inbox.pending is None)
        self.assertTrue(inbox.pulling)
        self.assertIn("在线",inbox.pull.picker.get())
        self.assertFalse(self.server.doc_hits)
        inbox.pull.names.insert("1.0",self.name)
        self.w.root.update()
        self.assertTrue(inbox.get_btn.instate(["!disabled"]))
        inbox.get_btn.invoke()
        self.wait(lambda:inbox.pending is None)
        self.assertEqual(len(opened),1,inbox.info.cget("text"))
        self.assertEqual((opened[0]/self.name).read_bytes(),self.server.docs[self.name])
        self.assertEqual([self.name],self.server.doc_hits)
        self.assertFalse(self.request.file.exists())
        inbox.pull_btn.invoke()
        self.wait(lambda:inbox.pending is None)
        self.assertEqual("推送时间",inbox.list.heading("sent")["text"])
        self.assertNotIn("24 小时",inbox.info.cget("text"))

    def test_dropped_submit_reply_resume_original_and_ack_only_after_save(self):
        self.pair()
        real=net_v2.http_envelope
        def dropped(*args,**kwargs):
            reply=real(*args,**kwargs)
            if kwargs.get("method")=="PUT":
                raise net_v2.NetError("response lost")
            return reply
        with patch.object(net_v2,"http_envelope",side_effect=dropped):
            with self.assertRaisesRegex(ValueError,"继续收取"):
                self.request.execute([self.name],self.out)
        record=self.request.pending()
        self.assertNotIn(self.name.encode(),self.request.file.read_bytes())
        another=simple_pull.Pull(self.target,self.dir/"requests")
        self.assertEqual(record["taskId"],another.pending()["taskId"])
        with self.assertRaisesRegex(ValueError,"请先收取"):
            another.execute(["Demo.cls"],self.out)
        with patch.object(simple_inbox.Delivery,"save",side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                another.execute([self.name],self.out,wait=10)
        self.assertTrue(another.pending())
        self.assertEqual(self.w.store.get_task(self.profile["requesterToken"],record["taskId"])["status"],"succeeded")
        folder,ok=another.execute([self.name],self.out,wait=10)
        self.assertTrue(ok)
        self.assertEqual((folder/self.name).read_bytes(),self.server.docs[self.name])
        self.assertEqual(self.server.doc_hits,[self.name])
        self.assertFalse(another.pending())

    def test_offline_and_invalid_patterns_never_submit(self):
        self.pair()
        for bad in ["*.cls","Demo.js","../folder/item.js","csp/app/*","csp/app/data.csv"]:
            with self.assertRaises(ValueError):
                self.request.execute([bad],self.out,wait=0)
        with patch.object(simple_pull,"devices",return_value=[]):
            with self.assertRaisesRegex(ValueError,"未在线"):
                self.request.execute([self.name],self.out,wait=0)
        self.assertFalse(self.request.file.exists())
        self.assertFalse(self.server.doc_hits)
        with self.w.store._tx(False) as conn:
            self.assertEqual(conn.execute("select count(*) from tasks").fetchone()[0],0)
