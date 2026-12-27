"""Server-side v2 management CLI (stdlib + SQLite only). Issues tokens/policy hashes ONLY; never touches routeKey or .sib2 packing.

Run on the cloud host against its local SQLite DB. Output contains plaintext requester/pairing tokens ONCE for the admin to
capture over the admin session and pass to the offline client_packager_v2.py. Never sync a live SQLite file off the server.
"""
import argparse
import json
import os
import sys

import relay_v2
from scope_v2 import validate_policy, policy_sha256 as policy_digest


def resolve_policy_digest(args):
    if getattr(args, "policy_sha256", ""):
        digest = args.policy_sha256.lower()
        if len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
            raise ValueError("--policy-sha256 须为 64 位十六进制")
        return digest
    if getattr(args, "policy", ""):
        from pathlib import Path
        policy = validate_policy(json.loads(Path(args.policy).read_text(encoding="utf-8")))
        return policy_digest(policy)
    raise ValueError("须提供 --policy-sha256 或 --policy 计算策略指纹")


def build_parser():
    parser = argparse.ArgumentParser(description="源码交换 v2 服务端管理工具（只发令牌/策略摘要，云侧不接触 routeKey）")
    parser.add_argument("--db", default=os.environ.get("RELAY_V2_DB", "relay-v2.sqlite3"), help="本服务器上的 SQLite 数据库路径")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("init")

    p_admin = sub.add_parser("add-admin", help="服务端本机生成独立管理员令牌，数据库仅存 SHA-256 摘要；明文令牌仅输出一次，供 SSH 管道直传管理端")
    p_admin.add_argument("--label", required=True, help="管理员身份标签（记入审计与发放绑定身份）")

    p_ra = sub.add_parser("revoke-admin", help="按标签撤销管理员身份（拒绝撤销最后一个有效管理员）")
    p_ra.add_argument("--label", required=True)

    sub.add_parser("list-admins", help="列出管理员标签与状态（不含令牌或摘要）")

    p_apps = sub.add_parser("list-applications", help="查看待审核/历史申请摘要（不含临时令牌或密文包）")
    p_apps.add_argument("--status", default="", choices=["", "pending", "approved", "rejected", "expired", "cancelled"])
    p_apps.add_argument("--limit", type=int, default=100)

    p = sub.add_parser("create-route", help="创建独立路由并签发首个请求端令牌（不生成 routeKey，不写含密钥文件）")
    p.add_argument("--hospital", required=True)
    p.add_argument("--campus", required=True)
    p.add_argument("--environment", required=True)
    p.add_argument("--namespace", required=True)
    p.add_argument("--label", default="")
    policy_group = p.add_mutually_exclusive_group(required=True)
    policy_group.add_argument("--policy", default="")
    policy_group.add_argument("--policy-sha256", default="")
    p.add_argument("--requester-label", default="plugin-operator")

    p = sub.add_parser("add-requester", help="为已有路由签发独立操作者请求令牌（仅输出令牌）")
    p.add_argument("--route-id", required=True)
    p.add_argument("--label", required=True)

    p = sub.add_parser("issue-pairing", help="签发一次性配对令牌（仅输出令牌与策略摘要，不生成 .sib2）")
    p.add_argument("--route-id", required=True)
    policy_group = p.add_mutually_exclusive_group(required=True)
    policy_group.add_argument("--policy", default="")
    policy_group.add_argument("--policy-sha256", default="")
    p.add_argument("--ttl-seconds", type=int, default=600)

    for name in ("disable-route", "enable-route", "revoke-route"):
        p = sub.add_parser(name)
        p.add_argument("--route-id", required=True)

    p = sub.add_parser("revoke-requester")
    p.add_argument("--route-id", required=True)
    p.add_argument("--label", required=True)

    for name in ("disable-device", "enable-device", "revoke-device"):
        p = sub.add_parser(name)
        p.add_argument("--device-id", required=True)

    p = sub.add_parser("audit")
    p.add_argument("--route-id", default="")
    p.add_argument("--task-id", default="")
    p.add_argument("--limit", type=int, default=200)

    p = sub.add_parser("cleanup")
    p.add_argument("--audit-days", type=int, default=90)
    return parser


