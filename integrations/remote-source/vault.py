"""Windows per-user secrets. No database credentials in portable profiles."""
import ctypes as ct
import hashlib
import json
import os
import base64
import tempfile
from pathlib import Path
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.exceptions import InvalidTag
import exchange

DIR = Path(os.environ.get("LOCALAPPDATA", Path.home()))/"SourceIntake"/"Hospital"
SCOPE = ("project","environment","url","user","tls_url","tls_pin")

def account(cfg):
    return "studio-"+hashlib.sha256(exchange.pack([cfg.get(k,"") for k in SCOPE])).hexdigest()

class Blob(ct.Structure):
    _fields_ = [("size",ct.c_uint32),("data",ct.c_void_p)]

def protect(data, purpose, decrypt=False):
    if os.name != "nt":
        raise ValueError("凭据加密需要 Windows 当前用户。")
    def blob(buf):
        return Blob(len(buf),ct.cast(ct.c_char_p(buf),ct.c_void_p))
    api=ct.WinDLL("crypt32",use_last_error=True)
    fun=api.CryptUnprotectData if decrypt else api.CryptProtectData
    ptr=ct.POINTER(Blob)
    fun.argtypes=[ptr,ct.c_void_p,ptr,ct.c_void_p,ct.c_void_p,ct.c_uint32,ptr]
    fun.restype=ct.c_int
    out=Blob()
    if not fun(ct.byref(blob(data)),None,ct.byref(blob(purpose.encode())),None,None,1,ct.byref(out)):
        raise ValueError("无法读写 Windows 凭据。请使用保存时的 Windows 账号。")
    try:
        return ct.string_at(out.data,out.size)
    finally:
        ct.windll.kernel32.LocalFree(ct.c_void_p(out.data))

def write(name, data, exclusive=False):
    DIR.mkdir(parents=True,exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=DIR,delete=False) as f:
        tmp=Path(f.name)
        try:
            f.write(protect(data,name))
        except Exception:
            f.close()
            tmp.unlink(missing_ok=True)
            raise
    try:
        if exclusive:
            tmp.rename(DIR/name)
        else:
            tmp.replace(DIR/name)
    finally:
        tmp.unlink(missing_ok=True)

def read(name):
    return protect((DIR/name).read_bytes(),name,True)

def studio(cfg):
    try:
        return read(account(cfg)).decode()
    except FileNotFoundError:
        return ""

def forget(cfg):
    (DIR/account(cfg)).unlink(missing_ok=True)

def new_ticket(token, key):
    # Package carries only the encrypted writer and an activation capability.
    # The exchange holds its random wrapping key, never the encrypted writer.
    cap=os.urandom(32)
    wrap=os.urandom(32)
    ident=hashlib.sha256(cap).hexdigest()
    raw=exchange.seal(wrap,exchange.BASE.encode()+cap,token.encode("ascii")+key)
    return b"SI12"+cap+raw,ident,wrap

def pair(path, base=exchange.BASE):
    if not path.is_file() or path.stat().st_size!=140:
        raise ValueError("请将新版发布绑定.sib 和程序一起解压。")
    raw=path.read_bytes()
    if raw[:4]!=b"SI12":
        raise ValueError("请使用 1.2 版随包发布绑定。")
    cap=raw[4:36]
    slot="publisher-"+hashlib.sha256(raw).hexdigest()
    if not (DIR/slot).exists():
        device="device-"+hashlib.sha256(cap).hexdigest()
        if not (DIR/device).exists():
            try:
                write(device,os.urandom(32),exclusive=True)
            except FileExistsError:
                pass
        conn,root=exchange.connection(base)
        try:
            conn.request("POST",root+"/activate",read(device),{"Authorization":"Bearer "+exchange.b64(cap),"Content-Type":"application/octet-stream"})
            with conn.getresponse() as res:
                if res.status!=200:
                    raise ValueError("发布绑定不可用或已在另一台电脑启用，请使用本机专属的新包。")
                wrap=res.read(33)
        finally:
            conn.close()
        try:
            data=AESGCM(wrap).decrypt(raw[36:48],raw[48:],exchange.BASE.encode()+cap)
        except (InvalidTag,ValueError):
            raise ValueError("绑定文件校验失败，请重新解压。") from None
        write(slot,data)
    data=read(slot)
    return data[:44].decode("ascii"),data[44:]
