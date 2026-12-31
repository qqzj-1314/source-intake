"""Windows service host and least-privilege SCM controller for hospital v2. Pure ctypes (no pywin32).

Service identity: NT AUTHORITY\\LocalService (NOT LocalSystem).
Program files live in a DACL-protected Program Files directory (Administrators/SYSTEM full, LocalService read/execute only)
and are hash-verified before install/start/enable. State directory is restricted to LocalService/SYSTEM/Administrators.
"""
import argparse
import ctypes as ct
import hashlib
import json
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
from ctypes import wintypes
from pathlib import Path

import agent_v2
import vault_v2

SERVICE_NAME = "SourceIntakeHospitalV2"
DISPLAY_NAME = "源码导入助手院内无人值守服务 v2"
SERVICE_ACCOUNT = r"NT AUTHORITY\LocalService"

SC_MANAGER_ALL_ACCESS = 0xF003F
SC_MANAGER_CONNECT = 0x0001
SERVICE_ALL_ACCESS = 0xF01FF
SERVICE_QUERY_STATUS = 0x0004
SERVICE_START = 0x0010
SERVICE_STOP = 0x0020
SERVICE_QUERY_CONFIG = 0x0001
SERVICE_CHANGE_CONFIG = 0x0002
SERVICE_DELETE = 0x00010000
STANDARD_RIGHTS_READ = 0x00020000
SERVICE_WIN32_OWN_PROCESS = 0x00000010
SERVICE_AUTO_START = 0x00000002
SERVICE_DEMAND_START = 0x00000003
SERVICE_DISABLED = 0x00000004
SERVICE_NO_CHANGE = 0xFFFFFFFF
SERVICE_ERROR_NORMAL = 0x00000001

SERVICE_STOPPED = 0x00000001
SERVICE_START_PENDING = 0x00000002
SERVICE_STOP_PENDING = 0x00000003
SERVICE_RUNNING = 0x00000004
SERVICE_CONTINUE_PENDING = 0x00000005
SERVICE_PAUSE_PENDING = 0x00000006
SERVICE_PAUSED = 0x00000007

SERVICE_CONTROL_STOP = 0x00000001
SERVICE_CONTROL_INTERROGATE = 0x00000004
SERVICE_CONTROL_SHUTDOWN = 0x00000005
SERVICE_ACCEPT_STOP = 0x00000001
NO_ERROR = 0

ERROR_SERVICE_DOES_NOT_EXIST = 1060
ERROR_SERVICE_ALREADY_RUNNING = 1056
ERROR_SERVICE_NOT_ACTIVE = 1062
ERROR_SERVICE_CANNOT_ACCEPT_CTRL = 1061
ERROR_FAILED_SERVICE_CONTROLLER_CONNECT = 1063

SE_FILE_OBJECT = 1
DACL_SECURITY_INFORMATION = 0x4
PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000
SDDL_REVISION = 1

# Windows file write/delete/ACL/owner/generic-write/generic-all bits.
WRITE_BITS = (0x0002 | 0x0004 | 0x0010 | 0x0040 | 0x0100 | 0x10000 | 0x40000 | 0x80000 | 0x40000000 | 0x10000000)
LS_READ_EXEC_MASK = "0x1200a9"  # FILE_GENERIC_READ | FILE_EXECUTE
PRIVILEGED_TRUSTEES = {"BA", "SY", "S-1-5-32-544", "S-1-5-18"}
SERVICE_TRUSTEES = PRIVILEGED_TRUSTEES | {"LS", "S-1-5-19"}
UNTRUSTED_ALIASES = {"WD", "BU", "AU", "IU", "AC", "AN", "NS", "BG", "S-1-1-0", "S-1-5-32-545", "S-1-5-11", "S-1-5-32-546"}

PROGRAM_DIR_SDDL = "D:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;0x1200a9;;;LS)(A;OICI;0x1200a9;;;BU)"
PROGRAM_FILE_SDDL = "D:PAI(A;;FA;;;BA)(A;;FA;;;SY)(A;;0x1200a9;;;LS)(A;;0x1200a9;;;BU)"
STATE_DIR_SDDL = "D:PAI(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;FA;;;LS)"
STATE_FILE_SDDL = "D:PAI(A;;FA;;;BA)(A;;FA;;;SY)(A;;FA;;;LS)"

DIR_MARKER_NAME = ".si-v2-service-dir.json"
DEDICATED_LEAF = "hospitalservicev2"
STATE_FILE_NAMES = {
    "service-credential.bin", "service-credential.tmp", "agent-status.json", "service-error.txt",
    DIR_MARKER_NAME, "agent-outbox.sqlite3", "agent-outbox.sqlite3-wal", "agent-outbox.sqlite3-shm",
}
STATE_FILE_PREFIXES = ("agent-outbox.sqlite3-", "service-credential.")

# Canonical SDDL access-right tokens -> numeric access mask. Never guess by substring ('FR'/'FX' have no write bits).
SDDL_RIGHTS_MASKS = {
    "GA": 0x10000000, "GR": 0x80000000, "GW": 0x40000000, "GE": 0x20000000,
    "SD": 0x00010000, "RC": 0x00020000, "WD": 0x00040000, "WO": 0x00080000,
    "FA": 0x001F01FF, "FR": 0x00120089, "FW": 0x00120116, "FX": 0x001200A0,
    "F": 0x001F01FF, "M": 0x001301BF, "R": 0x00120089, "W": 0x00000002, "X": 0x001200A0,
    "RX": 0x001200A9, "KA": 0x000F003F, "KR": 0x00020019, "KW": 0x00020006,
}

STATE_LABELS = {
    SERVICE_STOPPED: "stopped", SERVICE_START_PENDING: "start_pending", SERVICE_STOP_PENDING: "stop_pending",
    SERVICE_RUNNING: "running", SERVICE_CONTINUE_PENDING: "continue_pending", SERVICE_PAUSE_PENDING: "pause_pending",
    SERVICE_PAUSED: "paused",
}

