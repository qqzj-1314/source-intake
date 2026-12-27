"""Deterministic 2.0 package builder from working tree (no git commit required, never includes local credentials).

Usage:
  python scripts/build-v2-packages.py [--out dist] [--verify] [--with-exe]
"""
from __future__ import annotations

import argparse
import ast
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RS = ROOT / "integrations" / "remote-source"
FIXED_DATE = (2026, 1, 1, 0, 0, 0)

VERSION = json.loads((ROOT / "plugin" / "package.json").read_text(encoding="utf-8"))["version"]

HOSPITAL_PY_FILES = [
    "exchange.py", "vault.py", "hospital.py", "hospital_v2.py", "enroll_v21.py", "agent_v2.py",
    "scope_v2.py", "crypto_v2.py", "vault_v2.py", "net_v2.py", "service_v2.py",
]
HOSPITAL_LAUNCHERS = ["院内源码助手2.1.cmd", "院内源码助手2.1-控制台排障.cmd"]

CLOUD_FILES = [
    "relay_v2.py", "scope_v2.py", "admin_v2.py",
    "si-exchange-v2.service", "si-exchange-v2.conf",
]

RS_EXTRA_PUBLIC = [
    "README.md", "exchange.py", "hospital.py", "provision.py", "relay.py",
    "si-exchange.conf", "si-exchange.service", "vault.py", "verify-panel.py",
    "simulate.py", "simulate-plugin.mjs", "simulate-tls.py", "simulate-ui.py", "simulate-v12.py",
    "simulate-cert-ui.py", "使用说明.txt", "使用说明-2.0.txt", "使用说明-2.1.txt", "院内源码助手-1.2-绿色版.zip",
    "relay_v2.py", "admin_v2.py", "client_packager_v2.py", "scope_v2.py", "crypto_v2.py", "net_v2.py", "vault_v2.py",
    "agent_v2.py", "service_v2.py", "hospital_v2.py", "enroll_v21.py", "test_v2.py", "test_v21.py", "simulate-v2.py", "simulate-v21.py",
    "sim_hospital_v21.py",
    "si-exchange-v2.conf", "si-exchange-v2.service", "examples/policy.example.json",
    "院内源码助手2.0.cmd", "院内源码助手2.0-控制台排障.cmd",
    "院内源码助手2.1.cmd", "院内源码助手2.1-控制台排障.cmd",
]

PLUGIN_TOP_FILES = ["README.md", "LICENSE", "CHANGELOG.md", "install.ps1"]
PLUGIN_TOP_DIRS = [".claude-plugin", "bin", "plugin", "skill", "scripts", "docs", "integrations/claude-code", "tests"]

FORBIDDEN_NAMES = {
    "remote-reader.json", "院内连接.json", "发布口令.txt", "导出模板.json", "policy.json",
    "user-credential.bin", "service-credential.bin", "agent-status.json", "发布绑定.sib",
}
FORBIDDEN_PARTS = {"node_modules", ".local", "__pycache__", ".git", ".source-intake", ".venv"}
FORBIDDEN_EXTS = {".sib", ".sib2", ".sqlite3", ".sqlite3-wal", ".sqlite3-shm", ".pyc", ".pem", ".key"}


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def json_bytes(obj) -> bytes:
    return (json.dumps(obj, ensure_ascii=False, sort_keys=True, indent=2) + "\n").encode("utf-8")


def assert_member_safe(name: str, data: bytes):
    p = Path(name)
    parts = set(p.parts)
    if parts & FORBIDDEN_PARTS:
        raise ValueError(f"打包禁止目录/路径: {name}")
    if p.name in FORBIDDEN_NAMES or p.name.endswith(".env") or ".env." in p.name:
        raise ValueError(f"打包禁止本地配置/凭据文件: {name}")
    if p.suffix.lower() in FORBIDDEN_EXTS:
        raise ValueError(f"打包禁止后缀: {name}")
    marker_prefix = b"-----BEGIN "
    if marker_prefix + b"PRIVATE KEY-----" in data or marker_prefix + b"RSA PRIVATE KEY-----" in data:
        raise ValueError(f"打包疑似包含私钥: {name}")


def add_file(zf: zipfile.ZipFile, arcname: str, data: bytes, mode=0o644):
    assert_member_safe(arcname, data)
    info = zipfile.ZipInfo(arcname, date_time=FIXED_DATE)
    info.create_system = 3
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = mode << 16
    zf.writestr(info, data)


