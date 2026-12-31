"""Bounded, read-only input for the local directory. Never import workbook code or resolve links."""
import ctypes
import io
import json
import os
import posixpath
import re
import stat
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

MIB = 1024 * 1024
REQUIRED = {"ID", "Caption", "SubMenuOf", "LinkUrl"}
COLUMNS = REQUIRED | {"Name", "ValueExpression", "MenuGroup", "JavascriptFunction",
                      "LinkComponent", "ChartBook", "WorkFlow", "ConditionalExpression", "LinkReport"}
BLOCKED = re.compile(r"^(\..*|node_modules|__pycache__|dist|coverage|backups?|snapshots?|credentials?|"
                     r"secrets?|vendor|out|staging|onedrive(?: - .*)?|dropbox|google drive|icloud drive|百度网盘|坚果云)$", re.I)


class Invalid(Exception):
    pass


def ensure(condition, reason="文件格式不受支持，请选择从医院导出的原始 xlsx 菜单。"):
    if not condition:
        raise Invalid(reason)


def ordinary(attr):
    return not (getattr(attr, "st_file_attributes", 0) & (0x400 | 0x1000 | 0x40000 | 0x400000)
                or stat.S_ISLNK(attr.st_mode))


def local(path, folder=False):
    p = Path(path)
    msg = "请选择本机非同步目录下的普通文件或文件夹，不能使用网络盘、根目录或链接。"
    ensure(p.is_absolute() and p.parent != p and not str(p).startswith(("//", "\\\\")), msg)
    if os.name == "nt":
        ensure(re.fullmatch(r"[a-zA-Z]:", p.drive) and ":" not in str(p)[2:], msg)
        fn = ctypes.WinDLL("kernel32").GetDriveTypeW
        fn.argtypes = [ctypes.c_wchar_p]
        ensure(fn(p.anchor) in (2, 3), msg)
    current = Path(p.anchor)
    for part in p.parts[1:]:
        ensure(not BLOCKED.fullmatch(part) and not part.endswith((" ", ".")), msg)
        current /= part
        s = current.lstat()
        ensure(ordinary(s), msg)
    ensure((stat.S_ISDIR(s.st_mode) if folder else stat.S_ISREG(s.st_mode) and s.st_nlink == 1)
           and p.resolve(strict=True) == p, msg)
    return p


def read_menu(p):
    ensure(p.suffix.lower() == ".xlsx")
    with p.open("rb") as fh:
        before = os.fstat(fh.fileno())
        ensure(ordinary(before) and before.st_nlink == 1 and 0 < before.st_size <= 20 * MIB,
               "菜单文件不能超过 20 MiB，不能使用链接。")
        raw = fh.read(20 * MIB + 1)
        after = os.fstat(fh.fileno())
    ensure(before.st_size == len(raw) and before.st_mtime_ns == after.st_mtime_ns and
           os.path.samestat(before, p.lstat()), "菜单读取期间文件发生变化，请重新选择。")
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        files = z.infolist()
        ensure(len(files) <= 512 and sum(item.file_size for item in files) <= 96 * MIB and
               all(item.file_size <= 64 * MIB and not item.flag_bits & 1 for item in files),
               "压缩包过大或含加密内容，请使用普通 xlsx 导出。")
        ensure(len({f.filename.lower() for f in files}) == len(files) and
               not any("vbaproject" in f.filename.lower() for f in files))
        def xml(filename):
            data = z.read(filename)
            ensure(b"\x00" not in data and not re.search(rb"<!\s*(?:DOCTYPE|ENTITY)\b", data, re.I),
                   "不接受带自定义实体的工作簿。")
            return data
        def text(el):
            return "".join(t.text or "" for t in el.iter() if t.tag.split("}")[-1] == "t").strip()
        shared = []
        if "xl/sharedStrings.xml" in z.namelist():
            for _, item in ET.iterparse(io.BytesIO(xml("xl/sharedStrings.xml"))):
                if item.tag.split("}")[-1] == "si":
                    shared.append(text(item))
                    ensure(len(shared) <= 250000)
                    item.clear()
        rels = {r.get("Id"): r.get("Target", "") for r in ET.fromstring(xml("xl/_rels/workbook.xml.rels"))
                if r.get("TargetMode") != "External" and r.get("Type", "").endswith("/worksheet")}
        sheets = ET.fromstring(xml("xl/workbook.xml")).findall(".//{*}sheet")
        ensure(0 < len(sheets) <= 24)
        chosen = None
        for sheet in sheets:
            rid = next((v for k, v in sheet.attrib.items() if k.endswith("}id")), "")
            if rid not in rels or sheet.get("state", "visible") != "visible":
                continue
            target = rels[rid]
            filename = target[1:] if target.startswith("/") else posixpath.join("xl", target)
            ensure(re.fullmatch(r"xl/worksheets/[\w.-]+\.xml", filename))
            header = {}
            data = []
            seen = set()
            index = 0
            for _, row in ET.iterparse(io.BytesIO(xml(filename))):
                if row.tag.split("}")[-1] != "row":
                    continue
                index += 1
                ensure(index <= 50001, "一张菜单表最多支持 50,000 条记录。")
                num = int(row.get("r", index))
                cells = {}
                for cell in row.findall("{*}c"):
                    col = re.sub(r"\d+$", "", cell.get("r", ""))
                    if header and col not in header:
                        continue
                    ensure(re.fullmatch("[A-Z]{1,3}", col) and col not in cells)
                    ensure(cell.find("{*}f") is None, "菜单字段中含公式，请在副本中粘贴为值后重试。")
                    v = cell.findtext("{*}v", default="")
                    kind = cell.get("t", "")
                    if kind == "s":
                        ensure(v.isdigit() and int(v) < len(shared))
                        v = shared[int(v)]
                    elif kind == "inlineStr":
                        v = text(cell)
                    elif kind == "e":
                        raise Invalid("存在 Excel 错误值，请检查导出表。")
                    cells[col] = v.strip()
                row.clear()
                if not header:
                    if not REQUIRED.issubset(cells.values()):
                        if index >= 10:
                            break
                        continue
                    header = {col: key for col, key in cells.items() if key in COLUMNS}
                    ensure(len(header) == len(set(header.values())), "存在重复的菜单列名。")
                    continue
                record = {header[col]: v for col, v in cells.items() if v}
                if not record:
                    continue
                key = record.get("ID", "")
                ensure(key and key not in seen and len(key) <= 120, f"第 {num} 行菜单 ID 为空、过长或重复。")
                seen.add(key)
                ensure(all(len(v) <= 16384 for v in record.values()), f"第 {num} 行菜单字段过长。")
                # Scripts/conditions are evidence of indirection only. Never return their content.
                for col in ("JavascriptFunction", "ConditionalExpression", "LinkReport"):
                    if col in record:
                        record[col] = "1"
                for col in ("LinkComponent", "ChartBook", "WorkFlow"):
                    if col in record and not re.fullmatch(r"[0-9]{1,9}", record[col]):
                        record[col] = "dynamic"
                record["row"] = num
                data.append(record)
            if header and data:
                ensure(chosen is None, "工作簿含多张菜单表，请只保留要导入的一张。")
                chosen = {"sheet": sheet.get("name", "")[:80], "rows": data}
        ensure(chosen is not None, "没有找到含 ID、Caption、SubMenuOf、LinkUrl 的可见菜单表。")
        return chosen