def run_cli(argv=None):
    args = build_parser().parse_args(argv)
    store = relay_v2.Store(args.db)
    cmd = args.command
    if cmd == "init":
        return {"ok": True, "db": args.db}
    if cmd == "add-admin":
        token = store.add_admin_identity(args.label)
        return {"ok": True, "label": args.label, "adminToken": token,
                "note": "adminToken 仅本次输出一次，服务端只存摘要；请通过 SSH 管道直接写入管理端本机受保护 admin.json（严禁放入院内包或前端）。"}
    if cmd == "revoke-admin":
        count = store.revoke_admin_identity(args.label)
        return {"ok": True, "label": args.label, "revoked": count}
    if cmd == "list-admins":
        return {"ok": True, "admins": store.list_admin_identities()}
    if cmd == "list-applications":
        conn = store._connect()
        try:
            sql = ("SELECT app_id,status,stage,hospital,campus,environment,namespace,device_name,device_fingerprint,policy_sha256,"
                   "verification_code,route_id,approved_device_id,standard_name,identity_label,decision_reason,created_at,expires_at "
                   "FROM applications")
            params = ()
            if args.status:
                sql += " WHERE status=?"
                params = (args.status,)
            sql += " ORDER BY created_at DESC LIMIT ?"
            params = (*params, max(1, min(500, int(args.limit))))
            rows = [dict(r) for r in conn.execute(sql, params).fetchall()]
            return {"ok": True, "applications": rows}
        finally:
            conn.close()
    if cmd == "create-route":
        digest = resolve_policy_digest(args)
        created = store.create_route(args.hospital, args.campus, args.environment, args.namespace,
                                     args.label or f"{args.hospital}-{args.environment}", digest, args.requester_label)
        return {
            "ok": True, **created,
            "note": "requesterToken 仅在本次输出显示一次；请在离线管理端用 client_packager_v2.py 封装，服务端不接触 routeKey。",
        }
    if cmd == "add-requester":
        token = store.add_requester(args.route_id, args.label)
        return {"ok": True, "routeId": args.route_id, "requesterToken": token, "requesterLabel": args.label,
                "note": "requesterToken 仅显示一次，交由离线 client_packager_v2.py 封装。"}
    if cmd == "issue-pairing":
        digest = resolve_policy_digest(args)
        ticket = store.issue_ticket(args.route_id, digest, args.ttl_seconds)
        return {
            "ok": True, "routeId": ticket["routeId"], "pairingToken": ticket["pairingToken"],
            "expiresAt": ticket["expiresAt"], "policySha256": digest,
            "note": "pairingToken 仅显示一次且一次性有效；请在离线管理端用 client_packager_v2.py 封装为 .sib2，不要同步数据库。",
        }
    if cmd in ("disable-route", "enable-route", "revoke-route"):
        status = {"disable-route": "disabled", "enable-route": "active", "revoke-route": "revoked"}[cmd]
        store.set_route_status(args.route_id, status)
        return {"ok": True, "routeId": args.route_id, "status": status,
                "note": "停用/撤销已同时清理未完成任务与待取结果密文。" if status != "active" else "已重新启用（旧任务不会恢复执行）。"}
    if cmd == "revoke-requester":
        count = store.revoke_requester(args.route_id, args.label)
        return {"ok": True, "revoked": count, "note": "该请求方令牌已吊销，其未完成任务与待取结果已清理。"}
    if cmd in ("disable-device", "enable-device", "revoke-device"):
        action = {"disable-device": "disable", "enable-device": "enable", "revoke-device": "revoke"}[cmd]
        store.set_device_status(args.device_id, action)
        return {"ok": True, "deviceId": args.device_id, "action": action}
    if cmd == "audit":
        return {"ok": True, "events": store.audit_query(args.route_id or None, args.task_id or None, args.limit)}
    if cmd == "cleanup":
        return {"ok": True, **store.cleanup(args.audit_days)}
    raise ValueError("未知命令")


def main():
    try:
        result = run_cli()
        print(json.dumps(result, ensure_ascii=False, indent=2))
    except Exception as exc:
        print(f"admin_v2 失败: {str(exc)[:300]}", file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
