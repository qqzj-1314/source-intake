"""v2 end-to-end crypto and PIN-sealed one-time pairing bundle. Used on admin/hospital sides, never on cloud relay."""
import base64
import hashlib
import json
import os
import re
from urllib.parse import urlsplit

HKDF_SALT = b"si-v2-hkdf-salt"
WRAP_SALT = b"si-v21-grant-hkdf-salt"
GRANT_MAGIC = b"SI21GRANT"
GRANT_ALG = "X25519-HKDF-SHA256-AESGCM"
PAIR_MAGIC = b"SIB2"
PAIR_AAD_PREFIX = b"si-v2/pairing/"
PBKDF2_ROUNDS = 600000

HEX16_RE = re.compile(r"^[0-9a-f]{16}$")
HEX32_RE = re.compile(r"^[0-9a-f]{32}$")
TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")


def b64(raw):
    return base64.b64encode(raw).decode("ascii")


def unb64(text, max_len=None):
    if not isinstance(text, str):
        raise ValueError("Base64 字段类型无效")
    try:
        raw = base64.b64decode(text, validate=True)
    except Exception:
        raise ValueError("Base64 字段编码无效") from None
    if b64(raw) != text:
        raise ValueError("Base64 字段非规范编码")
    if max_len is not None and len(raw) > max_len:
        raise ValueError("Base64 解码后超过大小上限")
    return raw


def decode_key32(text):
    raw = unb64(text, 33)
    if len(raw) != 32:
        raise ValueError("密钥长度必须为 32 字节")
    return raw


def valid_base_url(value):
    if not isinstance(value, str) or not value or value.endswith("/") or any(c.isspace() for c in value):
        raise ValueError("服务地址格式无效或带尾斜杠")
    u = urlsplit(value)
    if u.username is not None or u.query or u.fragment or not re.fullmatch(r"(/[\w.-]+)*", u.path) or ".." in u.path:
        raise ValueError("服务地址不能包含账号、查询参数或非法路径")
    if u.scheme == "https":
        return value
    if u.scheme == "http" and u.hostname in ("127.0.0.1", "localhost", "::1"):
        return value
    raise ValueError("远程地址必须使用 HTTPS，仅本机回环测试可用 HTTP")


def derive_key(route_key, purpose):
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF
    from cryptography.hazmat.primitives import hashes
    if len(route_key) != 32 or purpose not in ("req", "res"):
        raise ValueError("路由密钥或用途无效")
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=HKDF_SALT, info=purpose.encode("ascii")).derive(route_key)


def seal(key, aad, data):
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    nonce = os.urandom(12)
    return nonce + AESGCM(key).encrypt(nonce, data, aad.encode("utf-8") if isinstance(aad, str) else aad)


def open_sealed(key, aad, blob, max_len=None):
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    cap = max_len if max_len is not None else 64 * 1024 * 1024
    if not isinstance(blob, (bytes, bytearray)) or not 28 < len(blob) <= cap + 28:
        raise ValueError("密文长度无效")
    try:
        return AESGCM(key).decrypt(bytes(blob[:12]), bytes(blob[12:]), aad.encode("utf-8") if isinstance(aad, str) else aad)
    except Exception:
        raise ValueError("密文认证失败：内容被篡改、密钥不符或用途/目标绑定不一致") from None


def aad_request(route_id, device_id, task_id):
    return f"si-v2/req/{route_id}/{device_id}/{task_id}"


def aad_result(route_id, device_id, task_id):
    return f"si-v2/res/{route_id}/{device_id}/{task_id}"


def _pin_key(pin, salt):
    if not isinstance(pin, str) or len(pin) < 6 or len(pin) > 200:
        raise ValueError("配对解锁口令长度须为 6 至 200 字符")
    return hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt, PBKDF2_ROUNDS, 32)