KEEPALIVE = []


class ServiceError(RuntimeError):
    def __init__(self, winerror, message):
        super().__init__(f"Windows 服务操作失败（WinError {winerror}）: {message}")
        self.winerror = winerror


class SERVICE_STATUS(ct.Structure):
    _fields_ = [
        ("dwServiceType", wintypes.DWORD), ("dwCurrentState", wintypes.DWORD),
        ("dwControlsAccepted", wintypes.DWORD), ("dwWin32ExitCode", wintypes.DWORD),
        ("dwServiceSpecificExitCode", wintypes.DWORD), ("dwCheckPoint", wintypes.DWORD),
        ("dwWaitHint", wintypes.DWORD),
    ]


class SERVICE_STATUS_PROCESS(ct.Structure):
    _fields_ = [
        ("dwServiceType", wintypes.DWORD), ("dwCurrentState", wintypes.DWORD),
        ("dwControlsAccepted", wintypes.DWORD), ("dwWin32ExitCode", wintypes.DWORD),
        ("dwServiceSpecificExitCode", wintypes.DWORD), ("dwCheckPoint", wintypes.DWORD),
        ("dwWaitHint", wintypes.DWORD), ("dwProcessId", wintypes.DWORD), ("dwServiceFlags", wintypes.DWORD),
    ]


class QUERY_SERVICE_CONFIGW(ct.Structure):
    _fields_ = [
        ("dwServiceType", wintypes.DWORD), ("dwStartType", wintypes.DWORD), ("dwErrorControl", wintypes.DWORD),
        ("lpBinaryPathName", wintypes.LPWSTR), ("lpLoadOrderGroup", wintypes.LPWSTR), ("dwTagId", wintypes.DWORD),
        ("lpDependencies", wintypes.LPWSTR), ("lpServiceStartName", wintypes.LPWSTR), ("lpDisplayName", wintypes.LPWSTR),
    ]


class SERVICE_TABLE_ENTRYW(ct.Structure):
    _fields_ = [("lpServiceName", wintypes.LPWSTR), ("lpServiceProc", ct.c_void_p)]


def default_service_dir():
    root = os.environ.get("PROGRAMDATA", "C:\\ProgramData")
    return Path(root) / "SourceIntake" / "HospitalServiceV2"


def default_protected_dir():
    root = os.environ.get("PROGRAMFILES", "C:\\Program Files")
    return Path(root) / "SourceIntake" / "HospitalServiceV2"


def is_elevated_admin():
    if os.name != "nt":
        return False
    return bool(ct.windll.shell32.IsUserAnAdmin())


# --- ACL via Win32 SDDL APIs (exact DACL, locale-independent SIDs/aliases) ---

class Win32Dacl:
    def __init__(self):
        if os.name != "nt":
            raise ServiceError(-1, "Windows DACL API 仅用于 Windows")
        self.adv = ct.WinDLL("advapi32", use_last_error=True)
        a = self.adv
        a.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, ct.POINTER(ct.c_void_p), ct.POINTER(wintypes.DWORD)]
        a.ConvertStringSecurityDescriptorToSecurityDescriptorW.restype = wintypes.BOOL
        a.GetSecurityDescriptorDacl.argtypes = [ct.c_void_p, ct.POINTER(ct.c_int), ct.POINTER(ct.c_void_p), ct.POINTER(ct.c_int)]
        a.GetSecurityDescriptorDacl.restype = wintypes.BOOL
        a.SetNamedSecurityInfoW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ct.c_void_p, ct.c_void_p, ct.c_void_p, ct.c_void_p]
        a.SetNamedSecurityInfoW.restype = wintypes.DWORD
        a.GetNamedSecurityInfoW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ct.POINTER(ct.c_void_p), ct.POINTER(ct.c_void_p), ct.POINTER(ct.c_void_p), ct.POINTER(ct.c_void_p), ct.POINTER(ct.c_void_p)]
        a.GetNamedSecurityInfoW.restype = wintypes.DWORD
        a.ConvertSecurityDescriptorToStringSecurityDescriptorW.argtypes = [ct.c_void_p, wintypes.DWORD, wintypes.DWORD, ct.POINTER(ct.c_void_p), ct.POINTER(wintypes.DWORD)]
        a.ConvertSecurityDescriptorToStringSecurityDescriptorW.restype = wintypes.BOOL

    def set_dacl_sddl(self, path, sddl):
        sd = ct.c_void_p()
        sz = wintypes.DWORD()
        if not self.adv.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION, ct.byref(sd), ct.byref(sz)):
            raise ServiceError(ct.get_last_error(), "SDDL 字符串无效")
        try:
            present = ct.c_int(0)
            dacl = ct.c_void_p()
            defaulted = ct.c_int(0)
            if not self.adv.GetSecurityDescriptorDacl(sd, ct.byref(present), ct.byref(dacl), ct.byref(defaulted)) or not present.value:
                raise ServiceError(ct.get_last_error(), "SDDL 未包含 DACL")
            rc = self.adv.SetNamedSecurityInfoW(str(path), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                                               None, None, dacl, None)
            if rc != 0:
                raise ServiceError(rc, f"写入受保护 DACL 被拒: {path}")
        finally:
            ct.windll.kernel32.LocalFree(sd)

    def read_dacl_sddl(self, path):
        sd = ct.c_void_p()
        rc = self.adv.GetNamedSecurityInfoW(str(path), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, None, None, None, None, ct.byref(sd))
        if rc != 0:
            raise ServiceError(rc, f"读取 DACL 失败: {path}")
        pstr = ct.c_void_p()
        try:
            n = wintypes.DWORD()
            if not self.adv.ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, SDDL_REVISION, DACL_SECURITY_INFORMATION, ct.byref(pstr), ct.byref(n)):
                raise ServiceError(ct.get_last_error(), "转换 SDDL 字符串失败")
            return ct.wstring_at(pstr.value)
        finally:
            if pstr.value:
                ct.windll.kernel32.LocalFree(pstr)
            ct.windll.kernel32.LocalFree(sd)


