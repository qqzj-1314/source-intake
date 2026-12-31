"""2.1 hospital self-enrollment: local keypair -> pending application -> verified issuer grant -> DPAPI persist -> auto online.

Device private keys and appSecret exist ONLY inside user-DPAPI sealed pending-enrollment.bin and are wiped once activation
completes. Atelier URL/account/password, DB password, private keys, source plaintext and file details are NEVER uploaded.
"""
import hashlib
import json
import os
import secrets
import sys
import time
from pathlib import Path

import agent_v2
import crypto_v2
import exchange
import net_v2
import scope_v2
import service_v2
import vault_v2

ENROLL_VERSION = "2.1.0"
DEFAULT_RELAY_BASE_URL = "https://175.24.204.222/source-exchange/v2"
PENDING_PURPOSE = "si-v21-pending-enrollment"
PENDING_FILE = "pending-enrollment.bin"
PROGRESS_FILE = "enroll-progress.json"
PRESET_FILE = "preset-v21.json"
TOKEN_RE = crypto_v2.TOKEN_RE

PUBLIC_PRESET_KEYS = {"baseUrl", "issuerPublicKey", "relayTlsPin"}


def load_preset(base_dir=None):
    base = Path(base_dir) if base_dir else Path(sys.executable if getattr(sys, "frozen", False) else __file__).resolve().parent
    p = base / PRESET_FILE
    preset = {"baseUrl": DEFAULT_RELAY_BASE_URL, "issuerPublicKey": "", "relayTlsPin": ""}
    if p.is_file():
        raw = json.loads(p.read_text(encoding="utf-8-sig"))
        if not isinstance(raw, dict) or set(raw) - PUBLIC_PRESET_KEYS:
            raise ValueError(f"{PRESET_FILE} 只允许公开字段 baseUrl/issuerPublicKey/relayTlsPin（禁止写入共享秘密或私钥）")
        if "baseUrl" in raw:
            preset["baseUrl"] = crypto_v2.valid_base_url(str(raw["baseUrl"]).strip())
        if "relayTlsPin" in raw:
            preset["relayTlsPin"] = str(raw["relayTlsPin"] or "").upper()
        if raw.get("issuerPublicKey"):
            crypto_v2.decode_key32(raw["issuerPublicKey"])
            preset["issuerPublicKey"] = raw["issuerPublicKey"]
    return preset


def policy_summary(policy):
    p = scope_v2.validate_policy(policy)
    return {
        "classCount": len(p["classes"]), "packageCount": len(p["packages"]), "webDirCount": len(p["webDirs"]),
        "maxFiles": p["maxFiles"], "maxBytes": p["maxBytes"],
    }


def _seal_local(plain: bytes) -> bytes:
    if os.name == "nt":
        return vault_v2.dpapi_protect(plain, PENDING_PURPOSE, machine=False, decrypt=False)
    return b"LOCALDEV1" + plain


def _unseal_local(raw: bytes) -> bytes:
    if os.name == "nt":
        return vault_v2.dpapi_protect(bytes(raw), PENDING_PURPOSE, machine=False, decrypt=True)
    if not raw.startswith(b"LOCALDEV1"):
        raise ValueError("本地申请状态文件格式无效")
    return bytes(raw[9:])