def pack_pairing(payload, pin):
    if not isinstance(payload, dict) or not HEX16_RE.fullmatch(payload.get("routeId", "")):
        raise ValueError("配对包 routeId 无效")
    for label in ("hospital", "campus", "environment", "namespace"):
        val = payload.get(label)
        if not isinstance(val, str) or not val.strip() or val != val.strip() or len(val) > 100:
            raise ValueError(f"配对包缺少有效的 {label} 字段")
    if not TOKEN_RE.fullmatch(payload.get("pairingToken", "")):
        raise ValueError("一次性配对令牌格式无效")
    decode_key32(payload.get("routeKey", ""))
    valid_base_url(payload.get("baseUrl", ""))
    body = dict(payload)
    body["version"] = 1
    plain = json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    if len(plain) > 128 * 1024:
        raise ValueError("配对包内容过大")
    route_hex = body["routeId"].encode("ascii")
    salt = os.urandom(16)
    # routeId (not secret) sits in clear header so GCM AAD binds it before decryption.
    sealed = seal(_pin_key(pin, salt), PAIR_AAD_PREFIX + route_hex, plain)
    return PAIR_MAGIC + bytes.fromhex(body["routeId"]) + salt + sealed


def unpack_pairing(raw, pin):
    if not isinstance(raw, (bytes, bytearray)) or len(raw) < 76 or len(raw) > 200000 or bytes(raw[:4]) != PAIR_MAGIC:
        raise ValueError("配对绑定文件（.sib2）格式无效")
    blob = bytes(raw)
    route_id = blob[4:12].hex()
    salt = blob[12:28]
    sealed = blob[28:]
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        plain = AESGCM(_pin_key(pin, salt)).decrypt(
            sealed[:12], sealed[12:], PAIR_AAD_PREFIX + route_id.encode("ascii"))
        data = json.loads(plain.decode("utf-8"))
    except Exception:
        raise ValueError("配对绑定文件解锁失败：口令错误或文件损坏") from None
    if not isinstance(data, dict) or data.get("version") != 1 or data.get("routeId") != route_id:
        raise ValueError("配对绑定文件内容与绑定标识不符")
    for label in ("hospital", "campus", "environment", "namespace"):
        val = data.get(label)
        if not isinstance(val, str) or not val.strip() or val != val.strip():
            raise ValueError(f"配对绑定文件缺少有效的 {label} 字段")
    if not TOKEN_RE.fullmatch(data.get("pairingToken", "")):
        raise ValueError("配对令牌无效")
    decode_key32(data.get("routeKey", ""))
    valid_base_url(data.get("baseUrl", ""))
    return data


# --- 2.1 device keys (X25519 transport + Ed25519 identity) and issuer-signed grant envelopes ---

def gen_device_keypair():
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    xp = X25519PrivateKey.generate()
    ep = Ed25519PrivateKey.generate()
    return {
        "xPriv": xp.private_bytes_raw(), "xPub": xp.public_key().public_bytes_raw(),
        "signPriv": ep.private_bytes_raw(), "signPub": ep.public_key().public_bytes_raw(),
    }


def device_keys_public_b64(kp):
    return {"devicePk": b64(kp["xPub"]), "signPk": b64(kp["signPub"])}


def device_fingerprint_b64(device_pk_b64, sign_pk_b64):
    dpub = unb64(device_pk_b64, 32)
    spub = unb64(sign_pk_b64, 32)
    if len(dpub) != 32 or len(spub) != 32:
        raise ValueError("设备公钥必须为 32 字节")
    return hashlib.sha256(dpub + spub).hexdigest()


def _hkdf_wrap(shared, epk_raw, device_pk_raw):
    from cryptography.hazmat.primitives.kdf.hkdf import HKDF
    from cryptography.hazmat.primitives import hashes
    info = b"si-v21-grant-wrap/" + hashlib.sha256(epk_raw + device_pk_raw).digest()
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=WRAP_SALT, info=info).derive(shared)