def _rights_mask(rights):
    u = (rights or "").strip().upper()
    if u.startswith("0X"):
        try:
            return int(u, 16)
        except ValueError:
            return 0xFFFFFFFF
    if u in SDDL_RIGHTS_MASKS:
        return SDDL_RIGHTS_MASKS[u]
    # Fail closed: unknown SDDL right token is treated as potentially writable.
    return 0xFFFFFFFF


def _rights_write_allowed(rights):
    return bool(_rights_mask(rights) & WRITE_BITS)


def assert_sddl_protected(sddl, kind, require_protected_flag=True):
    """Parent dir / explicitly protected file DACL: must have exact protected DACL and allowed trustees."""
    import re
    head = sddl.split("(", 1)[0]
    if not head.startswith("D:"):
        raise ServiceError(5, "ACL 缺少 DACL")
    if require_protected_flag and "P" not in head.upper():
        raise ServiceError(5, "ACL 未禁用继承（缺少 SE_DACL_PROTECTED）")
    aces = re.findall(r"\(([^()]*)\)", sddl)
    if not aces:
        raise ServiceError(5, "ACL DACL 为空")
    allowed = SERVICE_TRUSTEES if kind == "state" else PRIVILEGED_TRUSTEES
    for ace in aces:
        parts = ace.split(";")
        if len(parts) < 6:
            raise ServiceError(5, "ACL ACE 格式异常")
        ace_type = parts[0].upper()
        if not ace_type.startswith("A") or ace_type.startswith("D"):
            continue
        rights, trustee = parts[2], parts[5].upper()
        if not _rights_write_allowed(rights):
            continue
        if trustee in UNTRUSTED_ALIASES or trustee not in allowed:
            raise ServiceError(5, f"ACL 存在非受信主体写权限（{trustee}），拒绝服务使用")
    return True


def assert_sddl_safe_child(sddl, kind):
    """Child file/subdir verification (read-only): natural inheritance (D:AI / ID ACEs) is accepted.

    State children must not grant ANY allow rights (read or write) to principals outside LocalService/SYSTEM/Administrators.
    Program children must not grant write to anyone outside Administrators/SYSTEM.
    """
    import re
    head = sddl.split("(", 1)[0].upper()
    if not head.startswith("D:"):
        raise ServiceError(5, "子项缺少有效 DACL")
    for ace in re.findall(r"\(([^()]*)\)", sddl):
        parts = ace.split(";")
        if len(parts) < 6:
            raise ServiceError(5, "子项 ACL ACE 格式异常")
        ace_type = parts[0].upper()
        if not ace_type.startswith("A") or ace_type.startswith("D"):
            continue  # Deny ACEs only further restrict access.
        rights, trustee = parts[2].upper(), parts[5].upper()
        mask = _rights_mask(rights)
        if mask == 0:
            continue
        if kind == "state":
            if trustee not in SERVICE_TRUSTEES:
                raise ServiceError(5, f"状态子文件向无关主体授予读/写权限（{trustee}），拒绝服务使用")
        else:
            if _rights_write_allowed(rights) and trustee not in PRIVILEGED_TRUSTEES:
                raise ServiceError(5, f"程序子文件向非管理员主体授予写权限（{trustee}），拒绝服务使用")
    return True


def _is_reparse_point(path):
    p = Path(path)
    if p.is_symlink() or (hasattr(os.path, "isjunction") and os.path.isjunction(str(p))):
        return True
    try:
        st = os.lstat(p)
    except OSError:
        return False
    return bool(getattr(st, "st_file_attributes", 0) & 0x400)


def _check_no_reparse_components(raw_path, label):
    """Lexical abspath + component-by-component reparse check BEFORE any resolve()."""
    abs_p = Path(os.path.abspath(str(raw_path)))
    cur = Path(abs_p.anchor)
    for part in abs_p.parts[1:]:
        cur = cur / part
        if _is_reparse_point(cur):
            raise ServiceError(5, f"{label} 路径包含符号链接/junction/重解析点（拒绝解析绕过）: {cur}")
    return abs_p


def apply_protected_acl(path, kind, include_children=False, managed_files=None):
    """Set exact protected DACL ONLY on target dir and explicitly listed managed entries (never blind rglob ACL rewrite)."""
    p = Path(os.path.abspath(str(path)))
    if not p.exists() or _is_reparse_point(p):
        raise ServiceError(2, f"路径不存在或为链接: {p}")
    if os.name != "nt":
        os.chmod(p, 0o700 if kind == "state" else 0o755)
        return
    dacl = Win32Dacl()
    is_dir = p.is_dir()
    sddl = (STATE_DIR_SDDL if is_dir else STATE_FILE_SDDL) if kind == "state" else (PROGRAM_DIR_SDDL if is_dir else PROGRAM_FILE_SDDL)
    dacl.set_dacl_sddl(p, sddl)
    targets = []
    for t in (managed_files or []):
        tp = Path(t)
        if not tp.is_absolute():
            tp = p / tp
        tp_abs = Path(os.path.abspath(str(tp)))
        if tp_abs.parent != p or _is_reparse_point(tp_abs) or not tp_abs.exists():
            raise ServiceError(5, f"只允许对受管目录直属普通项设置 DACL，拒绝其他路径: {tp_abs}")
        tsddl = (STATE_DIR_SDDL if tp_abs.is_dir() else STATE_FILE_SDDL) if kind == "state" else (PROGRAM_DIR_SDDL if tp_abs.is_dir() else PROGRAM_FILE_SDDL)
        dacl.set_dacl_sddl(tp_abs, tsddl)
        targets.append(tp_abs)
    # Verify exact parent DACL and each explicitly managed child by direct path (no directory listing required).
    assert_sddl_protected(dacl.read_dacl_sddl(p), kind, require_protected_flag=True)
    for tp_abs in targets:
        assert_sddl_safe_child(dacl.read_dacl_sddl(tp_abs), kind)


