"""Hospital-enforced v2 source scope policy. Default deny; stdlib only."""
import hashlib
import json
import re

POLICY_VERSION = 1
MAX_FILES_LIMIT = 2000
MAX_BYTES_LIMIT = 16 * 1024 * 1024
MAX_PATTERNS = 500
MAX_NAME_LEN = 360
ALLOWED_EXTS = (".cls", ".csp", ".js", ".css")
WEB_EXTS = (".csp", ".js", ".css")

_PKG_SEG = re.compile(r"^[\w$]+$", re.UNICODE)
_NAME_PART = re.compile(r"^[\w.$@+ -]+$", re.UNICODE)
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")


def _bad(msg):
    raise ValueError(msg)


def _clean_part(part, label):
    if (not isinstance(part, str) or not part or part != part.strip() or part in (".", "..")
            or part.startswith(".") or part.endswith((".", " ")) or len(part) > 240
            or "\\" in part or "/" in part or ":" in part or "%" in part
            or ".." in part or _CONTROL.search(part) or not _NAME_PART.fullmatch(part)):
        _bad(f"{label}包含不安全路径段: {str(part)[:80]}")
    return part


def normalize_web_dir(directory):
    if not isinstance(directory, str) or not directory or directory != directory.strip() or _CONTROL.search(directory):
        _bad("Web 白名单目录格式无效")
    if any(ch in directory for ch in ("\\", ":", "%", "..", "?", "#")):
        _bad("Web 白名单目录包含非法字符: " + directory[:120])
    raw = directory.strip("/")
    if not raw:
        _bad("Web 白名单目录不能是整站根目录，须指定具体目录，例如 /csp/app/")
    parts = raw.split("/")
    for part in parts:
        _clean_part(part, "Web 目录")
    return "/" + "/".join(parts).casefold() + "/"


def _norm_class_name(name):
    if (not isinstance(name, str) or not name or name != name.strip() or len(name) > MAX_NAME_LEN
            or "/" in name or "\\" in name or "%" in name or _CONTROL.search(name) or ".." in name):
        _bad("类名格式无效: " + str(name)[:120])
    if not name.lower().endswith(".cls"):
        _bad("类名必须以 .cls 结尾: " + name[:120])
    stem = name[:-4]
    segs = stem.split(".")
    if not segs or any(not s or s != s.strip() or s.endswith((".", " ")) or len(s) > 200 or not _NAME_PART.fullmatch(s) for s in segs):
        _bad("类名包含非法段: " + name[:120])
    return name


def _norm_package(pkg):
    if not isinstance(pkg, str) or not pkg or pkg != pkg.strip() or len(pkg) > 200 or _CONTROL.search(pkg):
        _bad("类包名无效")
    parts = pkg.split(".")
    if not all(_PKG_SEG.fullmatch(p) for p in parts):
        _bad("类包名须为点分隔标识符: " + pkg[:120])
    return pkg


def paired_source_policy():
    """Distinct, signed profile for the foreground app. Only exact Atelier documents."""
    return {"version": 2, "mode": "paired-exact", "classes": [], "packages": [],
            "webDirs": [], "maxFiles": 40, "maxBytes": MAX_BYTES_LIMIT}


def validate_policy(policy):
    if not isinstance(policy, dict):
        _bad("策略必须是 JSON 对象")
    if policy.get("version") == 2:
        expected = paired_source_policy()
        if policy != expected or any(type(policy[k]) is not type(v) for k, v in expected.items()):
            _bad("不支持此版本的源码范围")
        return expected
    allowed_keys = {"version", "classes", "packages", "webDirs", "maxFiles", "maxBytes"}
    if set(policy) - allowed_keys:
        _bad("策略包含未知字段: " + ", ".join(sorted(set(policy) - allowed_keys)))
    if policy.get("version", 1) != 1:
        _bad("仅支持 version=1 的策略")
    classes = policy.get("classes", [])
    packages = policy.get("packages", [])
    web_dirs = policy.get("webDirs", [])
    for label, value in (("classes", classes), ("packages", packages), ("webDirs", web_dirs)):
        if not isinstance(value, list) or len(value) > 2000 or not all(isinstance(v, str) for v in value):
            _bad(f"{label} 须为字符串数组且不超过 2000 项")
    norm_classes = sorted({_norm_class_name(c).casefold(): c for c in classes}.values(), key=str.casefold)
    norm_pkgs = sorted({_norm_package(p).casefold(): p for p in packages}.values(), key=str.casefold)
    norm_dirs = sorted({normalize_web_dir(d) for d in web_dirs})
    max_files = policy.get("maxFiles", 500)
    max_bytes = policy.get("maxBytes", MAX_BYTES_LIMIT)
    if type(max_files) is not int or not 1 <= max_files <= MAX_FILES_LIMIT:
        _bad(f"maxFiles 须为 1 至 {MAX_FILES_LIMIT} 的整数")
    if type(max_bytes) is not int or not 1 <= max_bytes <= MAX_BYTES_LIMIT:
        _bad(f"maxBytes 须为 1 至 {MAX_BYTES_LIMIT} 的整数")
    return {
        "version": POLICY_VERSION,
        "classes": norm_classes,
        "packages": norm_pkgs,
        "webDirs": norm_dirs,
        "maxFiles": max_files,
        "maxBytes": max_bytes,
    }