def write_archive(path: Path, entries: dict[str, bytes], manifest_name: str, manifest_extra: dict) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    files_manifest = {k: sha256_hex(v) for k, v in sorted(entries.items())}
    manifest = {**manifest_extra, "files": files_manifest}
    entries = dict(entries)
    entries[manifest_name] = json_bytes(manifest)
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name in sorted(entries):
            add_file(zf, name, entries[name])
    digest = sha256_hex(path.read_bytes())
    path.with_suffix(path.suffix + ".sha256").write_bytes(f"{digest}  {path.name}\n".encode("utf-8"))
    return path


def walk_plugin_dir(rel_dir: str) -> dict[str, bytes]:
    out = {}
    base = ROOT / rel_dir
    if not base.is_dir():
        return out
    for f in sorted(base.rglob("*")):
        if not f.is_file():
            continue
        rel = f.relative_to(ROOT)
        if any(part in FORBIDDEN_PARTS for part in rel.parts):
            continue
        data = f.read_bytes()
        assert_member_safe(rel.as_posix(), data)
        out[rel.as_posix()] = data
    return out


def build_plugin_zip(out_dir: Path) -> Path:
    entries = {}
    for name in PLUGIN_TOP_FILES:
        entries[name] = (ROOT / name).read_bytes()
    for d in PLUGIN_TOP_DIRS:
        entries.update(walk_plugin_dir(d))
    rs_files = {rel: (RS / rel).read_bytes() for rel in RS_EXTRA_PUBLIC}
    entries.update({f"integrations/remote-source/{k}": v for k, v in rs_files.items()})
    prefix = f"source-intake-{VERSION}/"
    prefixed = {prefix + k: v for k, v in entries.items()}
    return write_archive(
        out_dir / f"source-intake-{VERSION}.zip", prefixed, prefix + "RELEASE.json",
        {"version": VERSION, "bundle": "2.1-working-tree", "source": "working-tree (uncommitted allowed)",
         "v2Modules": ["plugin/remote-v2-client.mjs", "plugin/remote-v2-admin.mjs", "plugin/server.mjs",
                       "integrations/remote-source/relay_v2.py", "integrations/remote-source/enroll_v21.py",
                       "integrations/remote-source/hospital_v2.py", "integrations/remote-source/agent_v2.py"]},
    )


DEFAULT_PUBLIC_PRESET = {
    "baseUrl": "https://175.24.204.222/source-exchange/v2",
    "issuerPublicKey": "",
    "relayTlsPin": "",
}
PUBLIC_PRESET_KEYS = {"baseUrl", "issuerPublicKey", "relayTlsPin"}


def validate_public_preset(obj) -> dict:
    import base64
    if not isinstance(obj, dict):
        raise ValueError("preset-v21.json 必须是 JSON 对象")
    extra = set(obj) - PUBLIC_PRESET_KEYS
    missing = PUBLIC_PRESET_KEYS - set(obj)
    if extra or missing:
        raise ValueError(f"preset-v21.json 必须只含公开三字段 {sorted(PUBLIC_PRESET_KEYS)}；多余字段: {sorted(extra)}，缺失字段: {sorted(missing)}")
    base_url = obj["baseUrl"]
    if (not isinstance(base_url, str) or not base_url or base_url.endswith("/") or any(c.isspace() for c in base_url)
            or not base_url.endswith("/source-exchange/v2") or "/source-exchange/v1" in base_url):
        raise ValueError("preset baseUrl 必须为不带尾斜杠、以 /source-exchange/v2 结尾的 HTTPS 地址")
    u_scheme = base_url.split(":", 1)[0]
    if u_scheme != "https" and not (u_scheme == "http" and base_url.startswith(("http://127.0.0.1:", "http://localhost:", "http://[::1]:"))):
        raise ValueError("preset baseUrl 必须使用 HTTPS（仅本机回环测试允许 HTTP）")
    pk = obj["issuerPublicKey"]
    if not isinstance(pk, str):
        raise ValueError("preset issuerPublicKey 必须为字符串（公开 Ed25519 公钥 Base64 或空字符串）")
    if pk:
        try:
            raw = base64.b64decode(pk, validate=True)
        except Exception:
            raise ValueError("preset issuerPublicKey Base64 无效") from None
        if len(raw) != 32 or base64.b64encode(raw).decode("ascii") != pk:
            raise ValueError("preset issuerPublicKey 必须为 32 字节规范 Base64")
    pin = obj["relayTlsPin"]
    if not isinstance(pin, str) or (pin and (len(pin) != 64 or any(c not in "0123456789ABCDEFabcdef" for c in pin))):
        raise ValueError("preset relayTlsPin 须为空或 64 位十六进制证书指纹")
    # Never allow private-key PEM material anywhere in serialized preset.
    raw_json = json.dumps(obj, ensure_ascii=False, sort_keys=True).encode("utf-8")
    if b"PRIVATE KEY" in raw_json or b"BEGIN " in raw_json:
        raise ValueError("preset 疑似包含私钥内容，已拒绝")
    return {"baseUrl": base_url, "issuerPublicKey": pk, "relayTlsPin": pin.upper()}