def _strict_list_entries(dir_path):
    """Default strict directory lister: never swallow PermissionError like Path.rglob does in Python 3.13."""
    try:
        with os.scandir(str(dir_path)) as it:
            return list(it)
    except OSError as exc:
        code = getattr(exc, "winerror", 5) or 5
        raise ServiceError(code, f"无法枚举受保护目录子项以完成安全继承校验（需以管理员权限运行）: {dir_path}") from None


def _entry_is_reparse(entry):
    try:
        st = entry.stat(follow_symlinks=False)  # Cached WIN32_FIND_DATA on Windows (no extra path stat syscall).
        return bool(getattr(st, "st_file_attributes", 0) & 0x400) or entry.is_symlink()
    except OSError as exc:
        code = getattr(exc, "winerror", 5) or 5
        raise ServiceError(code, f"无法读取目录项属性以排除重解析点: {entry.path}") from None


def _walk_checked_children(root):
    pending = [Path(root)]
    while pending:
        current = pending.pop()
        entries = sorted(_strict_list_entries(current), key=lambda e: e.name)
        for entry in entries:
            if _entry_is_reparse(entry):
                raise ServiceError(5, f"服务目录包含符号链接/junction 子项，拒绝使用: {entry.path}")
            child = Path(entry.path)
            if entry.is_dir(follow_symlinks=False):
                pending.append(child)
            yield child


def verify_protected_acl(path, kind, include_children=True):
    """Read-only verification: parent dir exact protected DACL; children may naturally inherit safe DACL.

    If caller cannot enumerate child directory, fails closed with ServiceError instead of silently skipping children.
    """
    p = Path(os.path.abspath(str(path)))
    if os.name != "nt":
        return True
    if _is_reparse_point(p):
        raise ServiceError(5, f"受保护目录本身不能是链接/junction: {p}")
    dacl = Win32Dacl()
    assert_sddl_protected(dacl.read_dacl_sddl(p), kind, require_protected_flag=True)
    if p.is_dir() and include_children:
        for child in _walk_checked_children(p):
            assert_sddl_safe_child(dacl.read_dacl_sddl(child), kind)
    return True


def _sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _assert_not_link(path, label):
    p = _check_no_reparse_components(path, label)
    return p


def _forbidden_broad_paths():
    vals = []
    for env in ("USERPROFILE", "HOME", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "PUBLIC", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "SYSTEMDRIVE"):
        v = os.environ.get(env)
        if v:
            vals.append(Path(v))
    for sub in ("Desktop", "Documents", "Downloads"):
        vals.append(Path.home() / sub)
    vals.append(Path(__file__).resolve().parent)
    out = set()
    for v in vals:
        try:
            out.add(str(Path(os.path.abspath(str(v)))).casefold())
        except Exception:
            pass
    return out


def _validate_dedicated_dir(raw_path, label):
    p = _check_no_reparse_components(raw_path, label)
    if str(p) == str(p.parent) or str(p).casefold() in _forbidden_broad_paths():
        raise ServiceError(5, f"{label} 不能是磁盘根目录或用户/系统通用目录: {p}")
    if len(p.parts) < 4 or p.name.casefold() != DEDICATED_LEAF:
        raise ServiceError(5, f"{label} 必须是名为 {DEDICATED_LEAF} 的专用目录（拒绝任意用户目录）: {p}")
    return p


def is_protected_state_dir(path):
    """Read-only check whether directory already carries our exact protected state parent DACL (no marker file read needed)."""
    p = Path(path)
    if os.name != "nt" or not p.is_dir() or _is_reparse_point(p):
        return False
    try:
        assert_sddl_protected(Win32Dacl().read_dacl_sddl(p), "state", require_protected_flag=True)
        return True
    except Exception:
        return False


def _is_state_service_file_name(name):
    return name in STATE_FILE_NAMES or any(name.startswith(prefix) for prefix in STATE_FILE_PREFIXES)


def build_service_command(state_dir, program_file=None, python_exe=None):
    state_dir = Path(state_dir).resolve()
    if getattr(sys, "frozen", False) and program_file is None:
        argv = [sys.executable, "--service", "--state-dir", str(state_dir)]
    else:
        program = Path(program_file) if program_file else Path(__file__).resolve()
        if python_exe:
            py = str(Path(python_exe).resolve())
        else:
            exe = Path(sys.executable)
            pyw = exe.with_name("pythonw.exe")
            py = str((pyw if pyw.exists() else exe).resolve())
        argv = [py, str(program.resolve()), "--service", "--state-dir", str(state_dir)]
    return subprocess.list2cmdline(argv)


