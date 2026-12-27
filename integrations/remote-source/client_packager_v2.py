"""Offline admin workstation packager: wraps routeKey + server-issued tokens into local plugin profiles / .sib2 pairing bundles.

NEVER accepts --db, NEVER opens SQLite or cloud API. Keeps routeKey strictly on the offline admin workstation / hospital DPAPI.
"""
import argparse
import getpass
import json
import os
import secrets
import subprocess
import sys
from pathlib import Path

import crypto_v2
from scope_v2 import validate_policy, policy_sha256 as policy_digest
from vault_v2 import restrict_acl

ROUTE_ID_RE = crypto_v2.HEX16_RE
TOKEN_RE = crypto_v2.TOKEN_RE


def read_json_file(path):
    obj = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    if not isinstance(obj, dict):
        raise ValueError(f"JSON 文件不是对象: {path}")
    return obj


def write_private(path, data, force=False):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and not force:
        raise ValueError(f"目标文件已存在，拒绝覆盖（如需覆盖显式加 --force）: {path}")
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise
    restrict_acl(tmp)
    os.replace(tmp, path)
    restrict_acl(path)


def load_escrow(path):
    p = Path(path)
    if not p.exists():
        return {"version": 1, "keys": {}}
    obj = read_json_file(p)
    if obj.get("version") != 1 or not isinstance(obj.get("keys"), dict):
        raise ValueError("本地密钥托管文件格式无效")
    return obj


def save_escrow(path, obj):
    write_private(path, json.dumps(obj, ensure_ascii=False, sort_keys=True, indent=2).encode("utf-8"), force=True)


def get_route_key(escrow_path, route_id):
    if not ROUTE_ID_RE.fullmatch(route_id or ""):
        raise ValueError("routeId 须为 16 位小写十六进制")
    escrow = load_escrow(escrow_path)
    value = escrow["keys"].get(route_id)
    if not value:
        raise ValueError(f"离线密钥托管文件中尚无路由 {route_id} 的 routeKey，请先运行 create-key")
    crypto_v2.decode_key32(value)
    return value


def resolve_pin(args):
    pin = args.pin
    if not pin and args.pin_env:
        pin = os.environ.get(args.pin_env)
    if not pin:
        pin = getpass.getpass("配对包解锁口令（线下单独告知院内）: ")
    if not isinstance(pin, str) or len(pin) < 6:
        raise ValueError("配对口令长度至少 6 字符")
    return pin


def build_parser():
    p = argparse.ArgumentParser(description="离线客户端密钥与配对封装工具（不访问云端、不接受 --db、不同步数据库）")
    sub = p.add_subparsers(dest="command", required=True)

    p1 = sub.add_parser("create-key", help="离线生成指定 routeId 的路由密钥并仅保存在本地密钥托管文件")
    p1.add_argument("--key-escrow", required=True)
    p1.add_argument("--route-id", required=True)

    p2 = sub.add_parser("wrap-requester", help="离线封装插件请求端路由配置 JSON（服务端令牌 + 本地 routeKey）")
    p2.add_argument("--key-escrow", required=True)
    p2.add_argument("--out", required=True)
    p2.add_argument("--server-json", default="", help="服务端 create-route 或 add-requester 输出 JSON 文件（含 routeId/requesterToken）")
    p2.add_argument("--route-id", default="")
    p2.add_argument("--requester-token", default="")
    p2.add_argument("--base-url", required=True)
    p2.add_argument("--label", default="")
    p2.add_argument("--force", action="store_true")

    p3 = sub.add_parser("wrap-pairing", help="离线封装一次性 PIN 加密的 .sib2 医院配对包（不访问数据库）")
    p3.add_argument("--key-escrow", required=True)
    p3.add_argument("--out", required=True)
    p3.add_argument("--route-json", default="", help="服务端 create-route 输出 JSON 文件（含 routeId/hospital/campus/environment/namespace）")
    p3.add_argument("--ticket-json", default="", help="服务端 issue-pairing 输出 JSON 文件（含 pairingToken/policySha256）")
    p3.add_argument("--route-id", default="")
    p3.add_argument("--pairing-token", default="")
    p3.add_argument("--hospital", default="")
    p3.add_argument("--campus", default="")
    p3.add_argument("--environment", default="")
    p3.add_argument("--namespace", default="")
    p3.add_argument("--base-url", required=True)
    p3.add_argument("--policy", required=True)
    p3.add_argument("--relay-tls-pin", default="")
    p3.add_argument("--pin", default="")
    p3.add_argument("--pin-env", default="")
    p3.add_argument("--force", action="store_true")
    return p


