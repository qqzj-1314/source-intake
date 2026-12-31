"""Optional Windows service for one already paired source-helper device.

The elevated helper receives only opaque local identifiers. It reloads the
operator's own verified profile and never takes secrets, paths or commands
from the command line. SCM owns the protected program and LocalService state.
"""
import ctypes as ct
from ctypes import wintypes as wt
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

import enroll_v21
import service_v2 as win
import simple_profiles as profiles
import vault_v2

ACTIVE = ("running", "changed", "transition")
ACTIONS = ("start", "stop", "remove", "refresh")
MESSAGES = {
    5: "Windows 未授予管理员权限，服务未更改。",
    12: "请用原配对的 Windows 账号启动，确认项目已连接后再试。",
    13: "本机另有院端服务。请先在原项目中停用并卸载服务。",
    14: "服务尚在切换，请稍后查看状态。",
    15: "服务未启动，请检查 Windows 服务和本机存储权限。",
    16: "手头还有取码任务，等本批结束后再点一次。",
    17: "安装目录或服务配置与已配对项目不符，已停止操作。",
    18: "Windows 服务需使用院端发布版 EXE。",
    19: "请先连接已配对的院端项目。",
    1223: "已取消 Windows 服务操作。",
}


class ControlError(ValueError):
    def __init__(self, code):
        super().__init__(MESSAGES.get(code, "服务操作未完成，请重试。"))
        self.code = code


def identity(env):
    return hashlib.sha256(json.dumps([env[k] for k in ("baseUrl","routeId","deviceId")]).encode()).hexdigest()


def revision(env):
    # A change in the verified local login or certificate requires an explicit
    # refresh. The public marker contains neither a login nor a certificate.
    data = json.dumps(env["atelier"],sort_keys=True,ensure_ascii=False).encode()
    return hmac.digest(env["agentToken"].encode(), b"service-config-v1\0"+data, "sha256").hex()


def verified_profile(key, expected, book, preset):
    import simple_link
    if not re.fullmatch("[0-9a-f]{64}",key) or key not in book.saved:
        raise ControlError(12)
    cfg=book.connections[key]
    if not book.auto(cfg) or profiles.key_for(cfg)!=key:
        raise ControlError(12)
    state=book.state(cfg)
    pending=enroll_v21.load_pending_bundle(state)
    if not pending or pending.get("activated") is not True or pending.get("status")!="approved":
        raise ControlError(12)
    env=vault_v2.load_user_credentials(state)
    binding=book.binding(cfg["url"])
    saved=book.password(cfg)
    link=simple_link.Link(state,preset,cfg,saved,lambda *a:None,binding=binding)
    link._check(pending)
    link._check(env)
    if (identity(env)!=expected or env["deviceId"]!=pending.get("deviceId") or
            env["routeId"]!=pending.get("routeId") or not saved or env["atelier"]["password"]!=saved or
            env.get("relayTlsPin","")!=preset.get("relayTlsPin","")):
        raise ControlError(12)
    env["atelier"]=profiles.with_binding(env["atelier"],binding)
    return env


