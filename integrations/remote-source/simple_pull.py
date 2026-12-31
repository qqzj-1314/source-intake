"""Explicit paired-device reads from the workstation. Uses the same v2 protocol as Orca."""
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import json
import os
from pathlib import Path
import secrets
import time

import crypto_v2
import exchange
import net_v2
import scope_v2
import simple_inbox
import simple_push
import vault_v2

POLICY=scope_v2.paired_source_policy()
POLICY_SHA=scope_v2.policy_sha256(POLICY)
LOCAL=Path(os.environ.get("LOCALAPPDATA",Path.home()))/"SourceIntake"/"Inbox"/"requests"
PURPOSE="si-inbox-pending-pull-v1"


def checked_names(names):
    checked=scope_v2.check_request_patterns(POLICY,names)
    result=[s.removeprefix("/") for s in checked]
    simple_push.safe_names(result)
    return result


@dataclass(frozen=True,repr=False)
class Target:
    profile: dict
    route: dict
    device: str
    online: bool

    @property
    def label(self):
        title=simple_inbox.Delivery(self.profile,self.route,{}).title
        return f"{title}  ·  {self.device[-8:]}  ·  " + ("在线" if self.online else "离线")

    @property
    def site(self):
        return tuple(self.route[k] for k in ("routeId","hospital","campus","environment","namespace","policySha256"))


def devices(profile):
    code,data=net_v2.http_json(profile["baseUrl"],"GET","/route",profile["requesterToken"],timeout=12)
    route=data.get("route",{})
    if code!=200 or route.get("routeId")!=profile["routeId"] or route.get("status")!="active":
        raise ValueError("当前医院配对不可用，请刷新。")
    if route.get("policySha256")!=POLICY_SHA:
        return []
    return [Target(profile,route,d["deviceId"],d.get("online") is True) for d in data["devices"]
            if not d.get("disabled",True) and crypto_v2.HEX32_RE.fullmatch(d.get("deviceId",""))]


def available(routes=simple_inbox.ROUTES):
    def load(path):
        return devices(simple_inbox.profile_from_file(path))
    rows={}
    unavailable=0
    with ThreadPoolExecutor(max_workers=5) as pool:
        for future in [pool.submit(load,p) for p in sorted(routes.glob("*.json"))]:
            try:
                for row in future.result():
                    rows[(row.site,row.device)]=row
            except (KeyError,TypeError,ValueError,OSError,net_v2.NetError):
                unavailable+=1
    return sorted(rows.values(),key=lambda row:(not row.online,row.label)),unavailable


def unpack(target,record,meta,raw):
    job=record["taskId"]
    route=target.route["routeId"]
    if (not isinstance(raw,bytes) or simple_push.digest(raw)!=meta.get("resultSha256") or
            len(raw)>simple_push.MAX_ENVELOPE):
        raise ValueError("取回的文件包不完整，请重试。")
    key=crypto_v2.derive_key(crypto_v2.decode_key32(target.profile["routeKey"]),"res")
    data=json.loads(crypto_v2.open_sealed(key,crypto_v2.aad_result(route,target.device,job),raw,
                                          max_len=simple_push.MAX_ENVELOPE).decode("utf-8"))
    if (not isinstance(data,dict) or data.get("version")!=2 or data.get("kind")!="result" or
            data.get("routeId")!=route or data.get("deviceId")!=target.device or data.get("taskId")!=job or
            data.get("namespace")!=target.route["namespace"] or type(data.get("ok")) is not bool or
            not isinstance(data.get("files"),list) or data["ok"]!=(meta["status"]=="succeeded")):
        raise ValueError("取码结果与所选设备或任务不一致。")
    entries=data["files"]
    if not data["ok"]:
        if entries:
            raise ValueError("失败任务包含异常文件。")
        return None
    if not 1<=len(entries)==len(record["names"])<=POLICY["maxFiles"]:
        raise ValueError("返回文件不齐，请核对文件清单。")
    names=[entry["name"] for entry in entries]
    scope_v2.check_expanded_names(POLICY,names)
    simple_push.safe_names(names)
    if {n.removeprefix("/").casefold() for n in names}!={n.casefold() for n in record["names"]}:
        raise ValueError("返回的文件与清单不同，未保存。")
    files={}
    total=0
    for entry in entries:
        value=crypto_v2.unb64(entry["data"],exchange.LIMIT)
        total+=len(value)
        if (not value or total>simple_push.MAX_BYTES or type(entry.get("size")) is not int or
                entry["size"]!=len(value) or simple_push.digest(value)!=entry.get("sha256")):
            raise ValueError("文件未通过完整性检查，请重试。")
        files[entry["name"].removeprefix("/")]=value
    return files


