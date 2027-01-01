#!/usr/bin/env python3
"""A stub of Anthropic's sign-in and API hosts for the year-long key (claude setup-token). NOT Anthropic: TLS on
127.0.0.1 with a proof CA, reached through usage-proxy.py. Nothing is forwarded anywhere, every key is made up, and only
the tag in a key is logged, never the key.
Usage: year-key-stub.py PORT SCENARIO LOGFILE CERT KEY"""
import json, os, re, ssl, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

PORT, SCEN, LOG, CERT, KEY = int(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
TAG_RE = re.compile("YKCAN" + r"ARY([A-Z0-9]+)x")
lock = threading.Lock()
T0 = time.time()


def scenario():
    with open(SCEN) as f:
        return json.load(f)


def tag(s):
    m = TAG_RE.search(s or "")
    return m.group(1) if m else None


def log(rec):
    rec["t"] = round(time.time() - T0, 3)
    with lock, open(LOG, "a") as f:
        f.write(json.dumps(rec) + "\n")


def iso(offset_s):
    return time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime(time.time() + offset_s))


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype="application/json", headers=None):
        b = body.encode() if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        for k, v in (headers or {}).items():
            self.send_header(k, str(v))
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        self.route("GET", b"")

    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        self.route("POST", self.rfile.read(n) if n else b"")

    def route(self, method, raw):
        sc = scenario()
        url = urlparse(self.path)
        rec = {"method": method, "host": (self.headers.get("host") or "")[:60], "path": self.path[:160],
               "auth": tag(self.headers.get("authorization")), "apiKey": bool(self.headers.get("x-api-key"))}
        if url.path.endswith("/oauth/token"):
            try:
                body = json.loads(raw)
            except Exception:
                body = {k: v[0] for k, v in parse_qs(raw.decode()).items()}
            rec["asked"] = {k: (v if k in ("grant_type", "expires_in", "scope", "client_id", "redirect_uri") else "…") for k, v in body.items()}
            log(rec)
            if sc.get("exchange") == "refuse":
                return self._send(400, json.dumps({"error": "invalid_grant", "error_description": "Invalid code"}))
            return self._send(200, json.dumps({
                "token_type": "Bearer", "access_token": sc["key"], "expires_in": sc.get("expiresIn", body.get("expires_in", 28800)),
                "scope": sc.get("scope", "user:inference"),
                **({"refresh_token": "sk-ant-ort01-made-up"} if sc.get("refresh") else {}),
                "organization": {"uuid": "00000000-0000-4000-8000-0000000000c3", "name": "Probe"},
                "account": {"uuid": "00000000-0000-4000-8000-0000000000c2", "email_address": "probe@example.invalid"}}))
        if sc.get("unauthorized") and url.path.startswith(("/v1/messages", "/api/oauth")):
            log(rec)
            return self._send(401, json.dumps({"type": "error", "error": {"type": "authentication_error", "message": sc["unauthorized"]}}))
        if url.path == "/api/oauth/profile" and sc.get("profile"):
            log(rec)
            return self._send(200, json.dumps({
                "account": {"uuid": "00000000-0000-4000-8000-0000000000c2", "email": "probe@example.invalid", "email_address": "probe@example.invalid",
                            "full_name": "Probe", "display_name": "Probe", "has_claude_max": True, "has_claude_pro": False},
                "organization": {"uuid": "00000000-0000-4000-8000-0000000000c3", "name": "Probe", "organization_type": "claude_max",
                                 "billing_type": "stripe_subscription", "rate_limit_tier": "default_claude_max_20x", "has_extra_usage_enabled": False}}))
        if url.path.startswith("/api/eval"):
            log(rec)
            return self._send(200, json.dumps({"features": {k: {"value": v, "defaultValue": v} for k, v in sc.get("flags", {}).items()}, "experiments": []}))
        if url.path == "/api/oauth/usage":
            log(rec)
            if sc.get("usageForbidden"):
                return self._send(403, json.dumps({"type": "error", "error": {"type": "permission_error", "message": "OAuth token does not meet scope requirement user:profile"}}))
            return self._send(200, json.dumps({"five_hour": {"utilization": 28, "resets_at": iso(9000)}, "seven_day": {"utilization": 50, "resets_at": iso(360000)}, "limits": []}))
        if "/messages" in url.path and method == "POST" and "count_tokens" not in url.path:
            req = json.loads(raw or b"{}")
            rec.update(model=req.get("model"), maxTokens=req.get("max_tokens"))
            log(rec)
            return self.messages(sc, req)
        log(rec)
        return self._send(200, "{}")

    def messages(self, sc, req):
        now = int(time.time())
        h = sc.get("headers", {})
        status = h.get("status", "allowed")
        headers = {
            "anthropic-ratelimit-unified-status": status,
            "anthropic-ratelimit-unified-representative-claim": h.get("claim", "five_hour"),
            "anthropic-ratelimit-unified-reset": now + 9660,
            "anthropic-ratelimit-unified-5h-status": "allowed",
            "anthropic-ratelimit-unified-5h-utilization": h.get("5h", 0.28),
            "anthropic-ratelimit-unified-5h-reset": now + 9660,
            "anthropic-ratelimit-unified-7d-status": status,
            "anthropic-ratelimit-unified-7d-utilization": h.get("7d", 0.5),
            "anthropic-ratelimit-unified-7d-reset": now + 360000,
        }
        if sc.get("noHeaders"):
            headers = {}
        if status == "rejected":
            return self._send(429, json.dumps({"type": "error", "error": {"type": "rate_limit_error", "message": "limit"}}), headers=headers)
        model = req.get("model", "claude-stub")
        if not req.get("stream"):
            return self._send(200, json.dumps({"id": "msg_u", "type": "message", "role": "assistant", "model": model, "content": [{"type": "text", "text": "ok"}], "stop_reason": "end_turn", "stop_sequence": None, "usage": {"input_tokens": 10, "output_tokens": 1}}), headers=headers)
        ev = [{"type": "message_start", "message": {"id": "msg_u", "type": "message", "role": "assistant", "model": model, "content": [], "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 10, "output_tokens": 1}}},
              {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
              {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "ok"}},
              {"type": "content_block_stop", "index": 0},
              {"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": None}, "usage": {"output_tokens": 1}},
              {"type": "message_stop"}]
        self._send(200, "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in ev), "text/event-stream", headers)


ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(CERT, KEY)
srv = ThreadingHTTPServer((os.environ.get("STUB_HOST", "127.0.0.1"), PORT), H)
srv.daemon_threads = True
srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
print("READY", flush=True)
srv.serve_forever()
