"""Local, operator-selected Atelier export and explicit encrypted publication."""
import base64
import hashlib
import http.client
import json
import os
import re
import secrets
import ssl
import time
import hmac
import socket
from contextlib import contextmanager
from datetime import datetime, timezone
from cryptography import x509
from http.cookies import SimpleCookie
from urllib.parse import urlsplit, quote
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.exceptions import InvalidTag

BASE = "https://175.24.204.222/source-exchange/v1"
BIND = b"source-exchange/writer-v1"
LIMIT = 4194304

def b64(raw):
    return base64.b64encode(raw).decode("ascii")

def pack(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode()

def password_key(pin, salt):
    return hashlib.pbkdf2_hmac("sha256", pin.encode(), salt, 600000, 32)

def seal(key, aad, data):
    nonce = os.urandom(12)
    return nonce + AESGCM(key).encrypt(nonce, data, aad)

def credentials(pin):
    writer, reader, shared = [b64(os.urandom(32)) for _ in range(3)]
    roles = {k: hashlib.sha256(v.encode()).hexdigest() for k,v in (("writer",writer),("reader",reader))}
    salt = os.urandom(16)
    locked = salt + seal(password_key(pin,salt), BIND, pack(dict(writerToken=writer,sharedKey=shared)))
    return roles, dict(baseUrl=BASE,readerToken=reader,sharedKey=shared), locked

def unlock(raw, pin):
    try:
        obj = json.loads(AESGCM(password_key(pin,raw[:16])).decrypt(raw[16:28],raw[28:],BIND))
        return obj["writerToken"],base64.b64decode(obj["sharedKey"],validate=True)
    except (InvalidTag,ValueError,KeyError):
        raise ValueError("绑定文件或解锁口令不正确") from None

def connection(base, timeout=15):
    u = urlsplit(base)
    if not u.hostname or u.username is not None or u.query or u.fragment or not re.fullmatch(r"(/[\w.-]+)*/?",u.path) or ".." in u.path:
        raise ValueError("请填写有效的服务地址和路径前缀")
    if u.scheme == "https":
        conn = http.client.HTTPSConnection(u.hostname,u.port,timeout=timeout,context=ssl.create_default_context())
    elif u.scheme == "http" and u.hostname in ("localhost","127.0.0.1","::1"):
        conn = http.client.HTTPConnection(u.hostname,u.port,timeout=timeout)
    else:
        raise ValueError("远端必须使用证书受信任的 HTTPS，仅本机回环可使用 HTTP")
    return conn,u.path.rstrip("/")

def _endpoint(base):
    """Parse only the locally configured hospital endpoint, never a server redirect."""
    u = urlsplit(base)
    if (not u.hostname or u.username is not None or u.query or u.fragment or
        not re.fullmatch(r"(/[\w.-]+)*/?",u.path) or ".." in u.path or
        u.port == 0 or any(ch.isspace() for ch in base)):
        raise ValueError("请填写完整 Web 地址，例如 https://his.example:443")
    if u.path.rstrip("/").lower().endswith("/api/atelier"):
        raise ValueError("Web 地址请去掉末尾 /api/atelier/，程序会自动追加。")
    return u

def _manual_context():
    # Only for inspecting a leaf with no HTTP traffic, or for authenticating the
    # exact, independently verified leaf in _BoundHTTPS.connect on every socket.
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx

def _leaf(sock):
    der = sock.getpeercert(binary_form=True)
    if not der:
        raise ValueError("服务未返回证书。")
    cert = x509.load_der_x509_certificate(der)
    now = datetime.now(timezone.utc)
    if now < cert.not_valid_before_utc:
        raise ValueError("证书尚未生效，请检查电脑时间或联系院方。")
    if now > cert.not_valid_after_utc:
        raise ValueError("证书已过期，请联系院方更新证书。")
    return cert, hashlib.sha256(der).hexdigest().upper()

class HospitalCertificateError(ValueError):
    """A local system-trust failure (distinct from relay and Atelier errors)."""
    def __init__(self, code, message):
        super().__init__(message)
        self.verify_code = code


@contextmanager
def _diagnose():
    try:
        yield
    except ssl.SSLCertVerificationError as exc:
        reason = {
            9:"证书尚未生效",10:"证书已过期",18:"自签名证书",19:"证书链包含自签名证书",
            20:"找不到受信任的颁发机构",21:"证书信任链不完整",62:"证书中的主机名不匹配",
            64:"证书未包含匹配的 IP 地址",
        }.get(exc.verify_code, exc.verify_message)
        hint = "请检查电脑时间或联系院方更新证书。" if exc.verify_code in (9,10) else "请查看证书，与院方核对 SHA-256 指纹后再绑定。"
        raise HospitalCertificateError(exc.verify_code, f"TLS {exc.verify_code} · {reason}。{hint}") from None
    except ssl.SSLError as exc:
        raise ValueError(f"TLS 握手失败（{exc.reason or 'SSL'}），请核对 HTTPS 端口和协议。") from None
    except socket.gaierror:
        raise ValueError("找不到服务器，请检查地址或院内 DNS。") from None
    except TimeoutError:
        raise ValueError("连接或读取超时，请检查院内网络与 Web 端口。") from None
    except (OSError, http.client.HTTPException):
        raise ValueError("院内服务连接失败，请核对地址、Web 端口及网络。") from None

def inspect_certificate(url):
    u = _endpoint(url)
    if u.scheme != "https":
        raise ValueError("只有 HTTPS 地址可以查看和绑定证书。")
    port = u.port or 443
    with _diagnose(), socket.create_connection((u.hostname, port), timeout=12) as tcp:
        with _manual_context().wrap_socket(tcp, server_hostname=u.hostname) as tls:
            cert, fingerprint = _leaf(tls)
    return dict(fingerprint=fingerprint,host=f"{u.hostname}:{port}",
                subject=cert.subject.rfc4514_string(), issuer=cert.issuer.rfc4514_string(),
                expires=cert.not_valid_after_utc.astimezone().strftime("%Y-%m-%d %H:%M:%S %z"))

class _BoundHTTPS(http.client.HTTPSConnection):
    def __init__(self, u, pin):
        super().__init__(u.hostname, u.port, timeout=15, context=_manual_context())
        self._pin = pin.upper()

    def connect(self):
        # http.client calls this before sending the request, including when
        # reconnecting after Connection: close. Never reuse an unverified socket.
        try:
            super().connect()
            _, actual = _leaf(self.sock)
            if not hmac.compare_digest(actual, self._pin):
                raise ValueError("服务器证书已变化，已阻止本次请求。请联系院方核实新指纹。")
        except Exception:
            self.close()
            raise

def _hospital_connection(base, pin, bound_url):
    u = _endpoint(base)
    if not pin and not bound_url:
        return connection(base)
    if (u.scheme != "https" or base != bound_url or not isinstance(pin,str)
            or not re.fullmatch(r"[A-Fa-f0-9]{64}",pin)):
        raise ValueError("证书绑定与 Web 地址不匹配，请重新核对绑定。")
    return _BoundHTTPS(u, pin), u.path.rstrip("/")

def check_names(names):
    if not names:
        raise ValueError("请填写源码名称或前缀")
    if len({name.lstrip("/").casefold() for name in names}) != len(names):
        raise ValueError("清单包含重复文档")
    for n in names:
        if (len(n)>360 or not re.fullmatch(r"/?[\w.%$@+ -]+(?:/[\w.%$@+ -]+)*\.(?:cls|csp|js|css)", n, re.I)
            or any(p.startswith(".") or p.endswith((".", " ")) or len(p)>240 for p in n.lstrip("/").split("/"))
            or (n.lower().endswith(".cls") and "/" in n)):
            raise ValueError("仅支持完整类名或 Web 文件路径，请检查 " + n[:120])

def check_patterns(patterns):
    if not isinstance(patterns,list) or not patterns:
        raise ValueError("请填写源码名称或前缀")
    for p in patterns:
        if not isinstance(p,str) or not p.isprintable() or p.strip()!=p:
            raise ValueError("清单包含无效名称")
        if "*" not in p:
            check_names([p])
            continue
        if (len(p)>360 or p.count("*")!=1 or not p.endswith("*")
                or "/" not in p.lstrip("/") or not p[:-1].rsplit("/",1)[-1].strip()):
            raise ValueError("仅支持指定目录下的文件名前缀，例如 imedical/web/csp/dhcem*")
        check_names([p[:-1]+"x.js"])
    return patterns

def decode_text(data):
    for marker,enc in [(b"\xff\xfe\x00\x00","utf-32"),(b"\x00\x00\xfe\xff","utf-32"),
                       (b"\xff\xfe","utf-16"),(b"\xfe\xff","utf-16"),(b"\xef\xbb\xbf","utf-8-sig")]:
        if data.startswith(marker):
            return enc,data.decode(enc)
    try:
        return "utf-8",data.decode()
    except UnicodeDecodeError:
        return "gb18030",data.decode("gb18030")

def receive(config,token,key,base=BASE):
    conn,root=connection(base)
    try:
        conn.request("GET",root+"/request",headers={"Authorization":"Bearer "+token})
        with conn.getresponse() as res:
            if res.status==404:
                raise ValueError("没有待接收清单，或清单已过期。")
            if res.status!=200:
                raise ValueError("接收失败，交换服务 HTTP %d"%res.status)
            raw=res.read(65536+40)
    finally:
        conn.close()
    try:
        stamp,cipher=raw.split(b"\n",1)
        if not re.fullmatch(b"[0-9]{10}",stamp) or not 28<len(cipher)<=65536+28:
            raise ValueError()
        data=json.loads(AESGCM(key).decrypt(cipher[:12],cipher[12:],b"source-exchange/v1/request/"+stamp).decode())
        now=time.time()
        if (not isinstance(data,dict) or set(data)!={"version","project","namespace","expiresAt","patterns"}
                or data["version"]!=1 or data["expiresAt"]!=int(stamp) or not now<int(stamp)<=now+930
                or not isinstance(data["namespace"],str)):
            raise ValueError()
    except (ValueError,InvalidTag,RecursionError):
        raise ValueError("清单校验失败或已过期，请重新发送。") from None
    if (not config["project"] or not config["namespace"] or data["project"]!=config["project"]
            or data["namespace"].casefold()!=config["namespace"].casefold()):
        raise ValueError("医院项目或命名空间与清单不符，请检查两端配置。")
    return check_patterns(data["patterns"])

class Atelier:
    def __init__(self,base,namespace,user,password,pin="",bound_url=""):
        if (namespace and not re.fullmatch(r"[\w%_-]{1,100}",namespace)) or ":" in user or not user or not password:
            raise ValueError("请检查命名空间、账号与密码")
        self.conn,prefix = _hospital_connection(base,pin,bound_url)
        self.root = prefix+"/api/atelier/"
        self.ns = quote(namespace,safe="")
        self.auth = "Basic "+b64((user+":"+password).encode())
        self.cookies = SimpleCookie()

    def get(self,path,body=None):
        headers = {"Authorization":self.auth,"Accept":"application/json"}
        if self.cookies:
            headers["Cookie"] = "; ".join(k+"="+v.coded_value for k,v in self.cookies.items())
        if body is not None:
            headers["Content-Type"]="application/json"
        self.conn.request("POST" if body is not None else "GET",self.root+path,body=pack(body) if body is not None else None,headers=headers)
        with self.conn.getresponse() as resp:
            if resp.status == 401:
                raise ValueError("HTTP 401 · 登录失败，请检查用户名和密码。")
            if resp.status == 403:
                raise ValueError("HTTP 403 · 账号缺少 Atelier 或目标文档读取权限。")
            if resp.status == 404 and not path:
                raise ValueError("HTTP 404 · 找不到 /api/atelier/，请核对路径前缀和 Web 端口。")
            if resp.status != 200:
                raise ValueError("Atelier HTTP %d，请检查路径、权限、文件名和 Web 映射"%resp.status)
            for k,v in resp.getheaders():
                if k.lower()=="set-cookie":
                    self.cookies.load(v)
            raw = resp.read(8388609)
            if len(raw)>8388608:
                raise ValueError("Atelier 响应过大")
        try:
            data=json.loads(raw)
        except (ValueError,UnicodeError):
            raise ValueError("返回内容不是 Atelier JSON，请检查 Web 端口或登录网关。") from None
        if not isinstance(data,dict) or not isinstance(data.get("status",{}),dict):
            raise ValueError("Atelier 返回格式异常。")
        if (data.get("status") or {}).get("errors"):
            raise ValueError("Atelier 返回错误，请确认读取权限及文档名")
        if not isinstance(data.get("result"),dict) or "content" not in data["result"]:
            raise ValueError("Atelier 响应缺少 result.content。")
        return data["result"]

    def info(self):
        info=self.get("")["content"]
        if not isinstance(info,dict) or not any(k in info for k in ("api","version","namespaces")):
            raise ValueError("未收到 Atelier 服务器信息，请核对 Web 地址。")
        try:
            version=max(1,int(info.get("api") or 1))
        except (ValueError,TypeError,OverflowError):
            raise ValueError("Atelier API 版本无效。") from None
        self.v="v%d/%s/"%(version,self.ns)
        spaces=info.get("namespaces") or []
        if not isinstance(spaces,list):
            raise ValueError("服务器返回的命名空间列表格式异常。")
        clean=list(dict.fromkeys(n.strip() for n in spaces if isinstance(n,str)
                                 and re.fullmatch(r"[\w%_-]{1,100}",n.strip())))
        return dict(version=str(info.get("version") or "版本未知").splitlines()[0][:160],
                    api=version,namespaces=clean)

    def expand(self,patterns):
        cache={}
        names={}
        for p in check_patterns(patterns):
            if not p.endswith("*"):
                names.setdefault(p.lstrip("/").casefold(),p)
                continue
            directory,prefix=p.lstrip("/")[:-1].rsplit("/",1)
            if directory not in cache:
                rows=self.get(self.v+"action/query",dict(
                    query="SELECT Name, Type FROM %Library.RoutineMgr_StudioOpenDialog(?,?,?,?,?,?,?)",
                    parameters=[directory+"/*","1","1","1" if self.ns.upper()=="%25SYS" else "0","1","0","0"]))["content"]
                if not isinstance(rows,list):
                    raise ValueError("Atelier 未返回文件列表，请检查目录映射和查询权限。")
                choices=[]
                for row in rows:
                    if not isinstance(row,dict) or str(row.get("Type") or "") not in ("","5","6"):
                        continue
                    item=str(row.get("Name") or "").replace("\\","/").lstrip("/")
                    parent,_,file=item.rpartition("/")
                    if parent.casefold()==directory.casefold() and file.lower().endswith((".csp",".js",".css")):
                        choices.append(item)
                cache[directory]=sorted(choices,key=str.casefold)
            matches=[s for s in cache[directory] if s.rsplit("/",1)[1].casefold().startswith(prefix.casefold())]
            if not matches:
                raise ValueError("没有匹配项，请检查 Web 目录和前缀 · "+p)
            for item in matches:
                names.setdefault(item.casefold(),item)
        result=list(names.values())
        check_names(result)
        return result

    def doc(self,name):
        web=not name.lower().endswith(".cls")
        result=self.get(self.v+"doc/"+quote(name,safe="/")+("?binary=1" if web else ""))
        if result.get("name") and result["name"].lstrip("/").casefold()!=name.lstrip("/").casefold():
            raise ValueError("服务器返回文档名不符")
        content=result["content"]
        if not isinstance(content,list) or not all(isinstance(x,str) for x in content):
            raise ValueError("非预期的文档格式")
        if result.get("enc"):
            data=base64.b64decode("".join(content),validate=True)
        elif web:
            raise ValueError("Web 服务未返回原始字节，请检查映射及 binary 支持")
        else:
            text="\n".join(content)
            data=(text+("\n" if text and not text.endswith("\n") else "")).encode()
        if not 0<len(data)<=LIMIT:
            raise ValueError("单个文件须非空且不超过 4 MiB")
        return data

@contextmanager
def _client(config,password,namespace):
    with _diagnose():
        api=Atelier(config["url"],namespace,config["user"],password,
                    config.get("tls_pin",""),config.get("tls_url",""))
        try:
            yield api
        finally:
            api.conn.close()

def test_connection(config,password):
    with _client(config,password,"") as api:
        return api.info()

def fetch(config,password,names,only_names=False):
    check_patterns(names)
    namespace=config.get("namespace","")
    if not namespace:
        raise ValueError("请先选择或填写命名空间。")
    with _client(config,password,namespace) as api:
        api.info()
        names=api.expand(names)
        if only_names:
            return names
        files={}
        total=0
        for name in names:
            try:
                files[name]=api.doc(name)
            except ValueError as exc:
                raise ValueError(name+" · "+str(exc)) from None
            total+=len(files[name])
            if total>4*LIMIT:
                raise ValueError("总量超过 16 MiB，请分批")
        return files

def prepare(config,files,key,lifetime=900):
    check_names(list(files))
    if any(not 0<len(v)<=LIMIT for v in files.values()) or sum(map(len,files.values()))>4*LIMIT:
        raise ValueError("单文件限 4 MiB，整批限 16 MiB，请分批。")
    session=secrets.token_hex(16)
    expires=int(time.time())+lifetime
    manifest={k:config[k] for k in ("project","environment","namespace")}
    if any(not v.strip() or len(v)>100 or not v.isprintable() for v in manifest.values()):
        raise ValueError("项目、环境和命名空间须为 1 至 100 个可见字符")
    manifest.update(version=1,session=session,expiresAt=expires,files=[])
    body=dict(session=session,expiresAt=expires,files={})
    for name,data in files.items():
        fid=secrets.token_hex(16)
        manifest["files"].append(dict(id=fid,name=name,size=len(data),sha256=hashlib.sha256(data).hexdigest()))
        aad=("source-exchange/v1/files/"+session+"/"+fid).encode()
        body["files"][fid]=b64(seal(key,aad,data))
    encoded=pack(manifest)
    if len(encoded)>262144:
        raise ValueError("文件清单超过 256 KiB，请缩小前缀或分批。")
    body["manifest"]=b64(seal(key,b"source-exchange/v1/manifest",encoded))
    return session,expires,pack(body)

def transfer(token,session,body=None,base=BASE):
    conn,root=connection(base,60)
    try:
        conn.request("PUT" if body else "DELETE",root+"/snapshot"+("" if body else "/"+session),
                     body,{"Authorization":"Bearer "+token,"Content-Type":"application/octet-stream"})
        with conn.getresponse() as resp:
            if resp.status==409:
                raise ValueError("已有活动批次，请先在原窗口结束授权或等其过期")
            if resp.status not in ((201,) if body else (204,404)):
                raise ValueError("交换服务 HTTP %d，请检查绑定和网络"%resp.status)
    finally:
        conn.close()