def policy_sha256(policy):
    canonical = json.dumps(validate_policy(policy), ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def _check_name(p, name):
    if not isinstance(name, str) or not name or len(name) > MAX_NAME_LEN or _CONTROL.search(name):
        _bad("文件名或类名为空或超长")
    if p["version"] == 2 and name.startswith("//"):
        _bad("请使用文档相对路径")
    clean = name.lstrip("/")
    if (not clean or "\\" in clean or ":" in clean or "%" in clean or "?" in clean or "#" in clean or ".." in clean):
        _bad("路径包含绕过风险字符: " + name[:120])
    parts = clean.split("/")
    for part in parts:
        if not part or part.startswith(".") or part.endswith((".", " ")) or len(part) > 240:
            _bad("路径段不合法: " + name[:120])
        _clean_part(part, "源码路径")
    lower = clean.casefold()
    if lower.endswith(".cls"):
        if len(parts) != 1:
            _bad("类名不能带目录路径: " + name[:120])
        _norm_class_name(clean)
        if p["version"] == 2:
            return name
        cls_key = clean.casefold()
        if cls_key in {c.casefold() for c in p["classes"]}:
            return name
        stem_key = cls_key[:-4]
        for pkg in p["packages"]:
            if stem_key.startswith(pkg.casefold() + "."):
                return name
        _bad("类不在已获批精确类或类包白名单内（默认拒绝）: " + clean[:120])
    if not lower.endswith(WEB_EXTS):
        _bad("仅允许 .cls/.csp/.js/.css，拒绝数据、凭据、脚本或命令文件: " + name[:120])
    if "/" not in clean:
        _bad("Web 文件必须位于获批 Web 目录内: " + clean[:120])
    if p["version"] == 2:
        return name
    dir_norm = "/" + clean.rsplit("/", 1)[0].casefold() + "/"
    if not any(dir_norm.startswith(wdir) for wdir in p["webDirs"]):
        _bad("Web 路径不在获批目录白名单内（默认拒绝）: " + name[:120])
    return name


def check_name_allowed(policy, name):
    return _check_name(validate_policy(policy), name)


def check_request_patterns(policy, patterns):
    p = validate_policy(policy)
    if not isinstance(patterns, list) or not patterns or len(patterns) > MAX_PATTERNS:
        _bad(f"源码清单须为 1 至 {MAX_PATTERNS} 行")
    if p["version"] == 2 and len(patterns) > p["maxFiles"]:
        _bad("请分批提交精确源码清单")
    seen = set()
    out = []
    for raw in patterns:
        if not isinstance(raw, str) or not raw or raw != raw.strip() or len(raw) > MAX_NAME_LEN or _CONTROL.search(raw):
            _bad("清单包含空白或非法字符行")
        if any(ch in raw for ch in ("\\", ":", "%", "?", "#")) or ".." in raw or "*" in raw[:-1]:
            _bad("清单包含路径绕过或通配符位置错误: " + raw[:120])
        if raw.endswith("*"):
            if p["version"] == 2:
                _bad("Orca 自动取码仅接受精确文件名")
            body = raw.lstrip("/")[:-1]
            if not body or "/" not in body or raw.count("*") != 1:
                _bad("星号仅允许放在获批 Web 目录内的文件名前缀末尾: " + raw[:120])
            dir_part, _, file_prefix = body.rpartition("/")
            if not file_prefix or file_prefix.startswith(".") or file_prefix.endswith((".", " ")):
                _bad("Web 前缀文件名不合法: " + raw[:120])
            _clean_part(file_prefix, "Web 前缀")
            for seg in dir_part.split("/"):
                _clean_part(seg, "Web 目录")
            dir_norm = "/" + dir_part.casefold() + "/"
            if not any(dir_norm.startswith(wdir) for wdir in p["webDirs"]):
                _bad("Web 前缀所在目录超出白名单边界（默认拒绝）: " + raw[:120])
        else:
            _check_name(p, raw)
        key = raw.lstrip("/").casefold()
        if key not in seen:
            seen.add(key)
            out.append(raw)
    return out


def check_expanded_names(policy, names):
    p = validate_policy(policy)
    if not isinstance(names, list) or not names:
        _bad("未展开到任何源码，拒绝继续")
    if len(names) > p["maxFiles"]:
        _bad(f"展开文件数 {len(names)} 超过院内策略上限 {p['maxFiles']}")
    seen = set()
    for name in names:
        _check_name(p, name)
        key = name.lstrip("/").casefold()
        if key in seen:
            _bad("展开结果存在重复路径: " + str(name)[:120])
        seen.add(key)
    return list(names)