def inventory(root):
    # Do not recurse into unrelated siblings if the user selects a whole checkout.
    entries = {p.name.lower(): p for p in root.iterdir() if ordinary(p.lstat()) and p.is_dir()}
    bases = []
    if "src" in entries:
        sub = {p.name.lower(): p for p in entries["src"].iterdir() if ordinary(p.lstat()) and p.is_dir()}
    else:
        sub = entries
    for name in ("frontend", "backend"):
        if name in sub:
            bases.append(sub[name])
    if "file-center" in entries:
        bases.append(entries["file-center"])
    if not bases and (root.name.lower() in ("frontend", "backend", "file-center") or "csp" in entries):
        bases = [root]
    ensure(bases, "没有识别到项目。请选择含 src/frontend、frontend、backend、file-center 或 csp 的项目根目录。")
    paths = []
    skipped = 0
    total = 0
    visited = 0
    def fail(_):
        raise Invalid("部分源码目录无法读取，请核对所选目录权限。")
    for base in bases:
        for here, dirs, names in os.walk(base, onerror=fail, followlinks=False):
            visited += 1
            ensure(visited <= 12000 and len(Path(here).relative_to(root).parts) <= 30, "源码目录层级或数量过大。")
            dirs[:] = sorted(d for d in dirs if not BLOCKED.fullmatch(d) and ordinary((Path(here)/d).lstat()))
            for name in sorted(names):
                if not re.search(r"\.(csp|cls|js|css|rpx|raq)$", name, re.I):
                    continue
                item = Path(here) / name
                s = item.lstat()
                if not ordinary(s) or not stat.S_ISREG(s.st_mode) or s.st_nlink != 1 or name.startswith("."):
                    skipped += 1
                    continue
                if item.suffix.lower() not in (".raq", ".rpx"):
                    if not 0 < s.st_size <= 4 * MIB:
                        skipped += 1
                        continue
                    total += s.st_size
                paths.append([item.relative_to(root).as_posix(), s.st_size])
                ensure(len(paths) <= 25000 and total <= 1024 * MIB, "本次索引超过 25,000 个文件或 1 GiB 源码上限。")
    ensure(paths, "所选源码目录没有受支持的文件。")
    return {"files": paths, "skipped": skipped}


if __name__ == "__main__":
    try:
        task = sys.argv[1]
        ensure(task in ("menu", "source"))
        target = local(os.environ["INTAKE_DIRECTORY_INPUT"], task == "source")
        result = read_menu(target) if task == "menu" else inventory(target)
        print(json.dumps(result, separators=(",", ":"), ensure_ascii=False))
    except Invalid as err:
        print(json.dumps({"error": str(err)}))
    except (Exception, MemoryError):
        print(json.dumps({"error": "读取失败，请核对导出格式、文件大小和访问权限。"}))
