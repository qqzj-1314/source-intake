"""Snapshot delivery through the paired v2 relay. No cloud-side filenames."""
import hashlib
import json
import re
import secrets
import time
from dataclasses import dataclass

import crypto_v2
import exchange
import net_v2

MAX_BYTES = 16 * 1024 * 1024
MAX_ENVELOPE = 23 * 1024 * 1024
MAX_FILES = 2000
_RESERVED = re.compile(r"^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?:\.|$)", re.I)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def _binding(route_id, device_id, push_id):
    if (not isinstance(route_id, str) or not crypto_v2.HEX16_RE.fullmatch(route_id)
            or any(not isinstance(i, str) or not crypto_v2.HEX32_RE.fullmatch(i) for i in (device_id, push_id))):
        raise ValueError("未识别此批次的设备信息")
    return f"si-v2/push/{route_id}/{device_id}/{push_id}"


def safe_names(names):
    if not 1 <= len(names) <= MAX_FILES or not all(isinstance(s, str) for s in names):
        raise ValueError("请检查要发送的文件清单")
    exchange.check_names(names)
    paths = set()
    for name in names:
        parts = name.removeprefix("/").split("/")
        if any(s != s.strip() or not s or ".." in s or _RESERVED.match(s) for s in parts):
            raise ValueError("请填写完整的 Web 文档路径或类名")
        paths.add(tuple(s.casefold() for s in parts))
    if any(parts[:i] in paths for parts in paths for i in range(1, len(parts))):
        raise ValueError("同一条路径不能同时作为文件和目录")


@dataclass(frozen=True)
class Snapshot:
    meta: dict
    cipher: bytes
    route: str


def prepare_push(env, files):
    safe_names(list(files))
    if any(not isinstance(data, bytes) or not 0 < len(data) <= exchange.LIMIT for data in files.values()):
        raise ValueError("有文件为空或大于 4 MiB")
    size = sum(map(len, files.values()))
    if size > MAX_BYTES:
        raise ValueError("本批超过 16 MiB，请分批发送")
    push = secrets.token_hex(16)
    route, device = env["routeId"], env["deviceId"]
    aad = _binding(route, device, push)
    entries = [{"name": name, "sha256": digest(data), "data": crypto_v2.b64(data)} for name, data in files.items()]
    raw = exchange.pack({"kind": "source-push", "version": 1, "namespace": env["namespace"],
                         "policySha256": env["policySha256"], "files": entries})
    if len(raw) + 28 > MAX_ENVELOPE:
        raise ValueError("本批文件及文件名过长，请分批发送")
    key = crypto_v2.derive_key(crypto_v2.decode_key32(env["routeKey"]), "res")
    cipher = crypto_v2.seal(key, aad, raw)
    return Snapshot({"deviceId": device, "pushId": push, "resultSha256": digest(cipher),
                     "fileCount": len(files), "totalBytes": size}, cipher, route)


def publish(env, snapshot):
    meta = snapshot.meta
    if env["deviceId"] != meta["deviceId"] or snapshot.route != env["routeId"]:
        raise ValueError("已更换连接，请重新拉取")
    for attempt in range(2):
        try:
            status, reply = net_v2.http_envelope(
                env["baseUrl"], "/agent/push", env["agentToken"], meta, snapshot.cipher, timeout=45,
                tls_pin=env.get("relayTlsPin", ""), tls_url=env.get("relayTlsUrl", ""))
            if status < 500 or attempt:
                break
        except net_v2.NetError:
            if attempt:
                raise
        time.sleep(.4)
    if (status != 200 or reply.get("ok") is not True or reply.get("pushId") != meta["pushId"]
            or reply.get("status") not in ("succeeded", "confirmed")):
        raise ValueError({403: "这台设备已停用，请检查配对状态", 404: "中转服务尚未支持单独推送",
                          409: "无法投递到对应的收件箱，请核对配对", 410: "本次推送已到期，请重新拉取",
                          413: "文件过大，请分批发送", 429: "收件箱已满，请先收件"}.get(
                              status, "未确认上传成功，可点推送云端重试"))
    return reply


def unpack_push(profile, route, item, cipher):
    if (route["routeId"] != profile["routeId"] or not isinstance(cipher, bytes)
            or not 28 < len(cipher) <= MAX_ENVELOPE or digest(cipher) != item["resultSha256"]):
        raise ValueError("这批代码不完整或来源不同")
    aad = _binding(route["routeId"], item["deviceId"], item["pushId"])
    key = crypto_v2.derive_key(crypto_v2.decode_key32(profile["routeKey"]), "res")
    raw = crypto_v2.open_sealed(key, aad, cipher, max_len=MAX_ENVELOPE)
    data = json.loads(raw.decode("utf-8"))
    if (not isinstance(data, dict) or data.get("kind") != "source-push" or data.get("version") != 1
            or data.get("namespace") != route["namespace"] or data.get("policySha256") != route["policySha256"]
            or not isinstance(data.get("files"), list) or len(data["files"]) != item["fileCount"]):
        raise ValueError("收件内容与发送环境不符")
    entries = data["files"]
    safe_names([entry.get("name") for entry in entries])
    files = {}
    for entry in entries:
        content = crypto_v2.unb64(entry["data"], exchange.LIMIT)
        if not content or digest(content) != entry["sha256"]:
            raise ValueError("文件不完整")
        files[entry["name"].lstrip("/")] = content
    if not 0 < sum(map(len, files.values())) == item["totalBytes"] <= MAX_BYTES:
        raise ValueError("文件大小不符")
    return files