class Pull:
    """Keep one recoverable request per paired device. Retry only the original request."""
    def __init__(self,target,cache=LOCAL):
        self.target=target
        self.route=target.route["routeId"]
        self.base=target.profile["baseUrl"]
        self.token=target.profile["requesterToken"]
        self.file=Path(cache)/(self.route+"-"+target.device+".bin")

    def pending(self):
        if not self.file.exists():
            return None
        data=vault_v2.unpack_credential(self.file.read_bytes(),PURPOSE)
        if (data.get("deviceId")!=self.target.device or tuple(data.get("site",[]))!=self.target.site or
                data.get("baseUrl")!=self.base or not crypto_v2.HEX32_RE.fullmatch(data.get("taskId","")) or
                type(data.get("expiresAt")) is not int or checked_names(data["names"])!=data["names"]):
            raise ValueError("上次请求与当前设备不符，请核对医院和环境。")
        return data

    def _save(self,data):
        vault_v2.atomic_private_write(self.file,vault_v2.pack_credential(data,PURPOSE),restrict=False)

    def _create(self,names):
        t=self.target
        current=[d for d in devices(t.profile) if d.device==t.device and d.site==t.site]
        if len(current)!=1 or not current[0].online:
            raise ValueError("设备未在线，请启动院端服务或打开院端助手后刷新。")
        job=secrets.token_hex(16)
        expires=int(time.time())+900
        plain=exchange.pack({"version":2,"kind":"request","routeId":self.route,"deviceId":t.device,
                             "namespace":t.route["namespace"],"taskId":job,"patterns":names,
                             "expiresAt":expires,"nonce":secrets.token_hex(12)})
        key=crypto_v2.derive_key(crypto_v2.decode_key32(t.profile["routeKey"]),"req")
        raw=crypto_v2.seal(key,crypto_v2.aad_request(self.route,t.device,job),plain)
        data={"site":list(t.site),"deviceId":t.device,"baseUrl":self.base,"names":names,"taskId":job,
              "expiresAt":expires,"cipher":crypto_v2.b64(raw)}
        self._save(data)
        return data

    def _submit(self,record,path):
        raw=crypto_v2.unb64(record["cipher"],512*1024)
        meta={"deviceId":self.target.device,"expiresAt":record["expiresAt"],
              "requestSha256":simple_push.digest(raw)}
        code,reply=net_v2.http_envelope(self.base,path,self.token,meta,raw,method="PUT")
        if code in (400,403,404,409,410,413,429):
            self.file.unlink(missing_ok=True)
            raise ValueError("未能提交，请刷新设备并核对设备状态和系统时间。")
        if (code not in (200,201) or reply.get("taskId")!=record["taskId"] or
                reply.get("expiresAt")!=record["expiresAt"]):
            raise ValueError("提交结果待核对，请点「继续收取」。")
        record.pop("cipher")
        self._save(record)

    def execute(self,names,directory,wait=45):
        try:
            return self._execute(names,directory,wait)
        except net_v2.NetError:
            raise ValueError("连接中断，请恢复网络后继续收取。" if self.file.exists()
                             else "暂时无法连接中转，请稍后再试。") from None
        except (KeyError,TypeError,UnicodeError):
            raise ValueError("返回信息不完整，请刷新后重试。") from None

    def _execute(self,names,directory,wait):
        record=self.pending()
        new=record is None
        if new:
            record=self._create(checked_names(names))
        elif checked_names(names)!=record["names"]:
            raise ValueError("请先收取已提交的清单。")
        job=record["taskId"]
        path="/tasks/"+job
        if new:
            self._submit(record,path)
        end=time.monotonic()+wait
        while True:
            code,info=net_v2.http_json(self.base,"GET",path,self.token,timeout=12)
            if code==404 and "cipher" in record and record["expiresAt"]>time.time():
                self._submit(record,path)
                continue
            if code==404:
                self.file.unlink(missing_ok=True)
                raise ValueError("未找到原任务，请刷新设备后重新拉取。")
            if (code!=200 or info.get("routeId")!=self.route or info.get("deviceId")!=self.target.device or
                    info.get("taskId")!=job or info.get("expiresAt")!=record["expiresAt"]):
                raise ValueError("未能核实任务和目标设备，请继续收取。")
            state=info["status"]
            if state in ("queued","leased"):
                if time.monotonic()>=end:
                    return None
                time.sleep(min(1.25,max(0,end-time.monotonic())))
                continue
            if state in ("expired","cancelled","confirmed"):
                self.file.unlink(missing_ok=True)
                if state=="confirmed":
                    raise ValueError("本批已收取，请打开收件目录查看。")
                raise ValueError("本次远程请求已结束，未收到文件，请重新拉取。")
            if state not in ("succeeded","failed") or not info.get("hasResult"):
                raise ValueError("原任务暂时无法收取，请稍后继续。")
            break
        status,raw=net_v2.request_bytes(self.base,"GET",path+"/result",self.token,timeout=45,
                                       max_response=simple_push.MAX_ENVELOPE)
        if status!=200:
            raise ValueError("结果暂时不可用，请继续收取。")
        files=unpack(self.target,record,info,raw)
        receipt=simple_inbox.Delivery(self.target.profile,self.target.route,
             {"pushId":job,"taskId":job,"deviceId":self.target.device,"createdAt":info["createdAt"]})
        if files is None:
            receipt.confirm()
            self.file.unlink(missing_ok=True)
            raise ValueError("院端读取失败，请核对完整路径、命名空间或院内连接。")
        directory=receipt.save(files,directory)
        confirmed=receipt.confirm()
        if confirmed:
            self.file.unlink(missing_ok=True)
        return directory,confirmed