def load_public_preset(path: str | None) -> dict:
    if not path:
        return dict(DEFAULT_PUBLIC_PRESET)
    p = Path(path)
    obj = json.loads(p.read_text(encoding="utf-8-sig"))
    return validate_public_preset(obj)


def public_preset_bytes(preset: dict | None = None) -> bytes:
    return json_bytes(validate_public_preset(preset or DEFAULT_PUBLIC_PRESET))


def build_hospital_zip(out_dir: Path, with_exe: bool = False, preset: dict | None = None) -> Path:
    entries = {name: (RS / name).read_bytes() for name in HOSPITAL_PY_FILES + HOSPITAL_LAUNCHERS}
    entries["策略示例.json"] = (RS / "examples" / "policy.example.json").read_bytes()
    entries["使用说明-2.1.txt"] = (RS / "使用说明-2.1.txt").read_bytes()
    entries["docs/部署与回退-2.1.md"] = (ROOT / "docs" / "部署与回退-2.1.md").read_bytes()
    # Public non-secret preset only (can be injected at build time via --preset-file).
    entries["preset-v21.json"] = public_preset_bytes(preset)
    frozen_exe = False
    if with_exe:
        import importlib.util
        if importlib.util.find_spec("PyInstaller") is None:
            raise SystemExit("指定了 --with-exe，但当前环境未安装 PyInstaller（未自动联网安装）。")
        with tempfile.TemporaryDirectory(prefix="si-v2-pyinstaller-") as stage:
            subprocess.run([sys.executable, "-m", "PyInstaller", "--clean", "--onefile", "--windowed",
                            "--distpath", stage, "--workpath", str(Path(stage) / "build"),
                            "--specpath", stage, "--name", "院内源码助手2.1",
                            "--hidden-import", "enroll_v21",
                            str(RS / "hospital_v2.py")], cwd=stage, check=True)
            exe_path = Path(stage) / "院内源码助手2.1.exe"
            entries[exe_path.name] = exe_path.read_bytes()
            frozen_exe = True
    return write_archive(
        out_dir / f"院内源码助手-{VERSION}-绿色版.zip", entries, "BUILD-MANIFEST.json",
        {"product": "院内源码助手统一版", "version": VERSION, "frozenExe": frozen_exe,
         "note": "2.1.0 统一自主注册包：预设云端 v2 地址，无需逐院 .sib2；保留 1.2 手动窗口与旧 2.0 兼容入口。不含管理令牌、私钥或本机凭据。"},
    )


def build_cloud_zip(out_dir: Path) -> Path:
    entries = {name: (RS / name).read_bytes() for name in CLOUD_FILES}
    entries["部署与回退-2.1.md"] = (ROOT / "docs" / "部署与回退-2.1.md").read_bytes()
    return write_archive(
        out_dir / f"si-exchange-v2-server-{VERSION}.zip", entries, "BUILD-MANIFEST.json",
        {"product": "si-exchange-v2 cloud relay", "version": VERSION, "pythonStdlibRelay": True},
    )