def stage_protected_program(state_dir, protected_dir=None, is_admin_fn=None, python_exe=None, frozen_exe=None):
    """Stage a self-contained frozen EXE into a DACL-protected dedicated dir. SCM service only supports frozen EXE."""
    admin_check = is_admin_fn or is_elevated_admin
    if not admin_check():
        raise ServiceError(5, "安装/配置 Windows 服务必须以管理员身份运行（拒绝未提升权限下的服务安装）")
    frozen_mode = bool(getattr(sys, "frozen", False) or frozen_exe)
    if not frozen_mode:
        raise ServiceError(5, "Windows 服务安装仅支持自包含冻结 EXE 包（内置 Python 与 cryptography 依赖）；脚本源码模式请使用界面“前台无人值守（免安装）”或 run-console 调试")

    state_dir = _validate_dedicated_dir(state_dir, "服务状态目录")
    protected_dir = _validate_dedicated_dir(protected_dir or default_protected_dir(), "受保护服务程序目录")
    state_key, prog_key = str(state_dir).casefold(), str(protected_dir).casefold()
    if state_key == prog_key or state_key.startswith(prog_key + os.sep) or prog_key.startswith(state_key + os.sep):
        raise ServiceError(5, "服务状态目录与受保护程序目录不得相同或互相嵌套")
    if protected_dir.name.casefold() == state_dir.name.casefold() and str(protected_dir) == str(state_dir):
        raise ServiceError(5, "程序目录与状态目录不能相同")

    state_dir.mkdir(parents=True, exist_ok=True)
    protected_dir.mkdir(parents=True, exist_ok=True)
    _validate_dedicated_dir(state_dir, "服务状态目录")
    _validate_dedicated_dir(protected_dir, "受保护服务程序目录")

    exe_src = _check_no_reparse_components(frozen_exe or sys.executable, "冻结服务 EXE 源文件")
    if not exe_src.is_file():
        raise ServiceError(2, f"冻结服务 EXE 源文件不存在: {exe_src}")

    # Validate program dir contains ONLY previously managed service files before overwriting/removing anything.
    prev_cfg_path = protected_dir / "install-config.json"
    prev_managed = set()
    if prev_cfg_path.is_file():
        try:
            prev_cfg = json.loads(prev_cfg_path.read_text(encoding="utf-8"))
            prev_managed = {Path(k).name for k in (prev_cfg.get("files") or {}).keys()}
        except Exception:
            prev_managed = set()
    prev_managed.update({"install-config.json", exe_src.name})
    existing_names = []
    for child in protected_dir.iterdir():
        if child.is_dir() or _is_reparse_point(child) or child.name not in prev_managed:
            raise ServiceError(5, f"受保护程序目录包含非本服务管理的无关文件/子目录，拒绝覆盖或改 ACL: {child.name}")
        existing_names.append(child.name)
    # Remove stale previous-managed binaries so only current managed set remains.
    for name in existing_names:
        if name != "install-config.json" and name != exe_src.name:
            (protected_dir / name).unlink()

    dest = protected_dir / exe_src.name
    shutil.copyfile(exe_src, dest)
    staged = {dest.name: _sha256_file(dest)}
    argv = [str(dest), "--service", "--state-dir", str(state_dir)]

    # Validate state dir entries before touching any child DACL: only known state files, no subdirectories/unrelated files.
    state_children = []
    for child in state_dir.iterdir():
        if child.is_dir() or _is_reparse_point(child) or not _is_state_service_file_name(child.name):
            raise ServiceError(5, f"服务状态目录包含无关文件/子目录，拒绝改 ACL: {child.name}")
        state_children.append(child)

    cfg = {
        "serviceName": SERVICE_NAME, "account": SERVICE_ACCOUNT, "command": argv,
        "stateDir": str(state_dir), "programDir": str(protected_dir), "files": staged, "frozen": True,
    }
    cfg_path = protected_dir / "install-config.json"
    cfg_path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")

    apply_protected_acl(protected_dir, "program", managed_files=[dest, cfg_path])
    apply_protected_acl(state_dir, "state", managed_files=state_children)
    verify_staged_install(state_dir, protected_dir)
    return cfg


def verify_staged_install(state_dir, protected_dir):
    state_dir = _validate_dedicated_dir(state_dir, "服务状态目录")
    protected_dir = _validate_dedicated_dir(protected_dir or default_protected_dir(), "受保护服务程序目录")
    s_key, p_key = str(state_dir).casefold(), str(protected_dir).casefold()
    if s_key == p_key or s_key.startswith(p_key + os.sep) or p_key.startswith(s_key + os.sep):
        raise ServiceError(5, "状态目录与程序目录重叠")
    verify_protected_acl(protected_dir, "program", include_children=True)
    verify_protected_acl(state_dir, "state", include_children=True)
    cfg_path = protected_dir / "install-config.json"
    if not cfg_path.is_file():
        raise ServiceError(5, "缺少受保护安装配置 install-config.json，拒绝安装/启动")
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    if cfg.get("stateDir") != str(state_dir) or cfg.get("programDir") != str(protected_dir) or cfg.get("account") != SERVICE_ACCOUNT:
        raise ServiceError(5, "受保护安装配置与目标服务状态目录或账户不一致")
    if cfg.get("frozen") is not True:
        raise ServiceError(5, "Windows 服务仅支持冻结 EXE 安装配置")
    command = cfg.get("command")
    if not isinstance(command, list) or len(command) != 4 or command[1:] != ["--service", "--state-dir", str(state_dir)]:
        raise ServiceError(5, "冻结服务启动命令格式不符，拒绝安装")
    if Path(command[0]).parent != protected_dir:
        raise ServiceError(5, "冻结服务可执行文件不在受保护目录内")
    for rel, digest in (cfg.get("files") or {}).items():
        target = protected_dir / rel
        if not target.is_file() or _sha256_file(target) != digest:
            raise ServiceError(5, f"受保护程序文件哈希不符（疑似被篡改）: {rel}")
    return cfg


