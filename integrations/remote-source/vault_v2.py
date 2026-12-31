"""Windows DPAPI credential storage for v2 user and Windows-service identities, with restrictive NTFS ACLs."""
import ctypes as ct
import json
import os
import subprocess
import tempfile
from pathlib import Path

import crypto_v2
import scope_v2
import re

HEX16_RE = re.compile(r"^[0-9a-f]{16}$")
HEX32_RE = re.compile(r"^[0-9a-f]{32}$")
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")

USER_PURPOSE = "si-v2-user-credential"
MACHINE_PURPOSE = "si-v2-service-credential"


class Blob(ct.Structure):
    _fields_ = [("size", ct.c_uint32), ("data", ct.c_void_p)]


def dpapi_protect(data, purpose, machine=False, decrypt=False):
    if os.name != "nt":
        raise ValueError("凭据加密需要 Windows DPAPI（本机非 Windows）")
    def blob(buf):
        return Blob(len(buf), ct.cast(ct.c_char_p(buf), ct.c_void_p))
    api = ct.WinDLL("crypt32", use_last_error=True)
    fun = api.CryptUnprotectData if decrypt else api.CryptProtectData
    ptr = ct.POINTER(Blob)
    fun.argtypes = [ptr, ct.c_void_p, ptr, ct.c_void_p, ct.c_void_p, ct.c_uint32, ptr]
    fun.restype = ct.c_int
    out = Blob()
    flags = 0x1 | (0x4 if machine and not decrypt else 0)
    entropy = blob(purpose.encode("utf-8"))
    in_blob = blob(data)
    ok = fun(ct.byref(in_blob), None, ct.byref(entropy), None, None, flags, ct.byref(out))
    if not ok:
        raise ValueError("无法读取或保存 Windows DPAPI 凭据：账号/机器域不符或文件被篡改")
    try:
        return ct.string_at(out.data, out.size)
    finally:
        ct.windll.kernel32.LocalFree(ct.c_void_p(out.data))


def restrict_acl(path, is_dir=False, extra_accounts=()):
    if os.name != "nt":
        try:
            os.chmod(path, 0o700 if is_dir else 0o600)
        except OSError:
            pass
        return
    principal = subprocess.check_output(["whoami"], text=True, stderr=subprocess.DEVNULL,
                                        creationflags=subprocess.CREATE_NO_WINDOW).strip()
    suffix = "(OI)(CI)F" if is_dir else "F"
    grants = [f"{principal}:{suffix}"] + [f"{acct}:{suffix}" for acct in extra_accounts]
    subprocess.run(["icacls", str(path), "/inheritance:r", "/grant:r", *grants],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True,
                   creationflags=subprocess.CREATE_NO_WINDOW)


def atomic_private_write(path, data, restrict=True):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
        f.write(data)
    try:
        os.chmod(tmp, 0o600)
        if os.name == "nt" and restrict:
            try:
                restrict_acl(tmp)
            except Exception:
                tmp.unlink(missing_ok=True)
                raise
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def pack_credential(envelope, purpose, machine=False):
    plain = json.dumps(envelope, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return dpapi_protect(plain, purpose, machine=machine, decrypt=False)


def unpack_credential(raw, purpose):
    plain = dpapi_protect(bytes(raw), purpose, machine=False, decrypt=True)
    data = json.loads(plain.decode("utf-8"))
    if not isinstance(data, dict):
        raise ValueError("凭据内容格式无效")
    return data


def save_user_credentials(state_dir, envelope):
    state_dir = Path(state_dir)
    state_dir.mkdir(parents=True, exist_ok=True)
    if os.name == "nt":
        restrict_acl(state_dir, is_dir=True)
    atomic_private_write(state_dir / "user-credential.bin", pack_credential(envelope, USER_PURPOSE, machine=False))


def load_user_credentials(state_dir):
    raw = (Path(state_dir) / "user-credential.bin").read_bytes()
    env = unpack_credential(raw, USER_PURPOSE)
    return validate_envelope(env)


def save_service_credentials(service_dir, envelope, restrict=True):
    service_dir = Path(service_dir)
    protected_existing = False
    before_sddl = None
    if os.name == "nt" and service_dir.is_dir():
        import service_v2
        if service_v2.is_protected_state_dir(service_dir):
            protected_existing = True
            before_sddl = service_v2.Win32Dacl().read_dacl_sddl(service_dir)
    service_dir.mkdir(parents=True, exist_ok=True)
    data = pack_credential(envelope, MACHINE_PURPOSE, machine=True)
    if protected_existing:
        # Already protected state directory: never overwrite parent DACL with user-inclusive icacls grants.
        # New credential file inherits parent DACL (LocalService/SYSTEM/Administrators only).
        cred_path = service_dir / "service-credential.bin"
        atomic_private_write(cred_path, data, restrict=False)
        import service_v2
        dacl = service_v2.Win32Dacl()
        if dacl.read_dacl_sddl(service_dir) != before_sddl:
            dacl.set_dacl_sddl(service_dir, before_sddl)
        try:
            # Verify parent DACL and this specific credential file by direct path (no directory listing required).
            service_v2.assert_sddl_protected(dacl.read_dacl_sddl(service_dir), "state", require_protected_flag=True)
            service_v2.assert_sddl_safe_child(dacl.read_dacl_sddl(cred_path), "state")
        except Exception:
            # Only touch this specific credential file's DACL, never sibling runtime files or directory ACL.
            dacl.set_dacl_sddl(cred_path, service_v2.STATE_FILE_SDDL)
            service_v2.assert_sddl_safe_child(dacl.read_dacl_sddl(cred_path), "state")
        return
    if restrict and os.name == "nt":
        restrict_acl(service_dir, is_dir=True, extra_accounts=("SYSTEM", "*S-1-5-19"))
    atomic_private_write(service_dir / "service-credential.bin", data, restrict=False)


def load_service_credentials(service_dir):
    raw = (Path(service_dir) / "service-credential.bin").read_bytes()
    env = unpack_credential(raw, MACHINE_PURPOSE)
    return validate_envelope(env)


def clear_service_credentials(service_dir):
    for name in ("service-credential.bin", "service-credential.tmp"):
        p = Path(service_dir) / name
        try:
            p.unlink(missing_ok=True)
        except PermissionError:
            try:
                restrict_acl(p)
                p.unlink(missing_ok=True)
            except OSError:
                pass


def validate_envelope(env):
    required = ("baseUrl", "routeId", "routeKey", "deviceId", "agentToken", "namespace", "policySha256", "policy", "atelier")
    if not isinstance(env, dict) or any(k not in env for k in required):
        raise ValueError("凭据缺少必要字段")
    crypto_v2.valid_base_url(env["baseUrl"])
    crypto_v2.decode_key32(env["routeKey"])
    if not HEX16_RE.fullmatch(env["routeId"]) or not HEX32_RE.fullmatch(env["deviceId"]):
        raise ValueError("凭据 routeId/deviceId 无效")
    if not isinstance(env["agentToken"], str) or not TOKEN_RE.fullmatch(env["agentToken"]):
        raise ValueError("设备 agentToken 无效")
    policy = scope_v2.validate_policy(env["policy"])
    if scope_v2.policy_sha256(policy) != env["policySha256"]:
        raise ValueError("凭据内嵌策略指纹不一致，已拒绝")
    at = env["atelier"]
    if not isinstance(at, dict) or not all(k in at for k in ("url", "user", "password")) or not at["password"]:
        raise ValueError("Atelier 连接凭据不完整")
    env = dict(env)
    env["policy"] = policy
    return env