def seal_grant_for_device(device_pk_b64, issuer_sign_priv_raw, aad, payload):
    """Seal grant plaintext to hospital X25519 pubkey using fresh ephemeral X25519 ECDH + HKDF + AES-GCM,
    and sign b'SI21GRANT' + aad + sha256(cipher) with issuer Ed25519 key. Returns JSON-safe grant dict."""
    import json as _json
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    if isinstance(issuer_sign_priv_raw, str):
        issuer_sign_priv_raw = unb64(issuer_sign_priv_raw, 32)
    if len(issuer_sign_priv_raw) != 32 or not isinstance(aad, str):
        raise ValueError("签发私钥或 AAD 无效")
    device_pk_raw = decode_key32(device_pk_b64)
    issuer_priv = Ed25519PrivateKey.from_private_bytes(issuer_sign_priv_raw)
    issuer_pub_raw = issuer_priv.public_key().public_bytes_raw()
    eph = X25519PrivateKey.generate()
    epk_raw = eph.public_key().public_bytes_raw()
    shared = eph.exchange(X25519PublicKey.from_public_bytes(device_pk_raw))
    wrap_key = _hkdf_wrap(shared, epk_raw, device_pk_raw)
    plain = _json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    if len(plain) > 64 * 1024:
        raise ValueError("发放明文过大")
    cipher = seal(wrap_key, aad, plain)
    sig = issuer_priv.sign(GRANT_MAGIC + aad.encode("utf-8") + hashlib.sha256(cipher).digest())
    out = {
        "alg": GRANT_ALG, "epk": b64(epk_raw), "cipher": b64(cipher),
        "sig": b64(sig), "issuerPk": b64(issuer_pub_raw), "aad": aad,
    }
    agent_token = payload.get("agentToken") if isinstance(payload, dict) else None
    if isinstance(agent_token, str):
        out["agentTokenSha256"] = hashlib.sha256(agent_token.encode("ascii")).hexdigest()
    return out


def open_grant_envelope(grant, device_x_priv_raw, expected_aad, expected_issuer_pk_b64):
    """Verify issuer signature over ciphertext+AAD first, then ECDH-AESGCM decrypt and return JSON dict."""
    import json as _json
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    if not isinstance(grant, dict) or grant.get("alg") != GRANT_ALG:
        raise ValueError("发放封装算法或格式无效")
    if grant.get("aad") != expected_aad or not isinstance(expected_aad, str):
        raise ValueError("发放封装 AAD 与本机申请/路由/设备/策略/发放编号不符")
    issuer_pk_raw = decode_key32(grant.get("issuerPk", ""))
    if issuer_pk_raw != decode_key32(expected_issuer_pk_b64 or ""):
        raise ValueError("发放封装签发方公钥与本机预设公钥不一致，已拒绝")
    epk_raw = decode_key32(grant.get("epk", ""))
    sig = unb64(grant.get("sig", ""), 64)
    if len(sig) != 64:
        raise ValueError("发放签名长度无效")
    cipher = unb64(grant.get("cipher", ""), 65536)
    try:
        Ed25519PublicKey.from_public_bytes(issuer_pk_raw).verify(
            sig, GRANT_MAGIC + expected_aad.encode("utf-8") + hashlib.sha256(cipher).digest())
    except Exception:
        raise ValueError("发放封装签发方签名校验失败（可能被篡改或伪造），已拒绝") from None
    try:
        xpriv = device_x_priv_raw if isinstance(device_x_priv_raw, bytes) else unb64(device_x_priv_raw, 32)
        shared = X25519PrivateKey.from_private_bytes(xpriv).exchange(X25519PublicKey.from_public_bytes(epk_raw))
        wrap_key = _hkdf_wrap(shared, epk_raw, X25519PrivateKey.from_private_bytes(xpriv).public_key().public_bytes_raw())
        plain = open_sealed(wrap_key, expected_aad, cipher, max_len=65536)
        data = _json.loads(plain.decode("utf-8"))
    except Exception:
        raise ValueError("发放封装解密失败：设备私钥不匹配或密文被篡改") from None
    if not isinstance(data, dict):
        raise ValueError("发放明文不是 JSON 对象")
    return data
