"""Copy to another device: a one-time, encrypted copy of this Gobana's logins and settings.

Me → Copy to another device shows a QR code holding a link to this Gobana plus a key, for example
    https://go.example.com/api/copy/<id>#k=<key>
The phone app (or another computer's Gobana) scans or pastes it, fetches /api/copy/<id> once, and decrypts it with
the key from the part after #, which never reaches any server. Each copy works once and for 5 minutes.
Format (shared with the TypeScript version, ts/packages/core/src/copy.ts): base64url(iv[12] + AES-256-GCM ciphertext),
associated data b"connorgo-copy-1", plaintext JSON {"v": 1, "from": ..., "version": ..., "files": {name: text}}.
"""
import base64
import json
import os
import re
import time

TTL = 300
AAD = b"connorgo-copy-1"   # from before the rename to Gobana: copies between old and new versions still open
FILE_RE = re.compile(r"^(logins/[a-z0-9]+\.cred|logins/ogs\.oauth\.json|settings\.json)$")
_offers = {}                     # id -> (blob, expires)


def b64u(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def unb64u(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def bundle(cred_dir, settings_path, version):
    """The files a copy carries: saved logins, the OGS sign-in, and settings."""
    files = {}
    for p in sorted(cred_dir.glob("*.cred")):
        if re.fullmatch(r"[a-z0-9]+", p.stem):
            files[f"logins/{p.name}"] = p.read_text(encoding="utf-8")
    o = cred_dir / "ogs.oauth.json"
    if o.exists():
        files["logins/ogs.oauth.json"] = o.read_text(encoding="utf-8")
    if settings_path.exists():
        files["settings.json"] = settings_path.read_text(encoding="utf-8")
    return {"v": 1, "from": "python", "version": version, "files": files}


def seal(obj, key=None, iv=None):
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    key = key or os.urandom(32)
    iv = iv or os.urandom(12)
    ct = AESGCM(key).encrypt(iv, json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode(), AAD)
    return key, b64u(iv + ct)


def offer(obj):
    """Store an encrypted copy for one fetch within TTL. Returns (id, key as base64url)."""
    now = time.time()
    for k in [k for k, v in _offers.items() if v[1] < now]:
        _offers.pop(k, None)
    oid = b64u(os.urandom(16))
    key, blob = seal(obj)
    _offers[oid] = (blob, now + TTL)
    return oid, b64u(key)


def take(oid):
    v = _offers.pop(oid, None)
    if not v or v[1] < time.time():
        return None
    return v[0]
