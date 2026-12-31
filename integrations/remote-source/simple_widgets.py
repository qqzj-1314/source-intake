"""Compact controls shared by the two Windows tools."""
import sys
from pathlib import Path
import tkinter as tk
from tkinter import ttk

FONT = "Microsoft YaHei UI"
INK, DIM, TEAL, LINE, PAPER, SOFT = "#182e38", "#617581", "#087668", "#dce4e7", "#ffffff", "#f5f8f9"


def theme(root, title, width=800, height=550):
    root.title(title)
    root.configure(bg=PAPER)
    if getattr(sys, "frozen", False):
        icon = Path(sys._MEIPASS) / "simple.ico"
        if icon.is_file():
            root.iconbitmap(default=str(icon))
    root.option_add("*Font", (FONT, 10))
    root.option_add("*TCombobox*Listbox.font", (FONT, 10))
    style = ttk.Style(root)
    style.theme_use("clam")
    style.configure(".", font=(FONT, 10), background=PAPER, foreground=INK, borderwidth=1)
    for kind in ("TCombobox", "TEntry"):
        style.configure(kind, padding=6, foreground=INK, fieldbackground=PAPER, background=PAPER,
                        lightcolor=PAPER, darkcolor=PAPER, arrowcolor=DIM, bordercolor="#ccd9dd")
        style.map(kind, fieldbackground=[("readonly", PAPER), ("disabled", SOFT)],
                  foreground=[("disabled", DIM), ("readonly", INK)],
                  arrowcolor=[("active", TEAL)], bordercolor=[("focus", TEAL), ("active", "#9eb8bc")])
    style.configure("Vertical.TScrollbar", gripcount=0, arrowsize=12, borderwidth=0,
                    background="#d9e2e5", troughcolor=SOFT, arrowcolor=DIM)
    style.configure("Horizontal.TScrollbar", arrowsize=12, borderwidth=0, background="#d9e2e5",
                    troughcolor=SOFT, arrowcolor=DIM)
    for role, bg, fg, border, hover in [
            ("Action", TEAL, PAPER, TEAL, "#056054"),
            ("Soft", "#e8f4f1", "#155c53", "#e8f4f1", "#d7ebe6"),
            ("Link", PAPER, TEAL, PAPER, "#edf7f5")]:
        key = role+".TButton"
        style.configure(key, background=bg, foreground=fg, padding=(6,4) if role=="Link" else (18,10),
                        lightcolor=bg, darkcolor=bg, bordercolor=border, borderwidth=1,
                        focusthickness=1, focuscolor=fg, relief="flat", anchor="center",
                        font=(FONT, 10) if role=="Link" else (FONT, 10, "bold"))
        style.map(key, background=[("disabled", SOFT), ("active", hover)],
                  foreground=[("disabled", "#84999e")], bordercolor=[("disabled", LINE), ("active", hover)],
                  lightcolor=[("disabled", SOFT), ("active", hover)], darkcolor=[("disabled", SOFT), ("active", hover)])
    root.update_idletasks()
    scale = max(1, min(2, root.winfo_fpixels("1i")/96))
    sw, sh = root.winfo_screenwidth(), root.winfo_screenheight()
    w = min(int(width * scale), sw - 28)
    h = min(int(height * scale), sh - 86)
    root.minsize(min(w, int(630*scale)), min(h, int(425*scale)))
    root.geometry(f"{w}x{h}+{max(0,(sw-w)//2)}+{max(0,(sh-h)//2-30)}")


def box(parent, **kw):
    return tk.Frame(parent, bg=PAPER, **kw)


def caption(parent, text, fg=INK, size=10, bold=False, **kw):
    return tk.Label(parent, text=text, font=(FONT,size,"bold" if bold else "normal"),
                    anchor="w", bg=parent.cget("bg"), fg=fg, padx=0, pady=0, **kw)


def btn(parent, text, command, role="Link"):
    return ttk.Button(parent, text=text, width=-1, style=role+".TButton", cursor="hand2", command=command)


def heading(root, title):
    bar = box(root, padx=24, pady=16)
    bar.pack(fill="x")
    mark = tk.Canvas(bar, width=32, height=32, bg=PAPER, highlightthickness=0)
    mark.pack(side="left", padx=(0,10))
    mark.create_rectangle(5,0,27,32,fill=TEAL,outline="")
    mark.create_rectangle(0,5,32,27,fill=TEAL,outline="")
    for x0,y0 in ((0,0),(22,0),(0,22),(22,22)):
        mark.create_oval(x0,y0,x0+10,y0+10,fill=TEAL,outline="")
    for points in ((11,11,6,16,11,21),(21,11,26,16,21,21),(18,8,14,24)):
        mark.create_line(*points,fill=PAPER,width=2,capstyle="round",joinstyle="round")
    caption(bar,title,INK,14,True).pack(side="left")
    tk.Frame(root,bg=LINE,height=1).pack(fill="x")
    return bar


def size_text(n):
    if n < 1024:
        return f"{n} B"
    if n < 1024*1024:
        return f"{n/1024:.1f} KB"
    return f"{n/1024/1024:.1f} MB"
