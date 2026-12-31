"""Saved 2.2 connections and read-only 1.2 / 2.1 profile discovery."""
import hashlib
import json
import os
import re
import sys
from pathlib import Path

import exchange
import vault
import vault_v2

HOME = Path(sys.executable if getattr(sys, "frozen", False) else __file__).resolve().parent
LOCAL = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "SourceIntake"
FIELDS = ("project", "environment", "url", "namespace", "user", "campus")
LABELS = ("医院项目", "环境名称", "Web 地址", "命名空间", "账号", "院区")


def normalized(data):
    result = {k: v.strip() if isinstance(v, str) else "" for k in FIELDS for v in [data.get(k)]}
    # The Orca gateway represents an unspecified campus as "-". 1.2
    # never recorded one. A made-up value would hide an otherwise valid device.
    result["campus"] = result["campus"] or "-"
    if (result["url"] and data.get("tls_url") == result["url"]
            and isinstance(data.get("tls_pin"), str) and re.fullmatch("[0-9A-Fa-f]{64}", data["tls_pin"])):
        result.update(tls_pin=data["tls_pin"].upper(), tls_url=result["url"])
    return result


def validate(data):
    cfg = normalized(data)
    for k, label in zip(FIELDS, LABELS):
        if not cfg[k]:
            raise ValueError("请填写" + label)
        if not cfg[k].isprintable() or (k != "url" and len(cfg[k]) > 100):
            raise ValueError("请检查" + label)
    u = exchange._endpoint(cfg["url"])
    if not (u.scheme == "https" or (u.scheme == "http" and u.hostname in ("127.0.0.1", "::1", "localhost"))):
        raise ValueError("请使用完整 HTTPS Web 地址")
    if not re.fullmatch(r"[\w%_-]{1,100}", cfg["namespace"]):
        raise ValueError("请检查命名空间")
    return cfg


def checked_binding(url, pin):
    if (not isinstance(url, str) or exchange._endpoint(url).scheme != "https"
            or not isinstance(pin, str) or not re.fullmatch("[0-9A-Fa-f]{64}", pin)):
        raise ValueError("请检查院内 Web 地址与证书指纹。")
    return url, pin.upper()


def with_binding(cfg, binding):
    """Apply the operator's verified certificate solely to the exact Atelier URL."""
    if not binding:
        return cfg
    url, pin = checked_binding(*binding)
    if cfg.get("url") != url:
        raise ValueError("院内 Web 地址已改变，请重新核对证书。")
    return {**cfg, "tls_url": url, "tls_pin": pin}


def key_for(cfg):
    return hashlib.sha256(exchange.pack(sorted(normalized(cfg).items()))).hexdigest()


def label(cfg):
    return " / ".join(x for x in (cfg["project"], cfg["campus"] if cfg["campus"] not in ("本院", "-", cfg["project"]) else "",
                                  cfg["environment"], cfg["namespace"]) if x)


def _load(path):
    try:
        if path.stat().st_size <= 2 * 1024 * 1024:
            data = json.loads(path.read_text(encoding="utf-8-sig"))
            if isinstance(data, dict):
                return data
    except (OSError, ValueError, RecursionError):
        pass
    return {}


