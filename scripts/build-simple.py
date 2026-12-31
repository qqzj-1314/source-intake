"""Build the one-file hospital window and the separate workstation inbox on Windows.

Requires Python 3.11+, Node.js 22, cryptography and PyInstaller 6. Run from the repository
root with python scripts/build-simple.py --out <new directory>.
"""
import argparse
import base64
import hashlib
import json
import math
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import zipfile
import zlib

ROOT = Path(__file__).resolve().parents[1]
SOURCES = ROOT / "integrations" / "remote-source"
VERSION = "2.3.0"
INBOX_VERSION = "2.3.0"
ORIGINAL = SOURCES / "院内源码助手-2.1.0-Windows统一包.zip"
ORIGINAL_SHA = "8c2ea915b667f374e28296d0b2ee781900ba3a246249e74b22810055aedf405f"
SENDER = "院内源码助手" + VERSION
RECEIVER = "云端收件"


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def preset_bytes():
    if sha(ORIGINAL) != ORIGINAL_SHA:
        raise ValueError("The verified public 2.1 archive is required")
    with zipfile.ZipFile(ORIGINAL) as z:
        raw = z.read("preset-v21.json")
    public = json.loads(raw)
    if (set(public) != {"baseUrl", "issuerPublicKey", "relayTlsPin"} or
            not public["baseUrl"].startswith("https://") or public["relayTlsPin"] or
            len(base64.b64decode(public["issuerPublicKey"], validate=True)) != 32):
        raise ValueError("Invalid public preset")
    return raw


def _icon_png(size):
    def chunk(kind, raw):
        return struct.pack(">I", len(raw)) + kind + raw + struct.pack(">I",zlib.crc32(kind+raw))

    def near(x,y,a,b,c,d):
        u = max(0,min(1,((x-a)*(c-a)+(y-b)*(d-b))/((c-a)**2+(d-b)**2)))
        return math.hypot(x-a-u*(c-a), y-b-u*(d-b)) <= 1.12

    segments = [(11,11,6,16),(6,16,11,21),(21,11,26,16),(26,16,21,21),(18,8,14,24)]
    raw = bytearray()
    for row in range(size):
        raw.append(0)
        for col in range(size):
            x,y = (col+.5)*32/size,(row+.5)*32/size
            a = min(1,max(0,0.5+(6-math.hypot(max(0,abs(x-16)-10),max(0,abs(y-16)-10)))*size/32))
            rgb = (255,255,255) if any(near(x,y,*s) for s in segments) else (8,118,104)
            raw.extend((*rgb,round(a*255)))
    return (b"\x89PNG\r\n\x1a\n"+chunk(b"IHDR",struct.pack(">IIBBBBB",size,size,8,6,0,0,0))
            +chunk(b"IDAT",zlib.compress(bytes(raw)))+chunk(b"IEND",b""))


def icon_bytes():
    sizes = [16,24,32,48,64,128,256]
    index = struct.pack("<HHH", 0,1,len(sizes))
    contents = b""
    for size in sizes:
        image = _icon_png(size)
        index += struct.pack("<BBBBHHII",size%256,size%256,0,0,1,32,len(image),
                             6+16*len(sizes)+len(contents))
        contents += image
    return index+contents


def freeze(stage, out, program, name, role):
    icon = stage / "simple.ico"
    app_version = VERSION if name == SENDER else INBOX_VERSION
    numbers = (*map(int, app_version.split(".")), 0)
    version = stage / (name+".version.txt")
    version.write_text(f"""VSVersionInfo(
  ffi=FixedFileInfo(filevers={numbers},prodvers={numbers},mask=63,flags=0,OS=0x40004,fileType=1,subtype=0,date=(0,0)),
  kids=[StringFileInfo([StringTable('080404B0',[
    StringStruct('FileDescription','{name}'),
    StringStruct('FileVersion','{app_version}'),
    StringStruct('ProductVersion','{app_version}'),
    StringStruct('OriginalFilename','{name}.exe'),
    StringStruct('ProductName','源码导入')])]),
    VarFileInfo([VarStruct('Translation',[2052,1200])])])""", encoding="utf-8")
    dest = out / role
    args = [sys.executable, "-m", "PyInstaller", "--onefile", "--windowed", "--noupx",
            "--log-level", "WARN", "--distpath", str(dest), "--specpath", str(stage),
            "--workpath", str(stage/"build"), "--icon", str(icon), "--version-file", str(version),
            "--add-data", str(icon)+os.pathsep+".", "--name", name]
    if name == SENDER:
        args += ["--add-data",str(stage/"preset-v21.json")+os.pathsep+"."]
    else:
        # The workstation uses only the per-user DPAPI helpers. Do not
        # follow the optional service imports inside the shared vault.
        args += ["--exclude-module","service_v2","--exclude-module","agent_v2"]
        # Only the workstation receives the existing Node pairing client.
        # No profiles, per-user configuration or signing material are bundled.
        for rel in ("integrations/remote-source/simple_pair.mjs", "plugin/remote-v2-admin.mjs",
                    "plugin/remote-v2-client.mjs", "plugin/remote-reader.mjs"):
            args += ["--add-data",str(ROOT/rel)+os.pathsep+str(Path(rel).parent)]
    args.append(str(SOURCES / program))
    subprocess.run(args,cwd=stage,check=True)
    exe = dest / (name+".exe")
    from PyInstaller.archive.readers import CArchiveReader
    modules=set(CArchiveReader(str(exe)).open_embedded_archive("PYZ.pyz").toc)
    sender_modules={"simple_link","simple_cert","simple_service","agent_v2","service_v2"}
    receiver_modules={"simple_pair","simple_inbox","simple_pull","simple_pull_ui"}
    required, forbidden=(sender_modules,receiver_modules) if name==SENDER else (receiver_modules,sender_modules)
    if not required<=modules or forbidden.intersection(modules):
        raise ValueError("Package contents don't match the application role")
    subprocess.run([str(exe),"--smoke"], cwd=stage, timeout=55, check=True)
    return exe


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--hospital-only", action="store_true", help="Build just the hospital update")
    args=parser.parse_args()
    out=args.out.resolve()
    if os.name!="nt" or sys.maxsize<2**32:
        raise SystemExit("Build on 64-bit Windows")
    out.mkdir(parents=True,exist_ok=False)
    with tempfile.TemporaryDirectory(prefix="si-build-") as work:
        stage=Path(work)
        (stage/"simple.ico").write_bytes(icon_bytes())
        (stage/"preset-v21.json").write_bytes(preset_bytes())
        send = freeze(stage,out,"hospital_simple.py",SENDER,"发给医院")
        programs = [send]
        if not args.hospital_only:
            programs.append(freeze(stage,out,"receive_simple.py",RECEIVER,"自己使用"))
    delivery = out / f"院内源码助手-{VERSION}-精简版.zip"
    with zipfile.ZipFile(delivery, "x", compression=zipfile.ZIP_DEFLATED,compresslevel=7) as z:
        z.write(send,send.name)
    with zipfile.ZipFile(delivery) as z:
        assert z.testzip() is None and z.namelist()==[send.name] and z.read(send.name)==send.read_bytes()
    (out/"SHA256SUMS.txt").write_text("".join(f"{sha(f)}  {f.relative_to(out).as_posix()}\n"
                                               for f in (delivery,*programs)),encoding="utf-8")
    print("PASS",len(programs),"executable smoke tests and archive byte check",sha(delivery))


if __name__=="__main__":
    main()