def build_all(out_dir: Path, with_exe: bool = False, preset: dict | None = None) -> list[Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    return [build_plugin_zip(out_dir), build_hospital_zip(out_dir, with_exe=with_exe, preset=preset), build_cloud_zip(out_dir)]


def assert_top_level_stdlib(source_bytes: bytes, label: str):
    queue = [(source_bytes, label)]
    visited = set()
    while queue:
        code, current_label = queue.pop()
        tree = ast.parse(code.decode("utf-8"))
        names = set()
        for node in tree.body:
            if isinstance(node, ast.Import):
                for alias in node.names:
                    names.add(alias.name.split(".")[0])
            elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
                names.add(node.module.split(".")[0])
        for name in names:
            local = RS / f"{name}.py"
            if local.exists():
                if name not in visited:
                    visited.add(name)
                    queue.append((local.read_bytes(), name))
            elif name not in sys.stdlib_module_names:
                raise AssertionError(f"{label} 顶层闭包含非标准库依赖: {name}（经由 {current_label}）")


def verify_build(out_dir: Path, preset: dict | None = None):
    results = []
    expected_preset = validate_public_preset(preset or DEFAULT_PUBLIC_PRESET)
    for bad_extra in ("adminToken", "issuerPrivateKey", "privateKey", "password"):
        try:
            validate_public_preset({**expected_preset, bad_extra: "x"})
            raise AssertionError(f"preset 校验未拒绝秘密字段 {bad_extra}")
        except ValueError:
            pass
    with tempfile.TemporaryDirectory(prefix="si-v2-pkg-check-") as td:
        td = Path(td)
        a_dir, b_dir = td / "a", td / "b"
        files_a = build_all(a_dir, preset=expected_preset)
        files_b = build_all(b_dir, preset=expected_preset)
        reproducible = {}
        for fa, fb in zip(files_a, files_b):
            da = fa.read_bytes()
            db = fb.read_bytes()
            if sha256_hex(da) != sha256_hex(db):
                raise AssertionError(f"不可复现构建: {fa.name}")
            # Also compare with packages written to final out_dir.
            target = out_dir / fa.name
            if not target.exists() or sha256_hex(target.read_bytes()) != sha256_hex(da):
                raise AssertionError(f"目标目录产物与复核构建不一致: {target}")
            reproducible[fa.name] = sha256_hex(da)

        # Plugin zip manifest & required v2 modules check.
        with zipfile.ZipFile(files_a[0]) as zf:
            names = set(zf.namelist())
            prefix = f"source-intake-{VERSION}/"
            manifest = json.loads(zf.read(prefix + "RELEASE.json"))
            for required in (
                prefix + "plugin/remote-v2-client.mjs", prefix + "plugin/remote-v2-admin.mjs", prefix + "plugin/server.mjs",
                prefix + "plugin/panel.js", prefix + "plugin/panel.html", prefix + "bin/BUILD.json",
                prefix + "docs/部署与回退-2.1.md", prefix + "scripts/provision-remote-v2-admin.mjs",
                prefix + "integrations/remote-source/relay_v2.py", prefix + "integrations/remote-source/hospital.py",
                prefix + "integrations/remote-source/院内源码助手-1.2-绿色版.zip",
            ):
                if required not in names:
                    raise AssertionError(f"发布包缺少模块: {required}")
            for rel, digest in manifest["files"].items():
                if sha256_hex(zf.read(rel)) != digest:
                    raise AssertionError(f"manifest 哈希不符: {rel}")
            for banned in ("remote-reader.json", "院内连接.json", ".sib2", ".sib", "node_modules"):
                if banned in {n.split("/")[-1] for n in names} and banned != "node_modules":
                    raise AssertionError(f"发布包含敏感文件 {banned}")
                if banned == "node_modules" and any("node_modules" in n for n in names):
                    raise AssertionError("发布包含 node_modules")

        # Cloud stdlib-only relay & CLI imports + manifest.
        cloud_src = (RS / "relay_v2.py").read_bytes()
        assert_top_level_stdlib(cloud_src, "relay_v2.py")
        assert_top_level_stdlib((RS / "admin_v2.py").read_bytes(), "admin_v2.py")
        if b"cryptography" in cloud_src or b"175.24.204.222" in cloud_src:
            raise AssertionError("relay_v2.py 不应依赖 cryptography 或包含旧硬编码生产地址")
        for v2_name in ("hospital_v2.py", "agent_v2.py", "scope_v2.py", "service_v2.py", "vault_v2.py"):
            if b"175.24.204.222" in (RS / v2_name).read_bytes():
                raise AssertionError(f"{v2_name} 包含硬编码生产 IP（统一预设集中在公开 enroll_v21.DEFAULT_RELAY_BASE_URL / preset-v21.json）")
        enroll_src = (RS / "enroll_v21.py").read_text(encoding="utf-8")
        if 'DEFAULT_RELAY_BASE_URL = "https://175.24.204.222/source-exchange/v2"' not in enroll_src or "/source-exchange/v1" in enroll_src:
            raise AssertionError("enroll_v21.py 必须预设 /source-exchange/v2 云端 HTTPS 地址，且不得默认指向已停用 v1")
        with zipfile.ZipFile(files_a[2]) as zf:
            m = json.loads(zf.read("BUILD-MANIFEST.json"))
            for name, digest in m["files"].items():
                if sha256_hex(zf.read(name)) != digest:
                    raise AssertionError("云端包 manifest 哈希不符")
            if "client_packager_v2.py" in zf.namelist() or "crypto_v2.py" in zf.namelist():
                raise AssertionError("云端包不得包含离线 routeKey 封装模块")

        # Hospital package extract & real smoke via python and packaged .cmd launcher.
        extract_dir = td / "hospital-extracted"
        extract_dir.mkdir()
        with zipfile.ZipFile(files_a[1]) as zf:
            m = json.loads(zf.read("BUILD-MANIFEST.json"))
            for name, digest in m["files"].items():
                if sha256_hex(zf.read(name)) != digest:
                    raise AssertionError("医院包 manifest 哈希不符")
            names = set(zf.namelist())
            if "enroll_v21.py" not in names or "hospital.py" not in names:
                raise AssertionError("统一医院包缺少 enroll_v21.py 或 1.2 hospital.py")
            if {"relay_v2.py", "admin_v2.py", "client_packager_v2.py", "admin.json", "key-escrow.json"} & names:
                raise AssertionError("统一医院包不得包含服务端管理/签发工具或管理配置")
            preset_in_zip = json.loads(zf.read("preset-v21.json"))
            if preset_in_zip != expected_preset or set(preset_in_zip) != PUBLIC_PRESET_KEYS:
                raise AssertionError("preset-v21.json 与构建注入的公开预设不一致或包含非公开字段")
            zf.extractall(extract_dir)
        smoke1 = subprocess.run([sys.executable, "-X", "utf8", "hospital_v2.py", "--smoke"],
                               cwd=extract_dir, capture_output=True, text=True, timeout=40)
        if smoke1.returncode != 0 or '"smoke": "hospital_v2"' not in smoke1.stdout:
            raise AssertionError(f"解包医院 --smoke 失败: {smoke1.stdout}\n{smoke1.stderr}")
        smoke2_note = "skipped non-Windows"
        if os.name == "nt":
            smoke2 = subprocess.run(["cmd.exe", "/c", "院内源码助手2.1-控制台排障.cmd", "--smoke"],
                                    cwd=extract_dir, capture_output=True, text=True, timeout=40)
            if smoke2.returncode != 0 or '"smoke": "hospital_v2"' not in smoke2.stdout:
                raise AssertionError(f"解包 .cmd 启动器冒烟失败: {smoke2.stdout}\n{smoke2.stderr}")
            smoke2_note = "passed"
        results = [{"path": str(out_dir / k), "sha256": v} for k, v in sorted(reproducible.items())]
        print(json.dumps({
            "ok": True, "version": VERSION, "reproducible": True, "hospitalSmoke": "passed",
            "cmdLauncherSmoke": smoke2_note, "artifacts": results,
        }, ensure_ascii=False, indent=2))
    return results


def main():
    parser = argparse.ArgumentParser(description="源码导入助手 2.1 可复现工作树打包（不含本机配置/密钥/私钥）")
    parser.add_argument("--out", default=str(ROOT / "dist"))
    parser.add_argument("--preset-file", default="", help="可选：构建时注入公开 preset-v21.json（仅允许 baseUrl/issuerPublicKey/relayTlsPin 三个公开字段）")
    parser.add_argument("--verify", action="store_true", help="构建并执行二次可复现性、清单、无敏感文件与解包冒烟核对")
    parser.add_argument("--with-exe", action="store_true", help="要求同时用已安装的 PyInstaller 构建医院 EXE（由用户/Codex 独立执行）")
    args = parser.parse_args()
    out_dir = Path(args.out).resolve()
    preset = load_public_preset(args.preset_file or None)
    build_all(out_dir, with_exe=args.with_exe, preset=preset)
    if args.verify:
        verify_build(out_dir, preset=preset)
    else:
        print(json.dumps({"ok": True, "out": str(out_dir), "presetFile": args.preset_file or None}, ensure_ascii=False))


if __name__ == "__main__":
    main()
