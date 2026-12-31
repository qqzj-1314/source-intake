"""Receive only explicitly selected hospital pushes, even if the sender is now offline."""
import json
import os
import re
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

import crypto_v2
import net_v2
from simple_push import MAX_ENVELOPE, digest, unpack_push

VERSION = "2.3.0"

ROUTES = Path.home() / ".source-intake" / "remote-v2" / "routes"
DOWNLOADS = Path.home() / "Documents" / "院端收件"


def _plain_dir(path):
    if path.is_symlink() or getattr(path, "is_junction", lambda: False)() or not path.is_dir():
        raise ValueError("收件目录不可用，请检查本机目录")


def profile_from_file(path):
    row = json.loads(path.read_text(encoding="utf-8-sig"))
    if (row.get("version") != 2 or not crypto_v2.HEX16_RE.fullmatch(row.get("routeId", ""))
            or not crypto_v2.TOKEN_RE.fullmatch(row.get("requesterToken", ""))
            or not crypto_v2.valid_base_url(row["baseUrl"]).startswith("https://")):
        raise ValueError("本机配对信息不完整")
    crypto_v2.decode_key32(row["routeKey"])
    return row


@dataclass(frozen=True, repr=False)
class Delivery:
    profile: dict
    route: dict
    item: dict

    @property
    def title(self):
        return " · ".join(x for x in (
            self.route.get("standardName") or self.route["hospital"], self.route.get("campus", ""),
            self.route["environment"], self.route["namespace"]) if x and x != "-")

    @property
    def path(self):
        return "/tasks/" + self.item["pushId"]

    @property
    def folder(self):
        slug = re.sub(r"[^\w-]+", "-", self.title, flags=re.UNICODE).strip("-")[:52] or "院端"
        stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime(self.item["createdAt"]))
        return f"{stamp}-{slug}-{self.item['pushId'][:12]}"

    def receive(self, downloads=DOWNLOADS):
        status, raw = net_v2.request_bytes(self.profile["baseUrl"], "GET", self.path + "/result",
                                           self.profile["requesterToken"], timeout=45, max_response=MAX_ENVELOPE)
        if status != 200:
            raise ValueError("这批代码已收取或设备状态有变，请刷新收件箱")
        files = unpack_push(self.profile, self.route, self.item, raw)
        destination = self.save(files, downloads)
        return destination, self.confirm()

    def confirm(self):
        try:
            status, ack = net_v2.http_json(self.profile["baseUrl"], "POST", self.path + "/ack",
                                            self.profile["requesterToken"], payload={})
            confirmed = status == 200 and ack.get("status") == "confirmed" and ack.get("taskId") == self.item["pushId"]
        except net_v2.NetError:
            confirmed = False
        return confirmed

    def save(self, files, downloads):
        downloads = Path(downloads)
        downloads.mkdir(parents=True, exist_ok=True)
        _plain_dir(downloads)
        out = downloads / self.folder
        if not out.exists():
            with tempfile.TemporaryDirectory(prefix=".receiving-", dir=downloads) as tmp:
                staging = Path(tmp) / "batch"
                staging.mkdir()
                for name, content in files.items():
                    target = staging.joinpath(*name.split("/"))
                    target.parent.mkdir(exist_ok=True, parents=True)
                    with target.open("xb") as f:
                        f.write(content)
                        f.flush()
                        os.fsync(f.fileno())
                receipt = {"pushId": self.item["pushId"], "deviceId": self.item["deviceId"],
                           "routeId": self.route["routeId"], "source": self.title,
                           "files": [{"name": n, "sha256": digest(b), "size": len(b)} for n,b in files.items()]}
                if self.item.get("taskId"):
                    receipt["taskId"]=self.item["taskId"]
                    receipt["sourceKind"]="remote-pull"
                (staging / "收件记录.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2), encoding="utf-8")
                staging.rename(out)
        # A previous attempt may have completed locally just before the ACK lost its connection.
        _plain_dir(out)
        record = out / "收件记录.json"
        if record.is_symlink() or not record.is_file() or record.stat().st_size > 4 * 1024 * 1024:
            raise ValueError("收件目录已有其他内容，未覆盖")
        previous = json.loads(record.read_text(encoding="utf-8"))
        if previous.get("pushId") != self.item["pushId"] or previous.get("routeId") != self.route["routeId"]:
            raise ValueError("同名目录已有其他收件记录，未覆盖")
        for name, data in files.items():
            target = out
            parts = name.split("/")
            for part in parts[:-1]:
                target = target / part
                _plain_dir(target)
            target = target / parts[-1]
            if (target.is_symlink() or not target.is_file() or target.stat().st_size != len(data)
                    or target.read_bytes() != data):
                raise ValueError("收件目录已有文件发生变化，未覆盖文件")
        return out


def inbox(profile):
    status, reply = net_v2.http_json(profile["baseUrl"], "GET", "/inbox", profile["requesterToken"], timeout=12)
    if status != 200 or reply.get("route", {}).get("routeId") != profile["routeId"]:
        raise ValueError("无法读取收件箱，请检查配对状态")
    deliveries = []
    for item in reply["items"]:
        if not all(crypto_v2.HEX32_RE.fullmatch(item[k]) for k in ("pushId", "deviceId")):
            raise ValueError("推送编号无效")
        deliveries.append(Delivery(profile, reply["route"], item))
    return deliveries


def list_received(routes=ROUTES):
    from concurrent.futures import ThreadPoolExecutor

    def collect(path):
        return inbox(profile_from_file(path))

    paths = list(routes.glob("*.json"))
    rows = []
    failed = 0
    with ThreadPoolExecutor(max_workers=5) as pool:
        futures = [pool.submit(collect, file) for file in paths]
        for task in futures:
            try:
                rows.extend(task.result())
            except (KeyError, TypeError, ValueError, OSError, net_v2.NetError):
                failed += 1
    rows.sort(key=lambda r: r.item["createdAt"], reverse=True)
    return rows, failed, len(paths)