class WindowsScmBackend:
    def __init__(self):
        if os.name != "nt":
            raise ServiceError(-1, "Windows 服务控制仅支持 Windows 系统")
        self.lib = ct.WinDLL("advapi32", use_last_error=True)
        L = self.lib
        L.OpenSCManagerW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD]
        L.OpenSCManagerW.restype = wintypes.HANDLE
        L.OpenServiceW.argtypes = [wintypes.HANDLE, wintypes.LPCWSTR, wintypes.DWORD]
        L.OpenServiceW.restype = wintypes.HANDLE
        L.CreateServiceW.argtypes = [wintypes.HANDLE, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                                    wintypes.DWORD, wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR,
                                    ct.POINTER(wintypes.DWORD), wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.LPCWSTR]
        L.CreateServiceW.restype = wintypes.HANDLE
        L.CloseServiceHandle.argtypes = [wintypes.HANDLE]
        L.CloseServiceHandle.restype = wintypes.BOOL
        L.StartServiceW.argtypes = [wintypes.HANDLE, wintypes.DWORD, ct.c_void_p]
        L.StartServiceW.restype = wintypes.BOOL
        L.ControlService.argtypes = [wintypes.HANDLE, wintypes.DWORD, ct.POINTER(SERVICE_STATUS)]
        L.ControlService.restype = wintypes.BOOL
        L.DeleteService.argtypes = [wintypes.HANDLE]
        L.DeleteService.restype = wintypes.BOOL
        L.ChangeServiceConfigW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD,
                                          wintypes.LPCWSTR, wintypes.LPCWSTR, ct.c_void_p, wintypes.LPCWSTR,
                                          wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.LPCWSTR]
        L.ChangeServiceConfigW.restype = wintypes.BOOL
        L.QueryServiceStatusEx.argtypes = [wintypes.HANDLE, wintypes.DWORD, ct.c_void_p, wintypes.DWORD, ct.POINTER(wintypes.DWORD)]
        L.QueryServiceStatusEx.restype = wintypes.BOOL
        L.QueryServiceConfigW.argtypes = [wintypes.HANDLE, ct.c_void_p, wintypes.DWORD, ct.POINTER(wintypes.DWORD)]
        L.QueryServiceConfigW.restype = wintypes.BOOL
        L.StartServiceCtrlDispatcherW.argtypes = [ct.POINTER(SERVICE_TABLE_ENTRYW)]
        L.StartServiceCtrlDispatcherW.restype = wintypes.BOOL
        L.RegisterServiceCtrlHandlerExW.argtypes = [wintypes.LPCWSTR, ct.c_void_p, ct.c_void_p]
        L.RegisterServiceCtrlHandlerExW.restype = wintypes.HANDLE
        L.SetServiceStatus.argtypes = [wintypes.HANDLE, ct.POINTER(SERVICE_STATUS)]
        L.SetServiceStatus.restype = wintypes.BOOL

    @staticmethod
    def _handle(h):
        if h is None:
            return None
        return h if isinstance(h, int) else getattr(h, "value", h)

    def _check(self, ok, allowed=()):
        if ok:
            return True
        err = ct.get_last_error()
        if err in allowed:
            return False
        raise ServiceError(err, ct.FormatError(err).strip())

    def _open_scm(self, access=SC_MANAGER_CONNECT):
        h = self._handle(self.lib.OpenSCManagerW(None, None, access))
        if not h:
            self._check(h)
        return h

    def _open_service(self, access):
        scm = self._open_scm(SC_MANAGER_CONNECT)
        try:
            svc = self._handle(self.lib.OpenServiceW(scm, SERVICE_NAME, access))
            if not svc:
                self._check(svc)
            return scm, svc
        except Exception:
            self.lib.CloseServiceHandle(scm)
            raise

    def install(self, command, display_name=DISPLAY_NAME, auto_start=True, account=SERVICE_ACCOUNT):
        scm = self._open_scm(SC_MANAGER_ALL_ACCESS)
        try:
            svc = self._handle(self.lib.CreateServiceW(
                scm, SERVICE_NAME, display_name, SERVICE_ALL_ACCESS, SERVICE_WIN32_OWN_PROCESS,
                SERVICE_AUTO_START if auto_start else SERVICE_DEMAND_START, SERVICE_ERROR_NORMAL,
                command, None, None, None, account, None))
            if not svc:
                self._check(svc)
            self.lib.CloseServiceHandle(svc)
        finally:
            self.lib.CloseServiceHandle(scm)

    def delete(self):
        scm, svc = self._open_service(SERVICE_DELETE)
        try:
            self._check(self.lib.DeleteService(svc))
        finally:
            self.lib.CloseServiceHandle(svc)
            self.lib.CloseServiceHandle(scm)

    def start(self):
        scm, svc = self._open_service(SERVICE_START)
        try:
            self._check(self.lib.StartServiceW(svc, 0, None), allowed=(ERROR_SERVICE_ALREADY_RUNNING,))
        finally:
            self.lib.CloseServiceHandle(svc)
            self.lib.CloseServiceHandle(scm)

    def stop(self, timeout=20.0):
        scm, svc = self._open_service(SERVICE_STOP | SERVICE_QUERY_STATUS)
        try:
            st = SERVICE_STATUS()
            self._check(self.lib.ControlService(svc, SERVICE_CONTROL_STOP, ct.byref(st)), allowed=(ERROR_SERVICE_NOT_ACTIVE, ERROR_SERVICE_CANNOT_ACCEPT_CTRL))
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                info = self.query()
                if info["state"] in ("stopped", "not_installed"):
                    return info
                time.sleep(0.3)
            return self.query()
        finally:
            self.lib.CloseServiceHandle(svc)
            self.lib.CloseServiceHandle(scm)

    def set_startup(self, start_type):
        scm, svc = self._open_service(SERVICE_CHANGE_CONFIG)
        try:
            self._check(self.lib.ChangeServiceConfigW(svc, SERVICE_NO_CHANGE, start_type, SERVICE_NO_CHANGE,
                                                      None, None, None, None, None, None, None))
        finally:
            self.lib.CloseServiceHandle(svc)
            self.lib.CloseServiceHandle(scm)

    def query(self):
        try:
            scm, svc = self._open_service(SERVICE_QUERY_STATUS | SERVICE_QUERY_CONFIG)
        except ServiceError as exc:
            if exc.winerror == ERROR_SERVICE_DOES_NOT_EXIST:
                return {"installed": False, "state": "not_installed", "pid": 0, "autoStart": False, "disabled": False}
            raise
        try:
            proc = SERVICE_STATUS_PROCESS()
            needed = wintypes.DWORD(0)
            self._check(self.lib.QueryServiceStatusEx(svc, 0, ct.byref(proc), ct.sizeof(proc), ct.byref(needed)))
            buf = ct.create_string_buffer(8192)
            cfg = ct.cast(buf, ct.POINTER(QUERY_SERVICE_CONFIGW))
            cfg_ok = self.lib.QueryServiceConfigW(svc, buf, ct.sizeof(buf), ct.byref(needed))
            start_type = cfg.contents.dwStartType if cfg_ok else SERVICE_DEMAND_START
            account = str(cfg.contents.lpServiceStartName) if cfg_ok and cfg.contents.lpServiceStartName else ""
            state = STATE_LABELS.get(proc.dwCurrentState, f"code_{proc.dwCurrentState}")
            return {
                "installed": True, "state": state, "pid": int(proc.dwProcessId),
                "autoStart": start_type == SERVICE_AUTO_START, "disabled": start_type == SERVICE_DISABLED,
                "startType": int(start_type), "account": account,
                "binaryPath": str(cfg.contents.lpBinaryPathName or "") if cfg_ok else "",
            }
        finally:
            self.lib.CloseServiceHandle(svc)
            self.lib.CloseServiceHandle(scm)

    # --- SCM dispatcher primitives (explicit prototypes, 64-bit handle safe) ---

    def run_dispatcher(self, service_main):
        def _svc_entry(argc, argv):
            service_main()

        main_cb = ct.WINFUNCTYPE(None, wintypes.DWORD, ct.POINTER(wintypes.LPWSTR))(_svc_entry)
        table = (SERVICE_TABLE_ENTRYW * 2)()
        table[0].lpServiceName = SERVICE_NAME
        table[0].lpServiceProc = ct.cast(main_cb, ct.c_void_p)
        table[1].lpServiceName = None
        table[1].lpServiceProc = None
        KEEPALIVE.append((main_cb, table))
        try:
            self._check(self.lib.StartServiceCtrlDispatcherW(table))
        finally:
            try:
                KEEPALIVE.remove((main_cb, table))
            except ValueError:
                pass
        return True

    def register_ctrl_handler(self, on_control):
        HANDLER = ct.WINFUNCTYPE(wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, ct.c_void_p, ct.c_void_p)

        def _ctrl(control, event_type, event_data, context):
            try:
                on_control(int(control))
            except Exception:
                pass
            return NO_ERROR

        cb = HANDLER(_ctrl)
        KEEPALIVE.append(cb)
        h = self._handle(self.lib.RegisterServiceCtrlHandlerExW(SERVICE_NAME, ct.cast(cb, ct.c_void_p), None))
        if not h:
            self._check(h)
        return h

    def report_status(self, status_handle, state, exit_code=0, wait_hint=10000):
        st = SERVICE_STATUS()
        st.dwServiceType = SERVICE_WIN32_OWN_PROCESS
        st.dwCurrentState = state
        st.dwControlsAccepted = SERVICE_ACCEPT_STOP if state == SERVICE_RUNNING else 0
        st.dwWin32ExitCode = int(exit_code)
        st.dwCheckPoint = 0
        st.dwWaitHint = int(wait_hint) if state in (SERVICE_START_PENDING, SERVICE_STOP_PENDING) else 0
        self._check(self.lib.SetServiceStatus(status_handle, ct.byref(st)))
        return True


