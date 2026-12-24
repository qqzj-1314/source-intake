"""Single active, short-lived exchange. Bind only to loopback behind the HTTPS gateway."""
import hashlib
import hmac
import json
import os
import re
import time
import base64
from pathlib import Path
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = "/source-exchange/v1"
MAX = 24 * 1024 * 1024
HEX = "[0-9a-f]{32}"

def valid_id(value):
    return isinstance(value, str) and re.fullmatch(HEX, value)

def parse_package(raw, now):
    data = json.loads(raw)
    if not isinstance(data, dict) or set(data) != {"session", "expiresAt", "files", "manifest"}:
        raise ValueError()
    session, expires, files = data["session"], data["expiresAt"], data["files"]
    if not valid_id(session) or type(expires) is not int or not now < expires <= now + 930:
        raise ValueError()
    if not isinstance(files, dict) or not files:
        raise ValueError()
    import base64
    manifest = base64.b64decode(data["manifest"], validate=True)
    if not 28 < len(manifest) <= 262144 + 28:
        raise ValueError()
    blobs = {}
    total = 0
    for key, encoded in files.items():
        if not valid_id(key):
            raise ValueError()
        blob = base64.b64decode(encoded, validate=True)
        if not 28 < len(blob) <= 4194304 + 28:
            raise ValueError()
        total += len(blob) - 28
        if total > 16777216:
            raise ValueError()
        blobs[key] = blob
    return session, expires, manifest, blobs

class Exchange(HTTPServer):
    active = None
    pending = None
    state = None
    def service_actions(self):
        if self.pending and self.pending[0] <= time.time():
            self.pending = None
        if self.active and self.active[1] <= time.time():
            self.active = None

    def handle_error(self, request, client_address):
        # Never log headers or user payloads.
        pass

class Handler(BaseHTTPRequestHandler):
    timeout = 15
    server_version = "Exchange"
    sys_version = ""
    def log_message(self, *args):
        pass

    def reply(self, code, body=b""):
        self.send_response(code)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        if body:
            self.wfile.write(body)

    def authorized(self, role):
        auth = self.headers.get("Authorization", "")
        if not auth.startswith("Bearer ") or len(auth) != 51:
            return False
        return hmac.compare_digest(hashlib.sha256(auth[7:].encode()).hexdigest(), self.server.roles[role])

    def do_POST(self):
        # A pre-issued capability is bound once to a random DPAPI-protected
        # device secret. Same-device retries survive lost responses and restarts.
        if self.path != ROOT+"/activate" or not self.server.state:
            return self.reply(404)
        auth=self.headers.get("Authorization","")
        if not auth.startswith("Bearer ") or len(auth)!=51:
            return self.reply(403)
        if self.headers.get("Content-Length")!="32" or "Transfer-Encoding" in self.headers:
            return self.reply(400)
        try:
            cap=base64.b64decode(auth[7:],validate=True)
            ticket=self.server.state/hashlib.sha256(cap).hexdigest()
            secret=ticket.read_bytes()
            device=self.rfile.read(32)
            if len(device)!=32 or len(secret)!=32 or len(cap)!=32:
                return self.reply(403)
            claim=ticket.with_suffix(".claim")
            fingerprint=hashlib.sha256(device).digest()
            try:
                with claim.open("xb") as f:
                    f.write(fingerprint)
            except FileExistsError:
                if not hmac.compare_digest(fingerprint,claim.read_bytes()):
                    return self.reply(403)
        except (OSError,ValueError):
            return self.reply(403)
        self.reply(200,secret)

    def do_PUT(self):
        match=re.fullmatch(ROOT+r"/request/([0-9]{10})",self.path)
        if match:
            if not self.authorized("reader"):
                return self.reply(403)
            expires=int(match[1])
            try:
                n=int(self.headers.get("Content-Length","0"))
            except ValueError:
                return self.reply(400)
            if not 28<n<=65536+28 or "Transfer-Encoding" in self.headers:
                return self.reply(413)
            raw=self.rfile.read(n)
            now=time.time()
            if len(raw)!=n or not now<expires<=now+930:
                return self.reply(400)
            self.server.pending=(expires,raw)
            return self.reply(201)
        if not self.authorized("writer"):
            return self.reply(403)
        if self.path != ROOT + "/snapshot":
            return self.reply(404)
        self.server.service_actions()
        if self.server.active:
            return self.reply(409)
        try:
            n = int(self.headers.get("Content-Length", "0"))
            if not 0 < n <= MAX or "Transfer-Encoding" in self.headers:
                return self.reply(413)
            raw = self.rfile.read(n)
            if len(raw) != n:
                return self.reply(400)
            self.server.active = parse_package(raw, time.time())
        except (ValueError, KeyError, TypeError, RecursionError, OverflowError):
            return self.reply(400)
        self.reply(201)

    def do_DELETE(self):
        if not self.authorized("writer"):
            return self.reply(403)
        if self.server.pending and self.path==ROOT+"/request/"+hashlib.sha256(self.server.pending[1]).hexdigest():
            self.server.pending=None
            return self.reply(204)
        if self.server.active and self.path == ROOT + "/snapshot/" + self.server.active[0]:
            self.server.active = None
            return self.reply(204)
        self.reply(404)

    def do_GET(self):
        if self.path == ROOT+"/request":
            if not self.authorized("writer"):
                return self.reply(403)
            self.server.service_actions()
            if not self.server.pending:
                return self.reply(404)
            expires,raw=self.server.pending
            return self.reply(200,str(expires).encode()+b"\n"+raw)
        if not self.authorized("reader"):
            return self.reply(403)
        self.server.service_actions()
        if not self.server.active:
            return self.reply(404)
        session, _, manifest, files = self.server.active
        if self.path == ROOT + "/manifest":
            return self.reply(200, manifest)
        match = re.fullmatch(ROOT + "/files/" + session + "/(" + HEX + ")", self.path)
        if match and match[1] in files:
            return self.reply(200, files[match[1]])
        self.reply(404)

def create(port, roles):
    if set(roles) != {"reader", "writer"} or len(set(roles.values())) != 2 or not all(
            re.fullmatch("[0-9a-f]{64}", val) for val in roles.values()):
        raise ValueError("Invalid authorization settings")
    httpd = Exchange(("127.0.0.1", port), Handler)
    httpd.roles = roles
    return httpd

if __name__ == "__main__":
    with open(os.environ["EXCHANGE_ROLES"], encoding="ascii") as stream:
        server = create(int(os.environ["EXCHANGE_PORT"]), json.load(stream))
    if os.environ.get("STATE_DIRECTORY"):
        server.state=Path(os.environ["STATE_DIRECTORY"])
    server.serve_forever()
