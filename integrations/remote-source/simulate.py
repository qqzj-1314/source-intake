"""Synthetic test only. The optional --live run requires explicit local binding files."""
import sys, time, json, threading, tempfile, hashlib, subprocess
from http.server import HTTPServer, BaseHTTPRequestHandler
from pathlib import Path
from contextlib import contextmanager
from exchange import BASE, pack, b64, fetch, credentials, prepare, unlock, transfer, connection, check_names
import relay

@contextmanager
def running(server):
    with server:
        thread=threading.Thread(target=server.serve_forever,daemon=True)
        thread.start()
        try:
            yield "http://127.0.0.1:"+str(server.server_port)
        finally:
            server.shutdown()
            thread.join()

class FakeAtelier(BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass
    def do_GET(self):
        if self.headers.get("Authorization")!="Basic "+b64(b"demo:local-only"):
            return self.send_error(401)
        if self.path=="/api/atelier/":
            result={"content":{"api":1}}
        elif "sid=demo" not in self.headers.get("Cookie",""):
            return self.send_error(403)
        elif self.path=="/api/atelier/v1/DEMO/doc/Demo.Sample.cls":
            result={"name":"Demo.Sample.cls","content":["Class Demo.Sample Extends %RegisteredObject","{","/// 本地模拟","}"]}
        elif self.path.startswith("/api/atelier/v1/DEMO/doc//csp/demo/") and self.path.endswith("?binary=1"):
            name=self.path.split("?")[0].split("doc/")[1]
            result={"name":name,"enc":True,"content":[b64(web[name])]}
        else:
            return self.send_error(404)
        self.send_response(200)
        self.send_header("Set-Cookie","sid=demo; Path=/")
        self.end_headers()
        self.wfile.write(pack({"result":result}))

web={"/csp/demo/demo.js":"// 中文\r\nlet n=1;\r\n".encode(),"/csp/demo/demo.css":b".demo {color:blue;}\r\n","/csp/demo/demo.csp":b"<html>Demo</html>\n"}

def get(base,path,token):
    conn,prefix=connection(base)
    try:
        conn.request("GET",prefix+path,headers={"Authorization":"Bearer "+token})
        with conn.getresponse() as response:
            return response.status,response.read()
    finally:
        conn.close()

def main():
    plugin=Path(sys.argv[1]).resolve()
    live="--live" in sys.argv
    for bad in ["../secret.js","/csp/../bad.csp","demo.exe","a.js?password","*.cls","/a.js\n"]:
        try:
            check_names([bad])
            raise AssertionError("Invalid name accepted")
        except ValueError:
            pass
    with running(HTTPServer(("127.0.0.1",0),FakeAtelier)) as base:
        config=dict(project="模拟医院",environment="联调演示",url=base,namespace="DEMO",user="demo")
        names=["Demo.Sample.cls",*web]
        for pwd,docs in [("invalid",names),("local-only",["Missing.cls"])]:
            try:
                fetch(config,pwd,docs)
                raise AssertionError("Mock error was ignored")
            except ValueError:
                pass
        files=fetch(config,"local-only",names)
        assert all(files[k]==v for k,v in web.items())
    print("Mock Atelier: 4 files, cookie reuse, 401, 404, paths, CRLF OK",flush=True)
    with tempfile.TemporaryDirectory() as tmp:
        temp=Path(tmp)
        if live:
            home=Path.home()/".source-intake"
            pin=(home/"exchange-keys"/"发布口令.txt").read_text().strip()
            locked=(home/"exchange-keys"/"发布绑定.sib").read_bytes()
            cfg=home/"remote-reader.json"
            reader=json.loads(cfg.read_bytes())
            run(plugin,temp,config,files,reader,cfg,unlock(locked,pin),True)
        else:
            roles,reader,locked=credentials("local-test")
            with running(relay.create(0,roles)) as host:
                reader["baseUrl"]=host+relay.ROOT
                cfg=temp/"reader.json"
                cfg.write_bytes(pack(reader))
                run(plugin,temp,config,files,reader,cfg,unlock(locked,"local-test"),False)

def run(plugin,temp,config,files,reader,cfg,pair,live):
    token,key=pair
    base=reader["baseUrl"]
    assert get(base,"/manifest",token)[0]==403
    assert get(base,"/manifest",reader["readerToken"])[0]==404
    session,_,body=prepare(config,files,key,300)
    assert b"Demo.Sample" not in body and b"local-only" not in body
    transfer(token,session,body,base)
    try:
        assert get(base,"/files/"+session+"/"+"0"*32,reader["readerToken"])[0]==404
        try:
            transfer(token,session,body,base)
            raise AssertionError("Active snapshot replaced")
        except ValueError as e:
            assert "活动批次" in str(e)
        expected={name:hashlib.sha256(v).hexdigest() for name,v in files.items()}
        test=Path(__file__).with_name("simulate-plugin.mjs").read_text(encoding="utf8")
        test="const params="+json.dumps(dict(configPath=str(cfg),root=str(temp/"project"),expected=expected,local=not live))+";\n"+test
        subprocess.run(["node","--input-type=module"],input=test.encode(),cwd=plugin,check=True,timeout=100)
    finally:
        transfer(token,session,None,base)
    assert get(base,"/manifest",reader["readerToken"])[0]==404
    if not live:
        session,_,body=prepare(config,files,key,2)
        transfer(token,session,body,base)
        time.sleep(2.2)
        assert get(base,"/manifest",reader["readerToken"])[0]==404
    print("Exchange: writer/reader separation, active lock, unlisted id, revocation OK; live="+str(live))

if __name__=="__main__":
    main()