class ServiceManager:
    """Lifecycle orchestration. Refuses unprotected/user-writable program paths and non-admin setup."""

    def __init__(self, backend=None, state_dir=None, protected_dir=None, is_admin_fn=None, frozen_exe=None):
        self.state_dir = Path(state_dir) if state_dir else default_service_dir()
        self.protected_dir = Path(protected_dir) if protected_dir else default_protected_dir()
        self.backend = backend or WindowsScmBackend()
        self.is_admin_fn = is_admin_fn or is_elevated_admin
        self.frozen_exe = frozen_exe

    def status(self):
        return self.backend.query()

    def install(self, auto_start=True):
        stage_protected_program(self.state_dir, self.protected_dir, is_admin_fn=self.is_admin_fn,
                                frozen_exe=self.frozen_exe)
        cfg = verify_staged_install(self.state_dir, self.protected_dir)
        command = subprocess.list2cmdline(cfg["command"])
        self.backend.install(command, DISPLAY_NAME, auto_start, account=SERVICE_ACCOUNT)
        self.backend.start()
        return self.backend.query()

    def start(self):
        if not self.is_admin_fn():
            raise ServiceError(5, "启动服务需要管理员权限")
        cfg = verify_staged_install(self.state_dir, self.protected_dir)
        if not cfg.get("command"):
            raise ServiceError(5, "受保护启动命令无效")
        self.backend.start()
        return self.backend.query()

    def stop(self):
        self.backend.stop()
        return self.backend.query()

    def disable(self):
        if not self.is_admin_fn():
            raise ServiceError(5, "停用服务需要管理员权限")
        self.stop()
        self.backend.set_startup(SERVICE_DISABLED)
        return self.backend.query()

    def enable(self):
        if not self.is_admin_fn():
            raise ServiceError(5, "启用服务需要管理员权限")
        verify_staged_install(self.state_dir, self.protected_dir)
        self.backend.set_startup(SERVICE_AUTO_START)
        return self.backend.query()

    def uninstall(self, purge_credentials=True):
        if not self.is_admin_fn():
            raise ServiceError(5, "卸载服务需要管理员权限")
        self.stop()
        self.backend.delete()
        if purge_credentials:
            vault_v2.clear_service_credentials(self.state_dir)
        return self.backend.query()


