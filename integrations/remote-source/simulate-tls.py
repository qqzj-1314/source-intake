"""Local TLS fixtures for hospital publisher. No real credentials, server or patient data."""
from datetime import datetime, timezone, timedelta
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
import ssl
import hashlib
import json
import exchange as ex
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec

def cert_pair(dir,valid=True):
    key=ec.generate_private_key(ec.SECP256R1())
    identity=x509.Name([x509.NameAttribute(x509.oid.NameOID.COMMON_NAME, "127.0.0.1")])
    now=datetime.now(timezone.utc)
    cert=(x509.CertificateBuilder().subject_name(identity).issuer_name(identity)
          .public_key(key.public_key()).serial_number(x509.random_serial_number())
          .not_valid_before(now-timedelta(days=3))
          .not_valid_after(now+timedelta(days=30 if valid else -1))
          .sign(key,hashes.SHA256()))
    path=dir/"local-test.pem"
    path.write_bytes(key.private_bytes(serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,serialization.NoEncryption())+cert.public_bytes(serialization.Encoding.PEM))
    ctx=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(str(path))
    return ctx,hashlib.sha256(cert.public_bytes(serialization.Encoding.DER)).hexdigest().upper()

class Server(HTTPServer):
    def get_request(self):
        sock,addr=super().get_request()
        return self.context.wrap_socket(sock,server_side=True),addr

class Demo(BaseHTTPRequestHandler):
    def log_message(self,*args): pass
    def handle(self):
        # Windows may send RST when inspection or invalid pins end before HTTP.
        try:
            super().handle()
        except ConnectionResetError:
            if getattr(self,"requestline",""):
                raise
    def do_GET(self):
        s=self.server
        s.hits.append(self.path)
        if self.headers.get("Authorization")!="Basic "+ex.b64(b"demo:sample"):
            self.send_error(401)
            return
        if self.path=="/api/atelier/":
            content={"api":6,"version":"IRIS Mock 2023.1.1","namespaces":s.spaces}
            if s.switch:
                s.context=s.switch
        elif self.path=="/api/atelier/v6/DHC-APP/doc/Demo.cls":
            content=["Class Demo","{","}"]
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Connection","close")
        self.end_headers()
        self.wfile.write(json.dumps({"result":{"content":content}}).encode())

def deny(server,reason,action,expected=0):
    count=len(server.hits)
    try:
        action()
        raise AssertionError("operation must fail")
    except ValueError as e:
        assert reason in str(e),str(e)
        assert "sample" not in str(e)
    assert len(server.hits)==count+expected,(reason,server.hits)

def run():
    with TemporaryDirectory() as td,Server(("127.0.0.1",0),Demo) as s:
        first,pin=cert_pair(Path(td))
        second,_=cert_pair(Path(td))
        old,expired=cert_pair(Path(td),False)
        s.context=first
        s.hits=[]
        s.switch=None
        s.spaces=["%SYS","DHC-APP","DHC-APP","USER"]
        Thread(target=s.serve_forever,daemon=True).start()
        url="https://127.0.0.1:"+str(s.server_port)
        cfg=dict(url=url,user="demo")
        try:
            d=ex.inspect_certificate(url)
            assert d["fingerprint"]==pin and d["issuer"]==d["subject"] and s.hits==[]
            deny(s,"TLS",lambda:ex.test_connection(cfg,"sample"))
            cfg.update(tls_pin=pin,tls_url=url+"/other")
            deny(s,"绑定",lambda:ex.test_connection(cfg,"sample"))
            cfg.update(tls_url=url)
            deny(s,"401",lambda:ex.test_connection(cfg,"wrong"),1)
            info=ex.test_connection(cfg,"sample")
            assert info["api"]==6 and info["namespaces"]==["%SYS","DHC-APP","USER"]
            s.spaces=[]
            assert not ex.test_connection(cfg,"sample")["namespaces"]
            cfg.update(namespace="DHC-APP")
            s.spaces=["DHC-APP"]
            assert ex.fetch(cfg,"sample",["Demo.cls"])["Demo.cls"]==b"Class Demo\n{\n}\n"
            s.switch=second
            deny(s,"证书已变化",lambda:ex.fetch(cfg,"sample",["Demo.cls"]),1)
            deny(s,"证书已变化",lambda:ex.test_connection(cfg,"sample"))
            s.context=old
            cfg.update(tls_pin=expired)
            deny(s,"过期",lambda:ex.test_connection(cfg,"sample"))
            deny(s,"过期",lambda:ex.inspect_certificate(url))
            assert ex.connection(ex.BASE)[0]._context.verify_mode==ssl.CERT_REQUIRED
            print("PASS TLS: untrusted default, no-HTTP inspection, address lock, authorized self-signed CN only, namespaces, empty list, 401, read, rotation on reconnect, expiration, independent cloud verification")
        finally:
            s.shutdown()

if __name__=="__main__":run()
