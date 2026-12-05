"""Minimal in-memory Cloudflare Gateway API for testing block_ads.py.

Enforces the real limits the script relies on: 1,000 items per list, no
duplicates inside a list, lists referenced by a policy can't be deleted,
policies can't reference unknown lists.
"""
import json
import math
import re
import threading
import time
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

STATE = {"lists": {}, "rules": {}, "calls": [], "call_times": [], "hc": [], "source": "",
         "token_expires": None, "lossy": False,
         "page_size": None,        # paginate GET /lists and /rules with this many per page
         "ignore_page": False,     # ...but always return page 1 (an API that ignores ?page=)
         "rate_limit_next": 0,     # answer the next N API requests with 429 + Retry-After: 1
         "truncate_next": 0}       # cut the next N API responses off mid-body (IncompleteRead)
LOCK = threading.Lock()
REF = re.compile(r"\$([0-9a-f-]{36})")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send(self, code, obj):
        body = json.dumps(obj).encode()
        if STATE["truncate_next"] > 0 and self.path.startswith("/client/v4"):
            STATE["truncate_next"] -= 1
            self.send_response(code)
            self.send_header("Content-Length", str(len(body) + 50))
            self.end_headers()
            self.wfile.write(body[:len(body) // 2])
            self.close_connection = True
            return
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def ok(self, result, **extra):
        self.send(200, {"success": True, "errors": [], "result": result, **extra})

    def err(self, code, msg):
        self.send(code, {"success": False, "errors": [{"message": msg}]})

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"null")

    def handle_any(self, m):
        path = self.path.split("?")[0]
        if path == "/source":
            b = STATE["source"].encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(b)))
            self.end_headers()
            self.wfile.write(b)
            return
        if path.startswith("/hc"):
            STATE["hc"].append(path[3:] or "/")
            return self.ok({})
        with LOCK:
            if STATE["rate_limit_next"] > 0:
                STATE["rate_limit_next"] -= 1
                body = json.dumps({"success": False, "errors": [{"message": "rate limited"}]}).encode()
                self.send_response(429)
                self.send_header("Retry-After", "1")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            STATE["calls"].append(f"{m} {re.sub(r'^.*/gateway', '', path)}")
            STATE["call_times"].append(time.monotonic())
            query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)

            def paged(rows):
                size = STATE["page_size"]
                if not size:
                    return self.ok(rows, result_info={"page": 1, "total_pages": 1})
                total = max(1, math.ceil(len(rows) / size))
                page = 1 if STATE["ignore_page"] else int((query.get("page") or ["1"])[0])
                return self.ok(rows[(page - 1) * size: page * size], result_info={"page": page, "total_pages": total})
            if path.endswith("/tokens/verify"):
                if "/user/" in path:
                    return self.err(401, "not a user token")
                res = {"id": "tok", "status": "active"}
                if STATE["token_expires"]:
                    res["expires_on"] = STATE["token_expires"]
                return self.ok(res)
            p = re.sub(r"^/client/v4/accounts/[^/]+/gateway", "", path)
            lists, rules = STATE["lists"], STATE["rules"]

            def meta(l):
                return {k: v for k, v in l.items() if k != "items"} | {"count": len(l["items"])}

            if p == "/lists" and m == "GET":
                return paged([meta(l) for l in lists.values()])
            if p == "/lists" and m == "POST":
                b = self.body()
                items = [i["value"] for i in b["items"]]
                if len(items) > 1000 or len(set(items)) != len(items):
                    return self.err(400, "bad items")
                lid = str(uuid.uuid4())
                lists[lid] = {"id": lid, "name": b["name"], "type": b["type"], "items": items, "created_at": "2026-11-29"}
                return self.ok(meta(lists[lid]))
            mm = re.fullmatch(r"/lists/([^/]+)(/items)?", p)
            if mm:
                lid = mm.group(1)
                if lid not in lists:
                    return self.err(404, "no list")
                l = lists[lid]
                if mm.group(2) and m == "GET":  # nested array, like the real API sometimes returns
                    return self.ok([[{"value": v} for v in l["items"]]])
                if m == "PATCH":
                    b = self.body()
                    rm = set(b.get("remove") or [])
                    add = [i["value"] for i in b.get("append") or []]
                    if STATE["lossy"] and add:
                        add = add[:-1]  # silently lose one entry
                    new = [v for v in l["items"] if v not in rm] + add
                    if len(new) > 1000:
                        return self.err(400, f"list over 1000 ({len(new)})")
                    if len(set(new)) != len(new):
                        return self.err(400, "duplicate entry")
                    l["items"] = new
                    return self.ok(meta(l))
                if m == "DELETE":
                    if any(lid in REF.findall(r.get("traffic", "")) for r in rules.values()):
                        return self.err(400, "list in use")
                    del lists[lid]
                    return self.ok({})
            if p == "/rules" and m == "GET":
                return paged(list(rules.values()))
            mm = re.fullmatch(r"/rules/([^/]+)", p)
            if mm and m == "DELETE":
                if mm.group(1) not in rules:
                    return self.err(404, "no rule")
                del rules[mm.group(1)]
                return self.ok({})
            if p == "/rules" and m in ("POST", "PUT") or re.fullmatch(r"/rules/[^/]+", p) and m == "PUT":
                b = self.body()
                for ref in REF.findall(b["traffic"]):
                    if ref not in lists:
                        return self.err(400, "unknown list")
                rid = p.split("/")[-1] if m == "PUT" else str(uuid.uuid4())
                rules[rid] = {"id": rid, **b}
                return self.ok(rules[rid])
            return self.err(404, f"unhandled {m} {p}")

    def do_GET(self):
        self.handle_any("GET")

    def do_POST(self):
        self.handle_any("POST")

    def do_PATCH(self):
        self.handle_any("PATCH")

    def do_PUT(self):
        self.handle_any("PUT")

    def do_DELETE(self):
        self.handle_any("DELETE")


def start():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv.server_address[1]