class Book:
    """Only profiles actively used here are written. Never change an older app's files."""
    def __init__(self, home=HOME, local=LOCAL):
        self.root = Path(local) / "HospitalSimple"
        self.file = self.root / "connections.bin"
        self.templates = {}
        self.connections = {}
        self.saved = {}
        self.bindings = {}
        self.legacy = set()
        self.current = ""
        self.problem = ""
        self.read_legacy(Path(home))
        form = _load(Path(local) / "HospitalV2" / "form.json")
        self.add(form)
        if self.file.exists():
            try:
                settings = vault_v2.unpack_credential(self.file.read_bytes(), "si-simple-connections")
                bindings = settings.get("bindings", {})
                if not isinstance(bindings, dict):
                    raise ValueError("Invalid certificate store")
                self.bindings = dict(checked_binding(url, pin) for url, pin in bindings.items())
                for row in settings.get("projects", []):
                    cfg = validate(row["profile"])
                    key = self.add(cfg)
                    self.saved[key] = dict(row)
                self.current = settings.get("current", "")
            except (OSError, ValueError, KeyError, TypeError):
                self.problem = "当前 Windows 用户无法读取上次的连接，请切回原用户。"
        if self.current not in self.connections:
            self.current = next(iter(self.connections), "")

    def add(self, cfg):
        if not isinstance(cfg, dict):
            return ""
        item = normalized(cfg)
        if not item["url"] or not item["project"]:
            return ""
        key = key_for(item)
        self.connections[key] = item
        return key

    def read_legacy(self, home):
        for cfg in _load(home / "院内连接.json").values():
            key = self.add(cfg)
            if key:
                self.legacy.add(key)
                if isinstance(cfg.get("names"), str):
                    self.templates[key] = cfg["names"]
        self.old_templates = {n: v for n, v in _load(home / "导出模板.json").items()
                              if isinstance(n, str) and isinstance(v, str) and v.strip()}

    def for_action(self, cfg):
        """Resolve an existing local binding when only the display labels differ.

        An unpinned or newly observed network certificate is never a source of
        trust. The 1.2 receipt is Windows-user protected and scoped to the URL,
        user, project, environment and exact certificate via vault.account().
        Keep existing device identities and their TLS mode stable.
        """
        cfg = validate(cfg)
        url = cfg["url"]
        if (not url.startswith("https://") or url in self.bindings or cfg.get("tls_pin") or self.auto(cfg)
                or (self.state(cfg) / "pending-enrollment.bin").is_file()):
            return cfg

        pins = set()
        for key, old in self.connections.items():
            if (old.get("tls_url") != url or old["url"] != url or not old.get("tls_pin")
                    or old["user"] != cfg["user"] or old["namespace"] != cfg["namespace"]):
                continue
            if key in self.saved:
                # Book entries already came from this user's encrypted store.
                pins.add(old["tls_pin"])
            elif key in self.legacy:
                try:
                    # Authenticate the old record. Do not adopt its password.
                    if vault.read(vault.account(old)):
                        pins.add(old["tls_pin"])
                except (OSError, ValueError):
                    continue
        if len(pins) > 1:
            raise ValueError("院内 Web 有多份不同的证书绑定，请选择原来用过的项目。")
        if not pins:
            return cfg
        return {**cfg, "tls_url": url, "tls_pin": pins.pop()}

    def project_keys(self):
        # Keep the original form untouched on disk. Hide its duplicate once
        # the very same project has a saved, pinned copy with its own key.
        originals = {key_for({field: cfg[field] for field in FIELDS})
                     for k, cfg in self.connections.items()
                     if k in self.saved and cfg.get("tls_pin")}
        return [k for k, cfg in self.connections.items()
                if k == self.current or k not in originals or self.auto(cfg)]

    def lists(self, cfg):
        key = key_for(cfg)
        recent = self.saved.get(key, {}).get("names") or self.templates.get(key, "")
        if not recent and cfg.get("tls_pin"):
            original = key_for({field: cfg.get(field, "") for field in FIELDS})
            recent = self.saved.get(original, {}).get("names") or self.templates.get(original, "")
        return {**self.old_templates, **({"上次清单": recent} if recent else {})}

    def has_password(self, cfg):
        return bool(self.saved.get(key_for(cfg), {}).get("password") or (vault.DIR / vault.account(cfg)).is_file())

    def password(self, cfg, typed=""):
        if typed:
            return typed
        value = self.saved.get(key_for(cfg), {}).get("password")
        if value:
            return value
        try:
            # Call 1.2's own per-Windows-user lookup only for this exact saved identity.
            if key_for(cfg) in self.connections:
                return vault.studio(cfg)
        except (ValueError, OSError, UnicodeError):
            pass
        return ""

    def state(self, cfg):
        return self.root / "connections" / key_for(cfg)

    def binding(self, url):
        return (url, self.bindings[url]) if url in self.bindings else None

    def _save(self, current, projects, bindings):
        if self.problem:
            raise ValueError(self.problem)
        settings = {"current":current, "projects":list(projects.values()), "bindings":bindings}
        raw = vault_v2.pack_credential(settings, "si-simple-connections")
        vault_v2.atomic_private_write(self.file, raw, restrict=False)

    def confirm_certificate(self, url, pin):
        # Store only the explicit choice, independent of password, login,
        # project display name, pairing key or pending enrollment.
        url, pin = checked_binding(url, pin)
        updated = {**self.bindings, url: pin}
        self._save(self.current, self.saved, updated)
        self.bindings = updated

    def remember(self, cfg, password, names=None, online=None):
        if self.problem:
            raise ValueError(self.problem)
        cfg = validate(cfg)
        key = key_for(cfg)
        row = {**self.saved.get(key, {}), "profile": cfg, "password": password}
        if names is not None:
            row["names"] = names
        if online is not None:
            row["online"] = bool(online)
        merged = {**self.saved, key: row}
        self._save(key, merged, self.bindings)
        self.saved = merged
        self.current = self.add(cfg)

    def auto(self, cfg):
        return bool(self.saved.get(key_for(cfg), {}).get("online"))
