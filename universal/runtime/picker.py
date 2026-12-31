"""Windows native multi-file picker, launched with pythonw. No document contents are read."""
import ctypes as c
from ctypes import wintypes as w
import json
import os
import sys
import threading

def guard(owner):
    api = c.WinDLL("kernel32", use_last_error=True)
    api.OpenProcess.argtypes = [w.DWORD, w.BOOL, w.DWORD]
    api.OpenProcess.restype = w.HANDLE
    h = api.OpenProcess(0x00100000, False, owner)
    if h:
        api.WaitForSingleObject.argtypes = [w.HANDLE, w.DWORD]
        if api.WaitForSingleObject(h, 111000) in (0, 258):
            os._exit(1)

class OpenFileName(c.Structure):
    _fields_ = [
        ("size",w.DWORD), ("owner",w.HWND), ("instance",w.HINSTANCE),
        ("filter",w.LPCWSTR), ("custom",w.LPWSTR), ("max_custom",w.DWORD),
        ("filter_index",w.DWORD), ("file",w.LPWSTR), ("max_file",w.DWORD),
        ("file_title",w.LPWSTR), ("max_title",w.DWORD), ("initial",w.LPCWSTR),
        ("title",w.LPCWSTR), ("flags",w.DWORD), ("offset",w.WORD), ("extension",w.WORD),
        ("default_ext",w.LPCWSTR), ("data",w.LPARAM), ("hook",c.c_void_p),
        ("template",w.LPCWSTR), ("reserved",c.c_void_p), ("reserved_num",w.DWORD),
        ("extended",w.DWORD)
    ]

def select():
    dll=c.WinDLL("comdlg32", use_last_error=True)
    dll.GetOpenFileNameW.argtypes = [c.POINTER(OpenFileName)]
    dll.GetOpenFileNameW.restype = w.BOOL
    buf=c.create_unicode_buffer(65536)
    request=OpenFileName()
    request.size=c.sizeof(request)
    request.filter="所有文件\0*.*\0源码\0*.js;*.csp;*.cls;*.css\0文档\0*.txt;*.docx;*.xlsx;*.pdf;*.md\0\0"
    request.filter_index=1
    request.file=c.cast(buf,w.LPWSTR)
    request.max_file=len(buf)
    request.initial=os.getenv("INTAKE_INITIAL") or None
    request.title="选择本地文件，可多选"
    # Explorer, multi-select, existing paths/files, no shortcut resolution, no MRU or CWD change.
    request.flags=0x80000|0x200|0x800|0x1000|0x100000|0x2000000|0x8|0x4
    if not dll.GetOpenFileNameW(c.byref(request)):
        if dll.CommDlgExtendedError(): raise RuntimeError("Windows file picker failed")
        return []
    parts=buf[:].split("\0\0",1)[0].split("\0")
    if len(parts)==1: return parts
    return [os.path.join(parts[0],name) for name in parts[1:]]

def folder():
    from tkinter import Tk, filedialog
    window = Tk()
    window.withdraw()
    try:
        name = filedialog.askdirectory(parent=window, title="选择源码根目录或模块目录（含 src、frontend、backend 或 csp）", mustexist=True)
        return [os.path.normpath(name)] if name else []
    finally:
        window.destroy()

if __name__ == '__main__':
    threading.Thread(target=guard,args=(os.getppid(),),daemon=True).start()
    print(json.dumps(folder() if sys.argv[1:] == ['--folder'] else select(),ensure_ascii=True),flush=True)
