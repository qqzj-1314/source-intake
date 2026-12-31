import hashlib
import json
import os
import queue
import shutil
import subprocess
import time
import unittest
from pathlib import Path
from unittest.mock import patch
import test_v21 as support
import simple_link
import simple_pair
import simple_profiles
import simple_inbox
import exchange
import vault
import vault_v2

HERE = Path(__file__).resolve().parent
NAME = 'csp/demo/check.js'
BODY = b'// sample\r\nconst value = 42;\r\n'
NODE = r"""
import {createRemoteV2Admin} from './remote-v2-admin.mjs';
import {createRemoteV2Client} from './remote-v2-client.mjs';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {readFileSync} from 'node:fs';
const r=JSON.parse(readFileSync(0,'utf8'));
const opts={allowTestBaseUrl:true,configDir:join(r.dir,'routes'),tempDir:join(r.dir,'temp'),pollIntervalMs:100}
if(r.pair){
  const {pairing}=await import('../integrations/remote-source/simple_pair.mjs');
  const admin=createRemoteV2Admin({...opts,adminConfig:r.admin,agentVersion:'2.2.0'});
  try{console.log(JSON.stringify(await pairing(r.pair, admin)))}
  finally{await admin.close()}
}else if(r.orca){
  const {targetsFor}=await import('../integrations/orca-intake/src/gateway-target.ts');
  const {createRemoteV2Client}=await import('../integrations/orca-intake/src/managed/remote-v2-client.mjs');
  const client=createRemoteV2Client(opts);
  const host=setInterval(()=>{},1000);
  try{
    const [row]=(await client.status()).routes;
    const profile=await client.findProfile(row.routeId);
    const site={hospital:r.hospital,campus:'',version:'demo',baseDir:r.dir,root:r.dir};
    const state={owner:'',roots:[null,null,null]};
    const targets=targetsFor(site,row,profile,state);
    const wrong=targetsFor({...site,hospital:'different'},row,profile,state);
    const [t]=targets;
    const req=await client.submitTask({routeId:t.routeId,deviceId:t.deviceId,patterns:[r.name]});
    const reply=await client.waitTask({...req,waitMs:18000});
    const hash=reply.ok?createHash('sha256').update(await readFile(reply.items[0].path)).digest('hex'):null;
    console.log(JSON.stringify({ok:reply.ok,hash,ack:reply.confirmed,online:t.online,other:wrong.length}))
  }finally{clearInterval(host);await client.close()}
}else if(r.app){
  const admin=createRemoteV2Admin({...opts,adminConfig:r.admin})
  let res=await admin.approveAndProvision({appId:r.app,verificationCode:r.code,confirmedOnSite:true})
  console.log(JSON.stringify({routeId:res.routeId,deviceId:res.deviceId,ok:res.ok}))
}else{
  const client=createRemoteV2Client(opts);
  // The desktop host usually keeps Node alive between unref'ed poll timers.
  const host=setInterval(()=>{},1000);
  try{
    const req=await client.submitTask({routeId:r.routeId,deviceId:r.deviceId,patterns:[r.name]});
    const reply=await client.waitTask({...req,waitMs:18000});
    const hash=reply.ok?createHash("sha256").update(await readFile(reply.items[0].path)).digest("hex"):null;
    console.log(JSON.stringify({ok:reply.ok,hash,ack:reply.confirmed,code:reply.errorCode}))
  }finally{clearInterval(host);await client.close()}
}
"""


def node_call(data):
    r = subprocess.run(["node", "--experimental-strip-types", "--input-type=module", "-e", NODE], cwd=HERE.parents[1] / "plugin",
                       input=json.dumps(data), capture_output=True, encoding="utf-8", timeout=35)
    if r.returncode:
        raise ValueError(r.stderr[:480])
    return json.loads(r.stdout)


def make_pairer(directory, base):
    def test_request(data):
        return node_call({"dir":str(directory),"admin":{"version":1,"baseUrl":base,
                         "adminToken":support.ADMIN_TOKEN,"issuerPrivateKey":support.ISSUER_PRIV_B64},
                         "pair":data})
    return simple_pair.Pairer(test_request)