def run_packager(argv=None):
    args = build_parser().parse_args(argv)
    if args.command == "create-key":
        if not ROUTE_ID_RE.fullmatch(args.route_id):
            raise ValueError("routeId 须为 16 位小写十六进制")
        escrow = load_escrow(args.key_escrow)
        created = args.route_id not in escrow["keys"]
        if created:
            escrow["keys"][args.route_id] = crypto_v2.b64(secrets.token_bytes(32))
            save_escrow(args.key_escrow, escrow)
        else:
            get_route_key(args.key_escrow, args.route_id)
        return {"ok": True, "routeId": args.route_id, "created": created, "keyEscrow": str(args.key_escrow),
                "note": "routeKey 只保存在上述离线文件，未打印。"}

    if args.command == "wrap-requester":
        srv = read_json_file(args.server_json) if args.server_json else {}
        route_id = args.route_id or srv.get("routeId", "")
        token = args.requester_token or srv.get("requesterToken", "")
        if not isinstance(token, str) or not TOKEN_RE.fullmatch(token):
            raise ValueError("requesterToken 格式无效")
        route_key = get_route_key(args.key_escrow, route_id)
        base_url = crypto_v2.valid_base_url(args.base_url)
        label = args.label or srv.get("requesterLabel", "") or route_id
        profile = {
            "version": 2, "baseUrl": base_url, "routeId": route_id,
            "requesterToken": token, "routeKey": route_key, "label": label,
        }
        write_private(args.out, json.dumps(profile, ensure_ascii=False, indent=2).encode("utf-8"), force=args.force)
        return {"ok": True, "out": str(args.out), "routeId": route_id}

    if args.command == "wrap-pairing":
        route_meta = read_json_file(args.route_json) if args.route_json else {}
        ticket = read_json_file(args.ticket_json) if args.ticket_json else {}
        route_id = args.route_id or ticket.get("routeId") or route_meta.get("routeId", "")
        pairing_token = args.pairing_token or ticket.get("pairingToken", "")
        if not isinstance(pairing_token, str) or not TOKEN_RE.fullmatch(pairing_token):
            raise ValueError("pairingToken 格式无效")
        route_key = get_route_key(args.key_escrow, route_id)
        policy = validate_policy(read_json_file(args.policy))
        digest = policy_digest(policy)
        if ticket.get("policySha256") and ticket["policySha256"] != digest:
            raise ValueError("本地策略指纹与服务端配对票据 policySha256 不一致")
        hospital = args.hospital or route_meta.get("hospital", "")
        campus = args.campus or route_meta.get("campus", "")
        environment = args.environment or route_meta.get("environment", "")
        namespace = args.namespace or route_meta.get("namespace", "")
        for field_name, value in (("hospital", hospital), ("campus", campus), ("environment", environment), ("namespace", namespace)):
            if not isinstance(value, str) or not value.strip() or value != value.strip() or len(value) > 100:
                raise ValueError(f"配对包必须包含院方确认的非空 {field_name}（与 routeId 路由严格对应）")
        base_url = crypto_v2.valid_base_url(args.base_url)
        pin = resolve_pin(args)
        payload = {
            "routeId": route_id, "pairingToken": pairing_token, "routeKey": route_key,
            "baseUrl": base_url, "hospital": hospital, "campus": campus, "environment": environment,
            "namespace": namespace, "policySha256": digest, "policy": policy,
            "relayTlsPin": (args.relay_tls_pin or "").upper(),
        }
        bundle = crypto_v2.pack_pairing(payload, pin)
        write_private(args.out, bundle, force=args.force)
        return {"ok": True, "out": str(args.out), "routeId": route_id, "policySha256": digest,
                "note": "离线生成 .sib2；解锁口令请通过独立渠道告知院内。"}
    raise ValueError("未知命令")


def main():
    try:
        print(json.dumps(run_packager(), ensure_ascii=False, indent=2))
    except Exception as exc:
        print(f"client_packager_v2 失败: {str(exc)[:300]}", file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