def _as_admin(action, key, owner):
    """Standard UAC elevation of this same executable only. Wait off the UI thread."""
    if not getattr(sys,"frozen",False):
        raise ControlError(18)
    if action not in ACTIONS or not all(re.fullmatch("[0-9a-f]{64}",v) for v in (key,owner)):
        raise ControlError(12)
    class Execute(ct.Structure):
        _fields_=[("cbSize",wt.DWORD),("fMask",wt.ULONG),("hwnd",wt.HWND),("lpVerb",wt.LPCWSTR),
                  ("lpFile",wt.LPCWSTR),("lpParameters",wt.LPCWSTR),("lpDirectory",wt.LPCWSTR),
                  ("nShow",ct.c_int),("hInstApp",wt.HANDLE),("lpIDList",ct.c_void_p),
                  ("lpClass",wt.LPCWSTR),("hkeyClass",wt.HANDLE),("dwHotKey",wt.DWORD),
                  ("hIcon",wt.HANDLE),("hProcess",wt.HANDLE)]
    run=ct.WinDLL("shell32",use_last_error=True).ShellExecuteExW
    run.argtypes=[ct.POINTER(Execute)]
    run.restype=wt.BOOL
    kernel=ct.WinDLL("kernel32",use_last_error=True)
    kernel.WaitForSingleObject.argtypes=[wt.HANDLE,wt.DWORD]
    kernel.WaitForSingleObject.restype=wt.DWORD
    kernel.GetExitCodeProcess.argtypes=[wt.HANDLE,ct.POINTER(wt.DWORD)]
    kernel.CloseHandle.argtypes=[wt.HANDLE]
    args=subprocess.list2cmdline(["--manage-service",action,key,owner])
    info=Execute(cbSize=ct.sizeof(Execute),fMask=0x40|0x100,lpVerb="runas",lpFile=sys.executable,
                 lpParameters=args,lpDirectory=str(Path(sys.executable).parent),nShow=1)
    # ShellExecuteEx is called on a fresh worker thread. Initialize its COM
    # apartment and give the PyInstaller helper its own extraction lifetime.
    ole=ct.WinDLL("ole32")
    ole.CoInitializeEx.argtypes=[ct.c_void_p,wt.DWORD]
    ole.CoInitializeEx.restype=ct.c_long
    ole.CoUninitialize.restype=None
    initialized=ole.CoInitializeEx(None,0x2|0x4) in (0,1)
    flag="PYINSTALLER_RESET_ENVIRONMENT"
    old=os.environ.get(flag)
    try:
        os.environ[flag]="1"
        if not run(ct.byref(info)) or not info.hProcess:
            raise ControlError(ct.get_last_error() or 5)
    finally:
        if old is None:
            os.environ.pop(flag,None)
        else:
            os.environ[flag]=old
        if initialized:
            ole.CoUninitialize()
    try:
        result=wt.DWORD()
        if kernel.WaitForSingleObject(info.hProcess,0xffffffff)!=0 or not kernel.GetExitCodeProcess(info.hProcess,ct.byref(result)):
            raise ControlError(15)
        if result.value:
            raise ControlError(result.value)
    finally:
        kernel.CloseHandle(info.hProcess)