@unittest.skipUnless(os.name == 'nt', "Windows DPAPI")
class LinkTest(support.Relay21Base):
    def setUp(self):
        super().setUp()
        self.root = Path(self.td.name)
        self.cfg = {"project":"演示医院", "environment":"测试库", "url":self.atelier_url,
                    "namespace":"DHC-APP","user":"demo","campus":"-"}
        self.preset = {"baseUrl":self.base, "issuerPublicKey":support.ISSUER_PUB_B64, "relayTlsPin":""}
        self.atelier.docs[NAME] = BODY

    @unittest.skipUnless(shutil.which("node") and (HERE.parent / "orca-intake/src/gateway-target.ts").is_file(),
                         "requires the Orca worktree and Node.js")
    def test_confirmed_match_only_and_orca_target_for_legacy_site(self):
        state=self.root/"app"
        pairer=make_pairer(self.root,self.base)
        events=queue.Queue()
        link=simple_link.Link(state,self.preset,self.cfg,"local-only",lambda k,v:events.put((k,v)),poll_delay=.15)
        link.start(create=True)
        self.addCleanup(link.stop)
        name="演示医院全名"
        event,code=events.get(timeout=12)
        self.assertEqual(event,"pairing")
        items=pairer.pending()
        self.assertEqual(len(items),1)
        item=items[0]
        self.assertEqual(item['verificationCode'],code)
        self.assertEqual(item['name'],self.cfg['project'])
        self.assertEqual(item['campus'],'-')
        self.assertNotIn("devicePk", item)
        for changed in ({"verificationCode":"WRONG"},{"environment":"other"},{"deviceFingerprint":"other"}):
            with self.assertRaises(ValueError):
                pairer.confirm_match({**item,**changed},name)
        with self.assertRaises(ValueError):
            pairer.call("pair",item=item,name=name,matchConfirmed=False)
        self.assertEqual(len(pairer.pending()),1)
        pairer.confirm_match(item,name)
        self.assertFalse(pairer.pending())
        deadline=time.monotonic()+15
        while not (link.agent and link.agent.get_status()["online"]) and time.monotonic()<deadline:
            time.sleep(.12)
        self.assertTrue(link.agent and link.agent.get_status()["online"])
        result=node_call({"dir":str(self.root),"orca":True,"hospital":name,"name":NAME})
        self.assertTrue(result['ok'] and result['online'] and result['ack'])
        self.assertEqual(result['other'],0)
        self.assertEqual(result['hash'],hashlib.sha256(BODY).hexdigest())
        self.assertEqual(self.atelier.doc_hits,[NAME])
        link.stop()
        link._worker.join(8)

    def test_certificate_binding_is_local_authenticated_and_scoped(self):
        url="https://host.example:2443/site"
        old={**self.cfg,"url":url,"tls_url":url,"tls_pin":"1"*64}
        current={**self.cfg,"url":url,"project":"demo new","environment":"test"}
        with patch.object(vault, "DIR",self.root/"vault"):
            legacy=self.root/"院内连接.json"
            legacy.write_text(json.dumps({"old":old}),encoding="utf-8")
            book=simple_profiles.Book(self.root,self.root)
            self.assertNotIn("tls_pin",book.for_action(current))
            vault.write(vault.account(old),b"sample")
            self.assertEqual(book.for_action(current)["tls_pin"],old["tls_pin"])
            self.assertFalse(book.password(current))
            for diff in ({"url":url+"/other"},{"url":url.replace("2443","2444")},
                         {"url":url.replace("host","other")},{"user":"other"},{"namespace":"NEXT"}):
                self.assertNotIn("tls_pin",book.for_action({**current,**diff}))
            self.assertNotIn("tls_pin",current)
            other={**old,"tls_pin":"2"*64,"project":"other"}
            book.legacy.add(book.add(other))
            vault.write(vault.account(other),b"sample")
            with self.assertRaisesRegex(ValueError,"多份不同"):
                book.for_action(current)
            self.assertEqual(book.for_action(old)["tls_pin"],old["tls_pin"])

    def test_saved_binding_keeps_list_but_hides_only_the_duplicate(self):
        url="https://host.example:2443"
        original={**self.cfg,"url":url}
        pinned={**original,"tls_url":url,"tls_pin":"1"*64}
        copy={**original,"user":"other"}
        book=simple_profiles.Book(self.root,self.root)
        original_key=book.add(original)
        book.templates[original_key]=NAME
        copy_key=book.add(copy)
        book.remember(pinned,"sample",online=True)
        self.assertEqual(book.project_keys(),[copy_key,book.current])
        self.assertEqual(book.lists(pinned)["上次清单"],NAME)
        self.assertNotIn("上次清单",book.lists(copy))
        self.assertIn(original_key,book.connections)

    def test_previous_pair_preserves_profile_and_device_key(self):
        url="https://host.example:2443"
        old={**self.cfg,"url":url,"tls_url":url,"tls_pin":"1"*64}
        current={**self.cfg,"url":url,"project":"demo new"}
        book=simple_profiles.Book(self.root,self.root)
        book.remember(old,"sample")
        self.assertEqual(book.for_action(current)["tls_pin"],old["tls_pin"])
        book.remember(current,"different",online=True)
        restored=simple_profiles.Book(self.root,self.root)
        self.assertEqual(restored.for_action(current),current)
        self.assertEqual(restored.password(current),"different")
        self.assertEqual(restored.state(current),book.state(current))

    def test_legacy_settings_password_and_no_plaintext(self):
        old = {k:v for k,v in self.cfg.items() if k != "campus"}
        target = self.root / "院内连接.json"
        encoded = json.dumps({"demo":{**old,"names":NAME}}).encode()
        target.write_bytes(encoded)
        with patch.object(vault,'DIR', self.root/"old-credentials"):
            vault.write(vault.account(old), b"local-only")
            book = simple_profiles.Book(self.root,self.root)
            loaded = book.connections[book.current]
            self.assertEqual(self.cfg, loaded)
            self.assertEqual("local-only", book.password(loaded))
            self.assertEqual({"上次清单": NAME}, book.lists(loaded))
            self.assertFalse(book.auto(loaded))
            self.assertFalse(book.password({**loaded,"url":"https://elsewhere.example"}))
            book.remember(loaded, book.password(loaded), NAME, True)
            self.assertNotIn(b"local-only", book.file.read_bytes())
            self.assertEqual(encoded, target.read_bytes())
            book = simple_profiles.Book(self.root, self.root)
            self.assertTrue(book.auto(self.cfg))
            self.assertEqual("local-only", book.password(self.cfg))
            self.assertEqual("new", book.password(self.cfg, "new"))
            self.assertFalse(book.password({**self.cfg,"user":"other"}))

    @unittest.skipUnless(shutil.which('node'), "requires Node")
    def test_pair_foreground_restart_automatic_fetch_and_push(self):
        events = queue.Queue()
        state = self.root / "app"
        def notify(k,v):
            events.put((k,v))
        def next_evt(event):
            until=time.monotonic()+15
            while time.monotonic()<until:
                k,v=events.get(timeout=12)
                if k=='error':
                    raise v
                if k==event:
                    return v
            raise TimeoutError(event)
        link=simple_link.Link(state,self.preset,self.cfg,"local-only",notify,poll_delay=.15)
        self.addCleanup(link.stop)
        link.start(create=True)
        code = next_evt("pairing")
        app = self.store.admin_overview(support.ADMIN_TOKEN)["applications"][0]
        res = node_call({"dir":str(self.root),"admin":{"version":1,"baseUrl":self.base,
                         "adminToken":support.ADMIN_TOKEN,"issuerPrivateKey":support.ISSUER_PRIV_B64},
                         "app":app["appId"],"code":code})
        self.assertTrue(res['ok'])
        self.assertEqual(res['deviceId'][-8:], next_evt("connected"))
        result=node_call({"dir":str(self.root),**res,"name":NAME})
        self.assertTrue(result["ack"] and result["ok"])
        self.assertEqual(result["hash"], hashlib.sha256(BODY).hexdigest())
        link.stop()
        link._worker.join(8)
        restarted=simple_link.Link(state,self.preset,self.cfg,"local-only",notify,poll_delay=.15)
        self.addCleanup(restarted.stop)
        self.assertTrue(restarted.connect(create=False))
        self.assertEqual(self.store.admin_overview(support.ADMIN_TOKEN)["pendingCount"],0)
        self.assertEqual(self.atelier.doc_hits,[NAME])
        files=exchange.fetch(self.cfg,"local-only",[NAME])
        self.assertFalse(restarted.send(files)['duplicate'])
        self.assertTrue(restarted.send(files)['duplicate'])
        profile=json.loads(next((self.root/'routes').glob('*.json')).read_text(encoding="utf-8"))
        restarted.stop()
        rows=simple_inbox.inbox(profile)
        self.assertEqual(len(rows),1)
        path,confirmed=rows[0].receive(self.root/"delivered")
        self.assertTrue(confirmed)
        self.assertEqual((path/NAME).read_bytes(), BODY)
        self.assertFalse(simple_inbox.inbox(profile))
        self.assertEqual(self.atelier.query_hits,0)
        self.assertNotIn(b'local-only',(state/'user-credential.bin').read_bytes())
        with self.assertRaises(ValueError):
            simple_link.Link(state,self.preset,{**self.cfg,"namespace":"OTHER"},"local-only",notify).connect(create=False)


if __name__ == "__main__":
    unittest.main()
