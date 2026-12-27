"""Strict outbound-only HTTP/HTTPS client for hospital v2. System CA or pinned leaf; loopback HTTP for tests only."""
import http.client
import json
import socket
import ssl
from urllib.parse import urlsplit

import exchange
from crypto_v2 import valid_base_url


class NetError(Exception):
    def __init__(self, message, code="NETWORK", status=0):
        super().__init__(message)
        self.code = code
        self.status = status


def _connection_for(base_url, tls_pin="", tls_url="", timeout=20):
    base_url = valid_base_url(base_url)
    u = urlsplit(base_url)
    if u.scheme == "https":
        if tls_pin:
            if not tls_url or base_url != tls_url:
                raise ValueError("中转证书绑定地址与服务地址不一致")
            return exchange._BoundHTTPS(u, tls_pin), u.path
        return http.client.HTTPSConnection(u.hostname, u.port, timeout=timeout, context=ssl.create_default_context()), u.path
    return http.client.HTTPConnection(u.hostname, u.port, timeout=timeout), u.path


def request_bytes(base_url, method, suffix, token=None, body=None, content_type=None, timeout=20,
                  tls_pin="", tls_url="", max_response=26 * 1024 * 1024):
    if not suffix.startswith("/") or "?" in suffix or "#" in suffix:
        raise ValueError("内部接口路径格式无效")
    headers = {"Accept": "application/json, application/octet-stream", "User-Agent": "si-hospital-v2"}
    if token:
        headers["Authorization"] = "Bearer " + token
    if content_type:
        headers["Content-Type"] = content_type
    conn = None
    try:
        conn, prefix = _connection_for(base_url, tls_pin, tls_url, timeout)
        conn.request(method, prefix + suffix, body=body, headers=headers)
        with conn.getresponse() as resp:
            status = resp.status
            declared = resp.getheader("Content-Length")
            if declared is not None:
                try:
                    if int(declared) > max_response:
                        raise NetError("服务响应超过大小上限", "SIZE_EXCEEDED", status)
                except ValueError:
                    raise NetError("服务响应长度头无效", "HTTP", status) from None
            raw = resp.read(max_response + 1)
            if len(raw) > max_response:
                raise NetError("服务响应超过大小上限", "SIZE_EXCEEDED", status)
            if 300 <= status < 400:
                raise NetError("服务返回重定向，已按安全策略拒绝", "REDIRECT", status)
            return status, raw
    except NetError:
        raise
    except ssl.SSLCertVerificationError:
        raise NetError("HTTPS 证书校验失败（未受信任或主机名不符）", "TLS", 0) from None
    except ssl.SSLError:
        raise NetError("TLS 握手失败，请核对 HTTPS 端口与证书", "TLS", 0) from None
    except (socket.timeout, TimeoutError):
        raise NetError("连接或读取交换服务超时", "TIMEOUT", 0) from None
    except (OSError, http.client.HTTPException) as exc:
        if type(exc) is ValueError:
            msg = str(exc)
            if any(word in msg for word in ("证书", "TLS", "绑定", "服务地址")):
                raise NetError(msg[:200], "TLS", 0) from None
            raise NetError("请求参数或地址不合法: " + msg[:120], "CONFIG", 0) from None
        raise NetError("无法连接交换服务（网络中断、地址不可达或连接被重置）", "NETWORK", 0) from None
    except ValueError as exc:
        msg = str(exc)
        if any(word in msg for word in ("证书", "TLS", "绑定", "服务地址")):
            raise NetError(msg[:200], "TLS", 0) from None
        raise NetError("请求参数或地址不合法: " + msg[:120], "CONFIG", 0) from None
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def http_json(base_url, method, suffix, token=None, payload=None, timeout=20, tls_pin="", tls_url="",
              max_response=26 * 1024 * 1024):
    body = None
    ctype = None
    if payload is not None:
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        ctype = "application/json; charset=utf-8"
    status, raw = request_bytes(base_url, method, suffix, token=token, body=body, content_type=ctype,
                                timeout=timeout, tls_pin=tls_pin, tls_url=tls_url, max_response=max_response)
    try:
        data = json.loads(raw.decode("utf-8")) if raw else {}
    except (ValueError, UnicodeError):
        raise NetError(f"服务返回非 JSON 内容（HTTP {status}），请核对 HTTPS 网关路径前缀", "HTTP", status) from None
    if not isinstance(data, dict):
        raise NetError("服务返回 JSON 非对象", "HTTP", status)
    return status, data


def http_envelope(base_url, suffix, token, meta, cipher, timeout=30, tls_pin="", tls_url="", method="POST"):
    line = json.dumps(meta, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    body = line + b"\n" + cipher
    status, raw = request_bytes(base_url, method, suffix, token=token, body=body,
                                content_type="application/octet-stream", timeout=timeout,
                                tls_pin=tls_pin, tls_url=tls_url, max_response=4 * 1024 * 1024)
    try:
        data = json.loads(raw.decode("utf-8")) if raw else {}
    except (ValueError, UnicodeError):
        raise NetError("结果提交响应非 JSON", "HTTP", status) from None
    return status, data


def ping(base_url, tls_pin="", tls_url="", timeout=10):
    status, data = http_json(base_url, "GET", "/ping", timeout=timeout, tls_pin=tls_pin, tls_url=tls_url, max_response=65536)
    return status == 200 and data.get("ok") is True and data.get("service") == "si-exchange-v2"