def run_agent_body(state_dir, stop_event, heartbeat_interval=10.0, claim_interval=2.0, run_seconds=0.0):
    """Shared worker body executed identically by SCM ServiceMain and console run-console."""
    if run_seconds and run_seconds > 0:
        timer = threading.Timer(float(run_seconds), stop_event.set)
        timer.daemon = True
        timer.start()
    env = vault_v2.load_service_credentials(state_dir)
    agent = agent_v2.HospitalAgent(env, state_dir, heartbeat_interval=heartbeat_interval, claim_interval=claim_interval,
                                  sleep=lambda s: stop_event.wait(s))
    agent.run_forever(stop_event)
    return 0


def run_service_dispatch(state_dir, backend=None, body_fn=None):
    """SCM --service entry: StartServiceCtrlDispatcherW -> ServiceMain -> RegisterServiceCtrlHandlerExW -> run -> STOPPED."""
    backend = backend or WindowsScmBackend()
    body_fn = body_fn or run_agent_body
    stop_event = threading.Event()
    state_box = {"handle": None, "state": SERVICE_START_PENDING}

    def report(state, exit_code=0, wait_hint=15000):
        state_box["state"] = state
        backend.report_status(state_box["handle"], state, exit_code=exit_code, wait_hint=wait_hint)

    def on_control(control):
        if control in (SERVICE_CONTROL_STOP, SERVICE_CONTROL_SHUTDOWN):
            report(SERVICE_STOP_PENDING, wait_hint=15000)
            stop_event.set()
        return NO_ERROR

    def service_main():
        state_box["handle"] = backend.register_ctrl_handler(on_control)
        report(SERVICE_START_PENDING)
        exit_code = 0
        try:
            # Validate service credentials exist BEFORE declaring RUNNING to SCM (fail fast otherwise).
            vault_v2.load_service_credentials(state_dir)
            report(SERVICE_RUNNING)
            body_fn(state_dir, stop_event)
        except Exception as exc:
            exit_code = int(getattr(exc, "winerror", 1) or 1)
            try:
                (Path(state_dir) / "service-error.txt").write_text(f"服务运行异常退出（{type(exc).__name__}），请检查凭据与配置。", encoding="utf-8")
            except OSError:
                pass
        finally:
            report(SERVICE_STOPPED, exit_code=exit_code, wait_hint=0)
        return exit_code

    backend.run_dispatcher(service_main)
    return 0


def run_service_process(state_dir):
    return run_service_dispatch(state_dir)


def run_console(state_dir, heartbeat_interval=10.0, claim_interval=2.0, run_seconds=0.0):
    stop_event = threading.Event()

    def on_signal(signum, frame):
        stop_event.set()

    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGTERM, on_signal)
    if hasattr(signal, "SIGBREAK"):
        signal.signal(signal.SIGBREAK, on_signal)
    return run_agent_body(state_dir, stop_event, heartbeat_interval, claim_interval, run_seconds)


def build_parser():
    p = argparse.ArgumentParser(description="源码导入助手 v2 院内 Windows 服务管理（LocalService 最小权限，仅操作 SourceIntakeHospitalV2）")
    p.add_argument("--state-dir", default=str(default_service_dir()), help="服务凭据与状态目录")
    p.add_argument("--protected-dir", default=None, help="受保护程序安装目录（默认 Program Files 下专用目录）")
    sub = p.add_subparsers(dest="command")
    p_ins = sub.add_parser("install", help="仅安装自包含冻结 EXE 服务（脚本源码请用 run-console）")
    p_ins.add_argument("--startup", choices=["auto", "demand"], default="auto")
    sub.add_parser("uninstall")
    sub.add_parser("start")
    sub.add_parser("stop")
    sub.add_parser("disable")
    sub.add_parser("enable")
    sub.add_parser("status")
    p_la = sub.add_parser("local-audit", help="读取院内本地审计明细（含文件名，仅本院受控查询）")
    p_la.add_argument("--limit", type=int, default=50)
    p_la.add_argument("--task-id", default="")
    p_con = sub.add_parser("run-console")
    p_con.add_argument("--heartbeat-interval", type=float, default=10.0)
    p_con.add_argument("--claim-interval", type=float, default=2.0)
    p_con.add_argument("--run-seconds", type=float, default=0.0)
    p.add_argument("--service", action="store_true", help=argparse.SUPPRESS)
    return p


def main(argv=None):
    args = build_parser().parse_args(argv)
    state_dir = Path(args.state_dir)
    if args.service:
        try:
            run_service_dispatch(state_dir)
            return 0
        except ServiceError as exc:
            print(f"服务调度失败: {exc}", file=sys.stderr)
            return exc.winerror if 1 <= exc.winerror <= 0xFFFF else 1
    if args.command == "run-console":
        return run_console(state_dir, args.heartbeat_interval, args.claim_interval, args.run_seconds)
    if args.command == "status":
        print(json.dumps(ServiceManager(state_dir=state_dir).status(), ensure_ascii=False, indent=2))
        return 0
    if args.command == "local-audit":
        ledger = agent_v2.Ledger(state_dir / "agent-outbox.sqlite3")
        print(json.dumps({"ok": True, "events": ledger.query_local_audit(args.limit, args.task_id or None)}, ensure_ascii=False, indent=2))
        return 0
    try:
        mgr = ServiceManager(backend=None, state_dir=state_dir, protected_dir=args.protected_dir)
        if args.command == "install":
            out = mgr.install(auto_start=args.startup == "auto")
        elif args.command == "uninstall":
            out = mgr.uninstall()
        elif args.command == "start":
            out = mgr.start()
        elif args.command == "stop":
            out = mgr.stop()
        elif args.command == "disable":
            out = mgr.disable()
        elif args.command == "enable":
            out = mgr.enable()
        else:
            build_parser().print_help()
            return 2
        print(json.dumps({"ok": True, "service": out}, ensure_ascii=False, indent=2))
        return 0
    except (ServiceError, ValueError) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
