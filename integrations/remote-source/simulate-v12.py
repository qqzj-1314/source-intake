"""End-to-end request, DPAPI claiming, wildcard expansion and large mixed batch."""
import json, tempfile, subprocess, sys, time, hashlib
from pathlib import Path
from http.server import HTTPServer
from simulate import FakeAtelier, running, get
import vault, exchange, relay

class Mock(FakeAtelier):
    docs={f"imedical/web/csp/dhcem.{i:03}.csp":("中文模拟\r\n"+str(i)).encode(("gbk","utf-16","utf-8")[i%3]) for i in range(205)}
    def do_POST(self):
        assert self.path=="/api/atelier/v1/DEMO/action/query"
        data=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert data["parameters"]==["imedical/web/csp/*","1","1","0","1","0","0"]
        assert "RoutineMgr_StudioOpenDialog" in data["query"]
        names=list(self.docs)+["imedical/web/csp/dhcem.exe","imedical/web/csp/dhcem/sub.js","imedical/web/csp/other.csp","other/dhcem.js"]
        self.send_response(200)
        self.end_headers()
        self.wfile.write(exchange.pack({"result":{"content":[{"Name":s,"Type":5} for s in names]}}))
    def do_GET(self):
        if "doc/imedical" not in self.path:
            return super().do_GET()
        name=self.path.split("doc/")[1].split("?")[0]
        assert self.path.endswith("?binary=1")
        self.send_response(200)
        self.end_headers()
        self.wfile.write(exchange.pack({"result":{"name":name,"enc":True,"content":[exchange.b64(self.docs[name])]}}))

def send(plugin,cfg,local):
    script="""
import {createRemoteReader} from './remote-reader.mjs';
const reader=createRemoteReader({configPath:process.argv[2],allowTestBaseUrl:process.argv[3]==='true'});
const r=await reader.sendRequest({project:'模拟联调',namespace:'DEMO',patterns:['imedical/web/csp/dhcem*','imedical/web/csp/dhcem.002.csp']});
if(!r.sent || r.count!==2) throw Error('request failed');
await reader.close();
"""
    subprocess.run(["node","--input-type=module","-",str(cfg),str(local).lower()],cwd=plugin,input=script.encode(),check=True,timeout=60)

def rejected(fn):
    try:
        fn()
    except ValueError:
        return
    raise AssertionError("invalid request accepted")

def test(plugin,tmp):
    roles,reader,locked=exchange.credentials("simulated")
    token,key=exchange.unlock(locked,"simulated")
    ticket,ident,wrap=vault.new_ticket(token,key)
    path=tmp/"demo.sib"
    path.write_bytes(ticket)
    assert key not in ticket and token.encode() not in ticket
    server=relay.create(0,roles)
    server.state=tmp
    (tmp/ident).write_bytes(wrap)
    vault.DIR=tmp/"first"
    with running(server) as url,running(HTTPServer(("127.0.0.1",0),Mock)) as iris:
        base=reader["baseUrl"]=url+relay.ROOT
        cfg=tmp/"reader.json"
        cfg.write_bytes(exchange.pack(reader))
        assert vault.pair(path,base)==(token,key)
        assert vault.pair(path,"http://127.0.0.1:1")== (token,key)
        vault.DIR=tmp/"second"
        rejected(lambda:vault.pair(path,base))
        conf=dict(project="模拟联调",namespace="DEMO",environment="mock",url=iris,user="demo")
        for bad in ("*", "demo/*", "demo/../x*", "d/a**","a*bc.js","demo/.hidden*","../a.js"):
            rejected(lambda:exchange.check_patterns([bad]))
        send(plugin,cfg,True)
        assert get(base,"/request",reader["readerToken"])[0]==403
        assert b"dhcem" not in server.pending[1]
        rejected(lambda:exchange.receive(conf|{"project":"wrong"},token,key,base))
        rejected(lambda:exchange.receive(conf,token,b"0"*32,base))
        patterns=exchange.receive(conf,token,key,base)
        assert len(patterns)==2
        assert len(exchange.fetch(conf,"local-only",patterns,True))==205
        files=exchange.fetch(conf,"local-only",patterns)
        assert files==Mock.docs
        assert all(exchange.decode_text(v)[1]=="中文模拟\r\n"+str(i) for i,v in enumerate(files.values()))
        session,_,raw=exchange.prepare(conf,files,key)
        exchange.transfer(token,session,raw,base)
        try:
            project=tmp/"project"
            expected={name:hashlib.sha256(data).hexdigest() for name,data in files.items()}
            script=Path(__file__).with_name("simulate-plugin.mjs").read_text(encoding="utf8")
            params=dict(configPath=str(cfg),root=str(project),expected=expected,local=True)
            subprocess.run(["node","--input-type=module"],input=("const params="+json.dumps(params)+";\n"+script).encode(),cwd=plugin,check=True,timeout=150)
            originals=next((project/".source-intake"/"batches").glob("*/originals"))
            for i,(name,data) in enumerate(files.items()):
                file=Path(name).name
                assert (project/"frontend"/"csp"/file).read_bytes()==("中文模拟\r\n"+str(i)).encode()
                assert next(originals.glob("*_"+file)).read_bytes()==data
        finally:
            exchange.transfer(token,session,None,base)
        server.pending=(int(time.time())-1,b"expired")
        assert get(base,"/request",token)[0]==404
        print("PASS encrypted request, isolated device, wildcard, dedup, 205 files, UTF8 copies and original snapshots")
if __name__=="__main__":
    with tempfile.TemporaryDirectory() as tmp:
        test(Path(sys.argv[1]).resolve(),Path(tmp))
