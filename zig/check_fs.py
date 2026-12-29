"""Exercise the native daemon through a separate signed Smithers FS v1 client."""
import base64
import concurrent.futures
import hashlib
import hmac
import json
import os
import sqlite3
import struct
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
import zlib


SECRET = b"only-a-local-test-key"
APP = "/projects/ada/app"
BINARY = os.environ.get("HUB_ZIG", "zig-out/bin/smithers-hub")


def encoded(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=")


def token(actor, scope=None, exp=None):
    claims = dict(actor=actor, iatMs=0, expMs=exp or int(time.time() * 1000) + 360000)
    if scope is not None:
        claims["repos"] = scope
    payload = encoded(json.dumps(claims).encode())
    signature = encoded(hmac.digest(SECRET, payload, "sha256"))
    return b".".join([b"sh1", payload, signature]).decode()


def oid(kind, data):
    return hashlib.sha1(f"{kind} {len(data)}\0".encode() + data).hexdigest()


def pack(objects):
    out = bytearray(b"PACK" + struct.pack(">II", 2, len(objects)))
    for kind, data in objects:
        n = len(data)
        b = ((["commit", "tree", "blob", "tag"].index(kind) + 1) << 4) | (n & 15)
        n >>= 4
        while n:
            out.append(b | 128)
            b = n & 127
            n >>= 7
        out.append(b)
        out.extend(zlib.compress(data))
    out.extend(hashlib.sha1(out).digest())
    return bytes(out)


def history(value, parent=None, name=b"a"):
    blob = oid("blob", value)
    tree = b"100644 " + name + b"\0" + bytes.fromhex(blob)
    if name == b"b":
        tree = b"100644 a\0" + bytes.fromhex(oid("blob", b"private\n")) + tree
    head = f"tree {oid('tree', tree)}\n"
    if parent:
        head += f"parent {parent}\n"
    head += "author Ada <a@b> 123 +0000\ncommitter Ada <a@b> 123 +0000\n\nhello\n"
    commit = head.encode()
    return oid("commit", commit), blob, [("commit", commit), ("tree", tree), ("blob", value)]


class Server:
    def __init__(self, directory):
        self.directory = directory
        self.start()

    def start(self):
        self.proc = subprocess.Popen(
            [BINARY, "--dir", self.directory, "--port", "0", "--dev-unsigned"],
            env={**os.environ, "SMITHERS_HUB_AUTH_SECRET": SECRET.decode()},
            stdout=subprocess.PIPE,
        )
        self.url = json.loads(self.proc.stdout.readline())["url"] + "/v1/fs"

    def stop(self):
        self.proc.kill()
        self.proc.wait(timeout=5)
        self.proc.stdout.close()

    def call(self, path, body=None, method=None, actor="ada", expected=200, headers=None, scope=None):
        fields = {"X-Smithers-Actor": "ada", "X-Sfs-Protocol": "1"}
        if actor:
            fields["Authorization"] = "Bearer " + token(actor, scope)
        fields.update(headers or {})
        if body is not None and not isinstance(body, bytes):
            body = json.dumps(body).encode()
            fields["Content-Type"] = "application/json"
        request = urllib.request.Request(self.url + path, body, fields, method=method)
        try:
            response = urllib.request.urlopen(request, timeout=10)
        except urllib.error.HTTPError as e:
            response = e
        with response:
            data = response.read()
            assert response.status in (expected if isinstance(expected, tuple) else (expected,)), (path, response.status, data[:400])
            assert response.headers.get("x-sfs-protocol") == "1"
            if data and response.headers.get_content_type() == "application/json":
                return json.loads(data)
            return data


def check(server):
    call = server.call
    assert call("", actor=None)["protocol"] == 1
    call("/projects", actor=None, expected=401)
    call("/projects", headers={"Authorization": "Bearer " + token("ada", exp=1)}, expected=401)
    call("/projects", headers={"X-SFS-Protocol": "2"}, expected=426)
    create = {"project": "ada/app", "requestId": "1"}
    call("/projects", create, expected=201)
    call("/projects", create)
    call("/projects", dict(create, project="ada/other"), expected=201)
    call("/projects", dict(create, project="org/app"), expected=403)
    assert call(APP, actor="eve", expected=404) == call("/projects/ada/absent", actor="eve", expected=404)
    assert call(APP, expected=404, scope=["ada/other"])["code"] == "project_not_found"
    call(APP + "/members/bob", {"role": "contributor"}, "PUT")
    call(APP + "/members/bob", {"role": "maintainer"}, "PUT", scope=["ada/app"], expected=403)

    first, original, data = history(b"private\n")
    upload = pack(data)
    call(APP + "/packs", upload[:-1] + bytes([upload[-1] ^ 1]), expected=400)
    call(APP + "/packs", pack(history(b"bad", name=b".GiT")[2]), expected=400)
    main = APP + "/branches/main/push"
    payload = {"head": first, "expectedHead": None}
    call(main, payload, expected=409)
    assert call(APP + "/packs", upload)["objects"] == len(data)
    usage = call("/accounts/ada/usage")
    call(APP + "/packs", upload)
    assert call("/accounts/ada/usage") == usage
    call(main, payload, actor="bob", expected=403)
    assert call(main, payload)["applied"] is True
    assert call(main, payload)["applied"] is False
    tree = call(APP + "/trees/" + first)
    assert tree.startswith(b"SFS1\x02\0\0\0") and tree.endswith(b"a")
    assert call(APP + "/blobs/" + original, headers={"Range": "bytes=2-4"}, expected=206) == b"iva"
    assert call(APP + "/blobs/batch", {"oids": [original]}).endswith(b"private\n")
    assert call(APP + "/pack", {"want": [first], "have": []}).startswith(b"PACK")
    other = "/projects/ada/other"
    call(other + "/packs", pack(data[:2]))
    assert call(other + "/branches/main/push", payload, expected=409)["details"]["missing"] == [original]
    call(other + "/blobs/" + original, expected=404)
    call(other + "/commits/" + first, expected=404)
    assert call(other + "/objects/missing", {"oids": [original]})["missing"] == [original]

    topic = APP + "/branches/feat%2Fx"
    call(topic, {"requestId": "foo"}, "PUT", "bob", expected=201)
    tip, blob, more = history(b"feature", first)
    call(APP + "/packs", pack(more), actor="bob")
    call(topic + "/push", {"head": tip, "expectedHead": first}, actor="bob")
    deleted = call(topic + "?expectedHead=" + tip, method="DELETE")
    trash = APP + "/trash/" + deleted["id"]
    call(trash + "/restore", {})
    again = call(topic + "?expectedHead=" + tip, method="DELETE")
    call(APP + "/trash/" + again["id"], method="DELETE")
    call(APP + "/blobs/" + blob, expected=404)
    call(APP + "/commits/" + tip, expected=404)
    assert call(APP + "/blobs/" + original) == b"private\n"

    tips = [history(value, first) for value in [b"left", b"right"]]
    for _, _, objs in tips:
        call(APP + "/packs", pack(objs))

    def push(next_head):
        answer = call(main, dict(head=next_head, expectedHead=first), expected=(200, 409))
        if "code" in answer:
            assert answer["code"] == "head_moved"
            return False
        return answer["applied"]

    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        results = list(pool.map(push, [t[0] for t in tips]))
    assert sorted(results) == [False, True]
    winner = tips[results.index(True)][0]
    exercise_merge(call, first, winner)
    compressed = zlib.compress(b"part one and two")
    parts = [call(APP + "/parts", part)["part"] for part in (compressed[:7], compressed[7:])]
    file_id = oid("blob", b"part one and two")
    file = {"size": 16, "oid": file_id, "parts": parts}
    call(APP + "/files", file)
    call(APP + "/files", file)
    assert call(APP + "/blobs/" + file_id) == b"part one and two"
    server.stop()
    # Age the unreferenced multipart upload to exercise startup collection.
    with sqlite3.connect(os.path.join(server.directory, "hub-zig.db")) as db:
        db.execute("UPDATE grants SET at=1 WHERE oid=?", (file_id,))
    server.start()
    call(APP + "/blobs/" + file_id, expected=404)
    assert call(APP + "/branches/main")["head"] == winner
    assert call(APP + "/commits/" + winner)["parents"] == [first]
    call(APP + "/members/bob", method="DELETE")
    call(APP + "/blobs/" + original, actor="bob", expected=404)
    with sqlite3.connect(os.path.join(server.directory, "hub-zig.db")) as db:
        db.execute("UPDATE objects SET data=? WHERE account='ada' AND oid=?", (b"damaged", original))
    assert call(APP + "/blobs/" + original, expected=500)["code"] == "corrupt_object"


def exercise_merge(call, first, winner):
    revision = call(APP)["revision"]
    for name, path in [("clean", b"b"), ("clash", b"a")]:
        head, _, items = history(b"new", first, path)
        call(APP + "/packs", pack(items))
        branch = APP + "/branches/" + name
        call(branch + "/push", {"head": head, "expectedHead": None})
        op = {"expectedHead": head}
        if name == "clash":
            info = call(branch + "/update", op, expected=409)["details"]
            assert info["mergeBase"] == first and info["conflicts"][0]["reason"] == "both_modified"
            assert call(branch)["head"] == head
            call(branch + "?expectedHead=" + head, method="DELETE")
            continue
        dry = call(branch + "/update", dict(op, dryRun=True))
        assert dry["status"] == "merged" and dry["branch"]["head"] == head
        merged = call(branch + "/update", op)["branch"]
        assert merged["base"]["commit"] == winner and not merged["base"]["behind"]
        assert call(APP + "/commits/" + merged["head"])["parents"] == [head, winner]
        assert call(branch + "/update", op)["status"] == "current"
        assert struct.unpack_from("<I", call(APP + "/trees/" + merged["head"]), 8)[0] == 2
    changes = call(APP + "/branches?since=" + str(revision))
    assert not changes["reset"] and changes["deleted"] == ["clash"]
    assert [b["name"] for b in changes["branches"]] == ["clean"]


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        daemon = Server(directory)
        try:
            check(daemon)
        finally:
            daemon.stop()
    print("native Hub signed FS client, CAS, isolation, purge, integrity and restart passed")