class Controller:
    def __init__(self, manager=None, elevate=_as_admin):
        self.manager=manager or win.ServiceManager()
        self.elevate=elevate
        self.directory=self.manager.protected_dir
        self.state=self.manager.state_dir
        self.marker=self.directory/"install-config.json"

    def _config(self):
        return json.loads(self.marker.read_text(encoding="utf-8"))

    def status(self,env):
        try:
            status=self.manager.status()
            if not status["installed"]:
                return "missing"
            try:
                cfg=self._config()
                if (cfg.get("simpleDevice")!=identity(env) or
                        status.get("account","").casefold()!=win.SERVICE_ACCOUNT.casefold() or
                        status.get("binaryPath")!=subprocess.list2cmdline(cfg["command"])):
                    return "other"
            except (OSError,ValueError,TypeError,KeyError):
                return "other"
            if status["state"]=="stopped":
                return "stopped"
            if status["state"]!="running":
                return "transition"
            return "running" if cfg.get("simpleRevision")==revision(env) and status["autoStart"] else "changed"
        except (win.ServiceError,OSError):
            return "unavailable"

    def request(self,action,link):
        if not link or not link.env or not link.agent:
            raise ControlError(19)
        if action not in ACTIONS:
            raise ControlError(15)
        if self.status(link.env)=="other":
            raise ControlError(13)
        with link.reader.handoff():
            self.elevate(action,profiles.key_for(link.cfg),identity(link.env))
            status=self.status(link.env)
            expected={"start":"running","refresh":"running","stop":"stopped","remove":"missing"}
            if status!=expected[action]:
                raise ControlError(15)
            return status

    def _wait(self,state,timeout=35):
        end=time.monotonic()+timeout
        while time.monotonic()<end:
            info=self.manager.status()
            if info["state"]==state:
                return
            if state=="running" and info["state"]=="stopped":
                raise ControlError(15)
            time.sleep(.25)
        raise ControlError(14)

    def _stamp(self,cfg,env):
        cfg=dict(cfg,simpleDevice=identity(env),simpleRevision=revision(env))
        vault_v2.atomic_private_write(self.marker,json.dumps(cfg,ensure_ascii=False).encode(),restrict=False)
        return win.verify_staged_install(self.state,self.directory)

    def apply(self,action,env):
        """Elevated operation, with a single service slot. Never replace another pairing."""
        mgr=self.manager
        if not mgr.is_admin_fn():
            raise ControlError(5)
        if action not in ACTIONS:
            raise ControlError(15)
        status=self.status(env)
        if status=="unavailable":
            raise ControlError(5)
        if status=="other":
            raise ControlError(13)
        if status=="transition":
            raise ControlError(14)
        installed=status!="missing"
        if installed:
            cfg=win.verify_staged_install(self.state,self.directory)
            if (cfg.get("simpleDevice")!=identity(env) or
                    set(cfg.get("files",{}))!={Path(cfg["command"][0]).name} or
                    identity(vault_v2.load_service_credentials(self.state))!=identity(env)):
                raise ControlError(13)
        if action in ("stop","remove"):
            if installed:
                mgr.disable()
                self._wait("stopped")
                if action=="remove":
                    mgr.backend.delete()
                    self._wait("not_installed")
                    vault_v2.clear_service_credentials(self.state)
            return
        if status=="running" and action=="start":
            return
        if installed and status in ACTIVE:
            mgr.stop()
            self._wait("stopped")
        if not installed:
            # Never modify orphaned service credentials or adopt an unknown old installation.
            for folder in (self.directory,self.state):
                win._check_no_reparse_components(folder,"院端服务目录")
            if (self.state/"service-credential.bin").exists():
                if identity(vault_v2.load_service_credentials(self.state))!=identity(env):
                    raise ControlError(13)
            if self.marker.exists() and not self._config().get("simpleDevice"):
                raise ControlError(17)
            cfg=win.stage_protected_program(self.state,self.directory,is_admin_fn=mgr.is_admin_fn,
                                            frozen_exe=mgr.frozen_exe)
        # Protect the state directory before writing the machine credential.
        # A failed first install must not leave an unowned service login behind.
        had_credential=(self.state/"service-credential.bin").is_file()
        created=False
        try:
            cfg=self._stamp(cfg,env)
            vault_v2.save_service_credentials(self.state,env)
            enroll_v21.require_same_activation(vault_v2.load_service_credentials(self.state),env)
            if not installed:
                mgr.backend.install(subprocess.list2cmdline(cfg["command"]),win.DISPLAY_NAME,True,account=win.SERVICE_ACCOUNT)
                created=True
            else:
                mgr.enable()
            mgr.start()
            self._wait("running")
            if self.status(env)!="running":
                raise ControlError(15)
        except Exception:
            if created or installed:
                try:
                    mgr.disable()
                except Exception:
                    pass
            elif not had_credential and not mgr.status()["installed"]:
                vault_v2.clear_service_credentials(self.state)
            raise


def run_admin(args,base):
    if len(args)!=3 or not win.is_elevated_admin():
        return 5
    action,key,expected=args
    try:
        if action not in ACTIONS:
            return 15
        env=verified_profile(key,expected,profiles.Book(),enroll_v21.load_preset(base))
        Controller().apply(action,env)
        return 0
    except ControlError as exc:
        return exc.code
    except win.ServiceError as exc:
        return 17 if exc.winerror==5 else 15
    except (FileNotFoundError,ValueError,KeyError):
        return 12
    except Exception:
        return 15


def run_background(state,stop):
    from simple_link import Foreground
    env=vault_v2.load_service_credentials(state)
    agent=Foreground(env,state,sleep=stop.wait)
    agent.run_forever(stop)


def dispatch(args,base):
    if args[:1]==["--manage-service"]:
        return run_admin(args[1:],base)
    if args[:1]!=["--service"]:
        return None
    state=win.default_service_dir()
    if len(args)!=3 or args[1]!="--state-dir" or Path(args[2])!=state:
        return 2
    try:
        return win.run_service_dispatch(state,body_fn=run_background)
    except win.ServiceError as exc:
        return exc.winerror if 0<exc.winerror<65536 else 1