def save_pending_bundle(state_dir, bundle):
    state_dir = Path(state_dir)
    state_dir.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(bundle, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    vault_v2.atomic_private_write(state_dir / PENDING_FILE, _seal_local(raw), restrict=True)
    write_public_progress(state_dir, progress_from_bundle(bundle))


def load_pending_bundle(state_dir):
    p = Path(state_dir) / PENDING_FILE
    if not p.is_file():
        return None
    raw = _unseal_local(p.read_bytes())
    data = json.loads(raw.decode("utf-8"))
    if not isinstance(data, dict) or data.get("kind") != "si-v21-pending":
        raise ValueError("本地申请状态内容无效")
    return data


def clear_pending_bundle(state_dir):
    (Path(state_dir) / PENDING_FILE).unlink(missing_ok=True)


def progress_from_bundle(bundle, extra=None):
    out = {
        "version": "2.1.0", "appId": bundle.get("appId", ""), "status": bundle.get("status", "pending"),
        "stage": bundle.get("serverStage", ""), "verificationCode": bundle.get("verificationCode", ""),
        "deviceFingerprint": bundle.get("deviceFingerprint", ""), "hospital": bundle.get("hospital", ""),
        "campus": bundle.get("campus", ""), "environment": bundle.get("environment", ""),
        "namespace": bundle.get("namespace", ""), "policySha256": bundle.get("policySha256", ""),
        "autoService": bool(bundle.get("autoService")), "standardName": bundle.get("standardName", ""),
        "routeId": bundle.get("routeId", ""), "deviceId": bundle.get("deviceId", ""),
        "identityLabel": bundle.get("identityLabel", ""), "reason": bundle.get("reason", ""),
        "activated": bool(bundle.get("activated")), "credentialsSaved": bool(bundle.get("credentialsSaved")),
        "completePending": bool(bundle.get("completePending")),
        "message": bundle.get("message", ""), "updatedAt": time.time(),
    }
    if extra:
        out.update(extra)
    return out


def write_public_progress(state_dir, progress):
    p = Path(state_dir) / PROGRESS_FILE
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(progress, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, p)


def read_public_progress(state_dir):
    try:
        data = json.loads((Path(state_dir) / PROGRESS_FILE).read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def grant_aad(app_id, route_id, device_id, policy_sha256, approval_id):
    return f"si-v21/grant/{app_id}/{route_id}/{device_id}/{policy_sha256}/{approval_id}"


def _http(base_url, method, suffix, token=None, payload=None, relay_tls_pin="", timeout=20):
    status, data = net_v2.http_json(
        base_url, method, suffix, token=token, payload=payload, timeout=timeout,
        tls_pin=relay_tls_pin or "", tls_url=base_url if relay_tls_pin else "")
    return status, data


def submit_enrollment(state_dir, base_url, issuer_pk, identity, atelier_cfg, password, policy,
                      auto_service=False, relay_tls_pin="", device_name="院内源码助手", service_dir=None, precheck=True):
    base_url = crypto_v2.valid_base_url(str(base_url or "").strip())
    relay_tls_pin = (relay_tls_pin or "").strip().upper()
    issuer_pk = str(issuer_pk or "").strip()
    crypto_v2.decode_key32(issuer_pk)
    hospital = str(identity.get("hospital") or "").strip()
    campus = str(identity.get("campus") or "").strip()
    environment = str(identity.get("environment") or "").strip()
    ns = str(atelier_cfg.get("namespace") or "").strip()
    for label, val in (("医院", hospital), ("院区", campus), ("环境", environment), ("命名空间", ns)):
        if not val or val != val.strip() or len(val) > 100:
            raise ValueError(f"{label}须为 1 至 100 字符无首尾空格文本")
    if not isinstance(password, str) or not password:
        raise ValueError("请填写 Atelier 账号密码（仅保存在本院 DPAPI 凭据中，绝不上传云端）")
    at_url = str(atelier_cfg.get("url") or "").strip()
    at_user = str(atelier_cfg.get("user") or "").strip()
    if not at_url or not at_user:
        raise ValueError("请填写 Atelier Web 地址与账号")
    norm_policy = scope_v2.validate_policy(policy)
    if norm_policy["version"] == 1 and not (norm_policy["classes"] or norm_policy["packages"] or norm_policy["webDirs"]):
        raise ValueError("本地白名单为空（默认拒绝所有文件）：请至少配置一项精确类、类包或 Web 目录并确认范围")
    digest = scope_v2.policy_sha256(norm_policy)

    at_cfg = {
        "url": at_url, "namespace": ns, "user": at_user,
        "tls_pin": str(atelier_cfg.get("tls_pin") or ""), "tls_url": str(atelier_cfg.get("tls_url") or ""),
        "project": hospital, "campus": campus, "environment": environment,
    }
    if precheck:
        exchange.test_connection({**at_cfg, "password": password}, password)
        net_v2.ping(base_url, tls_pin=relay_tls_pin, tls_url=base_url if relay_tls_pin else "")

    kp = crypto_v2.gen_device_keypair()
    app_secret = secrets.token_urlsafe(32)
    app_secret_hash = hashlib.sha256(app_secret.encode("ascii")).hexdigest()
    summary = policy_summary(norm_policy)
    payload = {
        "appSecretHash": app_secret_hash, "hospital": hospital, "campus": campus, "environment": environment,
        "namespace": ns, "deviceName": device_name or "院内源码助手",
        **crypto_v2.device_keys_public_b64(kp), "policySha256": digest, "policySummary": summary,
    }
    status, resp = _http(base_url, "POST", "/applications", payload=payload, relay_tls_pin=relay_tls_pin)
    if status not in (200, 201) or not resp.get("appId"):
        raise ValueError(resp.get("message") or f"提交远程审核申请失败（HTTP {status}）")
    local_fp = crypto_v2.device_fingerprint_b64(payload["devicePk"], payload["signPk"])
    if resp.get("deviceFingerprint") and resp["deviceFingerprint"] != local_fp:
        raise ValueError("服务端返回的设备指纹与本机公钥计算结果不一致，已拒绝继续")

    bundle = {
        "version": 1, "kind": "si-v21-pending", "appId": resp["appId"], "appSecret": app_secret,
        "baseUrl": base_url, "relayTlsPin": relay_tls_pin, "issuerPk": issuer_pk,
        "hospital": hospital, "campus": campus, "environment": environment, "namespace": ns,
        "deviceName": payload["deviceName"], "policy": norm_policy, "policySha256": digest,
        "atelier": {**at_cfg, "password": password},
        "xPriv": crypto_v2.b64(kp["xPriv"]), "signPriv": crypto_v2.b64(kp["signPriv"]),
        "devicePk": payload["devicePk"], "deviceFingerprint": local_fp,
        "verificationCode": resp.get("verificationCode", ""), "autoService": bool(auto_service),
        "serviceDir": str(service_dir) if service_dir else "",
        "status": "pending", "serverStage": "pending", "reason": "", "message": "已提交，等待管理员现场核验",
        "credentialsSaved": False, "activated": False, "completePending": False,
        "createdAt": resp.get("createdAt", time.time()), "expiresAt": resp.get("expiresAt", time.time() + 86400),
    }
    save_pending_bundle(state_dir, bundle)
    # Also persist non-secret form for GUI convenience (never password).
    return public_state(bundle)


def public_state(bundle, **extra):
    return {
        "ok": True, "appId": bundle.get("appId", ""), "status": bundle.get("status", "pending"),
        "stage": bundle.get("serverStage", ""), "verificationCode": bundle.get("verificationCode", ""),
        "deviceFingerprint": bundle.get("deviceFingerprint", ""), "hospital": bundle.get("hospital", ""),
        "campus": bundle.get("campus", ""), "environment": bundle.get("environment", ""),
        "namespace": bundle.get("namespace", ""), "policySha256": bundle.get("policySha256", ""),
        "autoService": bool(bundle.get("autoService")), "standardName": bundle.get("standardName", ""),
        "routeId": bundle.get("routeId", ""), "deviceId": bundle.get("deviceId", ""),
        "identityLabel": bundle.get("identityLabel", ""), "reason": bundle.get("reason", ""),
        "message": bundle.get("message", ""), "activated": bool(bundle.get("activated")),
        "credentialsSaved": bool(bundle.get("credentialsSaved")),
        "completePending": bool(bundle.get("completePending")), **extra,
    }


def _strip_bundle_secrets(bundle, include_proof=False):
    """Keep minimal DPAPI state. include_proof=True only while appSecret is still needed to cancel/poll or finish /complete."""
    if include_proof:
        bundle.pop("xPriv", None)
        bundle.pop("signPriv", None)
    else:
        bundle.pop("appSecret", None)
        bundle.pop("xPriv", None)
        bundle.pop("signPriv", None)
    if "atelier" in bundle and isinstance(bundle["atelier"], dict):
        bundle["atelier"] = {k: v for k, v in bundle["atelier"].items() if k != "password"}


def require_same_activation(current, requested):
    # Existing agents count as recovered only for the exact approved credentials.
    fields = ("baseUrl", "routeId", "deviceId", "agentToken", "routeKey", "policySha256", "namespace", "atelier")
    if not current or any(not current.get(k) or current[k] != requested.get(k) for k in fields):
        raise ValueError("已有其他设备或配置在运行，请核对并停止旧实例后再继续，当前申请尚未上线")


def _default_service_activate(service_dir, protected_dir, envelope, backend=None, is_admin_fn=None, frozen_exe=None):
    admin_check = is_admin_fn or service_v2.is_elevated_admin
    if not admin_check():
        raise ValueError("服务自启需要管理员权限：请使用“以管理员身份重新运行”后再恢复上线")
    service_dir = Path(service_dir)
    mgr = service_v2.ServiceManager(backend=backend, state_dir=service_dir, protected_dir=protected_dir,
                                    is_admin_fn=admin_check, frozen_exe=frozen_exe)
    st = mgr.status()
    if st.get("installed") and st.get("state") in ("running", "start_pending"):
        require_same_activation(vault_v2.load_service_credentials(service_dir), envelope)
        if st["state"] == "start_pending":
            raise ValueError("服务启动中，稍后自动检查")
        if not st.get("autoStart"):
            mgr.enable()
            st = mgr.status()
        return {"mode": "service", "service": st, "alreadyRunning": True}
    vault_v2.save_service_credentials(service_dir, envelope, restrict=True)
    if st.get("installed"):
        mgr.enable()
        mgr.start()
    else:
        mgr.install(auto_start=True)
    return {"mode": "service", "service": mgr.status()}


def _build_envelope_from_grant(bundle, data):
    route_id = data.get("routeId", "")
    device_id = data.get("deviceId", "")
    approval_id = data.get("approvalId", "")
    grant = data.get("grant")
    if not grant:
        return None
    expected_aad = grant_aad(bundle["appId"], route_id, device_id, bundle["policySha256"], approval_id)
    opened = crypto_v2.open_grant_envelope(grant, crypto_v2.unb64(bundle["xPriv"], 32), expected_aad, bundle["issuerPk"])
    if (opened.get("kind") != "si-v21-grant" or opened.get("appId") != bundle["appId"]
            or opened.get("routeId") != route_id or opened.get("deviceId") != device_id
            or opened.get("approvalId") != approval_id or opened.get("policySha256") != bundle["policySha256"]):
        raise ValueError("发放明文与申请/路由/设备/策略/发放编号绑定不一致，拒绝保存")
    if (opened.get("hospital") != bundle["hospital"] or opened.get("campus") != bundle["campus"]
            or opened.get("environment") != bundle["environment"]
            or str(opened.get("namespace", "")).casefold() != bundle["namespace"].casefold()):
        raise ValueError("发放明文医院/院区/环境/命名空间与本机确认值不符，拒绝错配")
    agent_token = opened.get("agentToken", "")
    if not isinstance(agent_token, str) or not TOKEN_RE.fullmatch(agent_token):
        raise ValueError("发放明文设备凭据格式无效")
    expected_th = hashlib.sha256(agent_token.encode("ascii")).hexdigest()
    if grant.get("agentTokenSha256") != expected_th:
        raise ValueError("发放包令牌摘要与解密凭据不一致（疑似旧轮换令牌），拒绝保存")
    crypto_v2.decode_key32(opened.get("routeKey", ""))
    standard_name = str(opened.get("standardName") or "")[:100]
    identity_label = str(opened.get("identityLabel") or "")[:120]
    envelope = {
        "version": 2, "baseUrl": bundle["baseUrl"], "relayTlsPin": bundle["relayTlsPin"],
        "relayTlsUrl": bundle["baseUrl"] if bundle["relayTlsPin"] else "",
        "routeId": route_id, "routeKey": opened["routeKey"], "deviceId": device_id,
        "agentToken": agent_token, "namespace": bundle["namespace"],
        "hospital": bundle["hospital"], "project": bundle["hospital"],
        "campus": bundle["campus"], "environment": bundle["environment"],
        "standardName": standard_name, "identityLabel": identity_label,
        "policySha256": bundle["policySha256"], "policy": bundle["policy"],
        "atelier": {**bundle["atelier"]},
    }
    vault_v2.validate_envelope(envelope)
    return envelope, standard_name, identity_label


def _persist_local_policy(state_dir, policy):
    p = Path(state_dir) / "policy.json"
    tmp = p.with_name("policy.json.tmp")
    tmp.write_text(json.dumps(policy, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, p)


def poll_once(state_dir, service_dir=None, expected_issuer_pk=None, service_backend=None, protected_dir=None,
              is_admin_fn=None, frozen_exe=None, service_activator=None, foreground_starter=None):
    """Advance pending enrollment once. Never raises on transient network/429; raises only on local crypto/binding tamper."""
    state_dir = Path(state_dir)
    bundle = load_pending_bundle(state_dir)
    if not bundle:
        return {"ok": True, "status": "none", "state": "none", "message": "当前无待审申请"}

    # Never replace the issuer public key pinned into the DPAPI bundle at submission time.
    original_issuer_pk = bundle["issuerPk"]
    if expected_issuer_pk:
        crypto_v2.decode_key32(expected_issuer_pk)
        if expected_issuer_pk != original_issuer_pk:
            raise ValueError("恢复时指定的签发公钥与原申请绑定的预设签发公钥不一致，已拒绝替换")

    base_url = bundle["baseUrl"]
    app_secret = bundle.get("appSecret", "")

    def finish_activation():
        nonlocal bundle
        service_dir_use = Path(service_dir or bundle.get("serviceDir") or service_v2.default_service_dir())
        activation = None
        if bundle["autoService"]:
            if service_activator is not None:
                activation = service_activator(service_dir_use, envelope, bundle)
            else:
                activation = _default_service_activate(
                    service_dir_use, protected_dir, envelope, backend=service_backend,
                    is_admin_fn=is_admin_fn, frozen_exe=frozen_exe)
        elif foreground_starter is not None:
            activation = foreground_starter(envelope) or {"mode": "foreground"}

        complete_ok = False
        complete_err = ""
        if app_secret:
            try:
                st, cdata = _http(base_url, "POST", f"/applications/{bundle['appId']}/complete",
                                  token=app_secret, payload={}, relay_tls_pin=bundle.get("relayTlsPin", ""), timeout=15)
                complete_ok = st == 200 and cdata.get("completed") is True
                if not complete_ok:
                    complete_err = f"已上线运行，云端发放密文确认清理返回 HTTP {st}，待重试"
            except net_v2.NetError as exc:
                complete_err = f"已上线运行，断网导致云端凭据密文清理待恢复：{exc}"
        else:
            complete_err = "本地申请证明已不存在，云端确认清理待管理员过期清理"
        bundle["status"] = "approved"
        bundle["activated"] = True
        bundle["routeId"] = envelope["routeId"]
        bundle["deviceId"] = envelope["deviceId"]
        bundle["completePending"] = not complete_ok
        bundle["message"] = "已自动配对并上线运行" if complete_ok else complete_err
        # Keep appSecret ONLY while completePending; always drop private keys and DB password from pending bundle.
        _strip_bundle_secrets(bundle, include_proof=not complete_ok)
        save_pending_bundle(state_dir, bundle)
        return public_state(bundle, activation=activation)

    # Already activated locally: resume foreground agent on GUI restart (starter is idempotent) and retry cloud complete cleanup.
    if bundle.get("activated"):
        if not bundle.get("autoService") and foreground_starter is not None:
            try:
                env_saved = vault_v2.load_user_credentials(state_dir)
                foreground_starter(env_saved)
            except Exception as exc:
                bundle["message"] = f"前台恢复启动待重试：{str(exc)[:160]}"
                bundle["activated"] = False
                _strip_bundle_secrets(bundle, include_proof=bool(bundle.get("completePending")))
                save_pending_bundle(state_dir, bundle)
                return public_state(bundle, state="activating")
        if bundle.get("completePending") and bundle.get("appSecret"):
            try:
                st, cdata = _http(base_url, "POST", f"/applications/{bundle['appId']}/complete",
                                  token=app_secret, payload={}, relay_tls_pin=bundle.get("relayTlsPin", ""), timeout=15)
                if st == 200 and cdata.get("completed") is True:
                    bundle["completePending"] = False
                    bundle["message"] = "已自动配对并上线运行"
                    _strip_bundle_secrets(bundle, include_proof=False)
                    save_pending_bundle(state_dir, bundle)
                else:
                    bundle["message"] = f"已上线运行，云端确认清理返回 HTTP {st}，稍后自动重试"
                    save_pending_bundle(state_dir, bundle)
            except net_v2.NetError:
                pass  # keep appSecret in DPAPI bundle for next retry
        return public_state(bundle)

    if bundle.get("status") in ("rejected", "expired", "cancelled"):
        return public_state(bundle)

    # Credentials already persisted (previous run crashed between persist and activation): resume from local user creds.
    envelope = None
    if bundle.get("credentialsSaved"):
        if app_secret:
            try:
                st_chk, d_chk = _http(base_url, "GET", f"/applications/{bundle['appId']}", token=app_secret,
                                      relay_tls_pin=bundle.get("relayTlsPin", ""), timeout=15)
                if st_chk == 200 and d_chk.get("status") in ("rejected", "expired", "cancelled"):
                    bundle["status"] = d_chk["status"]
                    bundle["activated"] = False
                    bundle["reason"] = d_chk.get("reason") or ""
                    bundle["message"] = f"云端申请已结束（{d_chk['status']}），停止本机恢复上线"
                    _strip_bundle_secrets(bundle, include_proof=False)
                    save_pending_bundle(state_dir, bundle)
                    return public_state(bundle, state=bundle["status"])
                if (st_chk == 200 and d_chk.get("status") == "approved" and not d_chk.get("grant")
                        and d_chk.get("completedAt") is None):
                    bundle["status"] = "approved"
                    bundle["activated"] = False
                    bundle["message"] = d_chk.get("reason") or "设备或路由已停用/撤销，发放已暂停，本机不上线"
                    save_pending_bundle(state_dir, bundle)
                    return public_state(bundle, state="paused")
            except net_v2.NetError:
                pass  # Offline: still resume local credentials/service; agent itself retries relay connectivity.
        try:
            saved = vault_v2.load_user_credentials(state_dir)
            if saved["routeId"] == bundle.get("routeId") and saved["deviceId"] == bundle.get("deviceId"):
                envelope = saved
                try:
                    return finish_activation()
                except Exception as exc:
                    bundle["status"] = "approved"
                    bundle["activated"] = False
                    bundle["message"] = f"凭据已安全保存，自动启动待恢复：{str(exc)[:200]}"
                    _strip_bundle_secrets(bundle, include_proof=True)
                    save_pending_bundle(state_dir, bundle)
                    return public_state(bundle, state="activating")
        except Exception:
            envelope = None

    try:
        status, data = _http(base_url, "GET", f"/applications/{bundle['appId']}", token=app_secret,
                             relay_tls_pin=bundle.get("relayTlsPin", ""), timeout=15)
    except net_v2.NetError as exc:
        bundle["message"] = f"网络中断，自动重试中（不影响待审进度）：{exc}"
        save_pending_bundle(state_dir, bundle)
        return public_state(bundle, state="reconnecting")

    if status == 429:
        bundle["message"] = data.get("message") or "轮询稍快或限流，自动稍后重试"
        bundle["serverStage"] = "throttled"
        write_public_progress(state_dir, progress_from_bundle(bundle))
        return public_state(bundle, state="throttled")
    if status != 200:
        bundle["message"] = f"查询审核进度返回 HTTP {status}：{data.get('message', '')[:120]}"
        save_pending_bundle(state_dir, bundle)
        return public_state(bundle, state="poll_error")

    st = data.get("status")
    bundle["serverStage"] = data.get("stage", st) or st
    bundle["verificationCode"] = data.get("verificationCode") or bundle["verificationCode"]
    bundle["reason"] = data.get("reason") or ""

    if st == "pending":
        bundle["status"] = "pending"
        bundle["message"] = "管理员已核验通过，正在安全发放凭据…" if data.get("stage") == "preparing" else "待管理员现场核验审核"
        save_pending_bundle(state_dir, bundle)
        return public_state(bundle)

    if st in ("rejected", "expired", "cancelled"):
        bundle["status"] = st
        bundle["activated"] = False
        bundle["message"] = {"rejected": "申请已被管理员拒绝", "expired": "申请已过期", "cancelled": "申请已取消"}[st]
        _strip_bundle_secrets(bundle, include_proof=False)
        save_pending_bundle(state_dir, bundle)
        return public_state(bundle)

    if st != "approved":
        return public_state(bundle, message=f"未知状态 {st}")

    bundle["routeId"] = data.get("routeId", "")
    bundle["deviceId"] = data.get("deviceId", "")
    bundle["standardName"] = data.get("standardName", "") or ""
    bundle["identityLabel"] = data.get("identityLabel", "") or ""

    if not data.get("grant"):
        # Only resume locally if already completed on server OR credentials saved without pause; paused/disabled stays offline.
        if bundle.get("credentialsSaved") and data.get("completedAt") is not None:
            bundle["status"] = "approved"
            save_pending_bundle(state_dir, bundle)
            try:
                envelope = vault_v2.load_user_credentials(state_dir)
                return finish_activation()
            except Exception as exc:
                bundle["activated"] = False
                bundle["message"] = str(exc)[:200]
                _strip_bundle_secrets(bundle, include_proof=True)
                save_pending_bundle(state_dir, bundle)
                return public_state(bundle, state="activating")
        bundle["status"] = "approved"
        bundle["activated"] = False
        bundle["message"] = (data.get("reason") or "").strip() or "申请已批准，等待凭据封装就绪…"
        save_pending_bundle(state_dir, bundle)
        return public_state(bundle, state="paused" if bundle["message"] and "封装就绪" not in bundle["message"] else "waiting_grant")

    envelope, std_name, id_label = _build_envelope_from_grant(bundle, data)
    bundle["status"] = "approved"
    bundle["standardName"] = std_name
    bundle["identityLabel"] = id_label

    # Persist credentials & policy BEFORE activating or calling complete (crash-safe).
    vault_v2.save_user_credentials(state_dir, envelope)
    _persist_local_policy(state_dir, bundle["policy"])
    bundle["credentialsSaved"] = True
    save_pending_bundle(state_dir, bundle)

    try:
        return finish_activation()
    except Exception as exc:
        bundle["message"] = f"凭据已安全保存（无需二次配对），自动启动失败待重试：{str(exc)[:200]}"
        save_pending_bundle(state_dir, bundle)
        return public_state(bundle, state="activating")


def cancel_enrollment(state_dir):
    bundle = load_pending_bundle(state_dir)
    if not bundle:
        return {"ok": True, "status": "none"}
    if bundle.get("status") == "pending" and bundle.get("appSecret"):
        st, data = _http(bundle["baseUrl"], "POST", f"/applications/{bundle['appId']}/cancel",
                         token=bundle["appSecret"], payload={"reason": "院方在界面取消申请"},
                         relay_tls_pin=bundle.get("relayTlsPin", ""), timeout=15)
        if st != 200:
            raise ValueError(data.get("message") or f"取消云端申请失败（HTTP {st}）")
    bundle["status"] = "cancelled"
    bundle["reason"] = "院方在界面取消申请"
    bundle["message"] = "申请已取消，未发放任何工作凭据"
    bundle["activated"] = False
    _strip_bundle_secrets(bundle, include_proof=False)
    save_pending_bundle(state_dir, bundle)
    return public_state(bundle)
