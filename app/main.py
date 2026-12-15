"""Bao Manager - a small web UI for OpenBao KV secrets engines.

The backend holds the OpenBao token (from the environment) and proxies a
restricted set of KV operations. The browser never sees the token.
"""

from __future__ import annotations

import asyncio
import base64
import json as json_mod
import logging
import os
import secrets
import time
from contextlib import asynccontextmanager, suppress
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx
from fastapi import Body, FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

log = logging.getLogger("bao-manager")
logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO").upper())
# httpx logs every request at INFO: too noisy when indexing, and it logs secret paths.
logging.getLogger("httpx").setLevel(logging.WARNING)


# --------------------------------------------------------------------------- #
# Configuration
# --------------------------------------------------------------------------- #
def _env_bool(name: str, default: bool = False) -> bool:
    val = os.getenv(name)
    if val is None:
        return default
    return val.strip().lower() in ("1", "true", "yes", "on")


def _read_token() -> str:
    token = os.getenv("BAO_TOKEN", "").strip()
    token_file = os.getenv("BAO_TOKEN_FILE", "").strip()
    if not token and token_file:
        token = Path(token_file).read_text().strip()
    return token


BAO_ADDR = os.getenv("BAO_ADDR", "http://127.0.0.1:8200").rstrip("/")
BAO_NAMESPACE = os.getenv("BAO_NAMESPACE", "").strip()
BAO_SKIP_VERIFY = _env_bool("BAO_SKIP_VERIFY")
BAO_CACERT = os.getenv("BAO_CACERT", "").strip()
# Address shown in the generated CLI commands (defaults to BAO_ADDR).
CLI_BAO_ADDR = (os.getenv("CLI_BAO_ADDR", "").strip() or BAO_ADDR).rstrip("/")
# Optional comma separated allow-list of KV mounts (without trailing slash).
KV_MOUNTS = [m.strip().strip("/") for m in os.getenv("BAO_KV_MOUNTS", "").split(",") if m.strip()]
BASIC_AUTH_USER = os.getenv("APP_BASIC_AUTH_USER", "")
BASIC_AUTH_PASSWORD = os.getenv("APP_BASIC_AUTH_PASSWORD", "")
REQUEST_TIMEOUT = float(os.getenv("BAO_TIMEOUT", "10"))
# Automatic token renewal: renew once less than half of the token's TTL is left.
TOKEN_RENEW = _env_bool("BAO_TOKEN_RENEW", True)
TOKEN_RENEW_INTERVAL = max(1.0, float(os.getenv("BAO_TOKEN_RENEW_INTERVAL", "").strip() or 3600))
# Age in seconds after which a search refreshes the index in the background.
SEARCH_INDEX_TTL = float(os.getenv("SEARCH_INDEX_TTL", "").strip() or 300)

STATIC_DIR = Path(__file__).parent / "static"

if BAO_SKIP_VERIFY:
    _verify: bool | str = False
elif BAO_CACERT:
    _verify = BAO_CACERT
else:
    _verify = True

_client: httpx.AsyncClient | None = None


def client() -> httpx.AsyncClient:
    global _client
    if _client is None:
        _client = httpx.AsyncClient(base_url=BAO_ADDR, timeout=REQUEST_TIMEOUT, verify=_verify)
    return _client


@asynccontextmanager
async def lifespan(_app: FastAPI):
    task = asyncio.create_task(token_renew_loop()) if TOKEN_RENEW else None
    yield
    if task is not None:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task
    if _client is not None:
        await _client.aclose()


app = FastAPI(
    title="Bao Manager", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan
)


# --------------------------------------------------------------------------- #
# Middleware: optional basic auth + security headers
# --------------------------------------------------------------------------- #
OPEN_PATHS = {"/healthz", "/readyz"}


@app.middleware("http")
async def auth_and_headers(request: Request, call_next):
    if BASIC_AUTH_USER and request.url.path not in OPEN_PATHS:
        ok = False
        header = request.headers.get("authorization", "")
        if header.lower().startswith("basic "):
            try:
                user, _, pwd = base64.b64decode(header[6:]).decode().partition(":")
                ok = secrets.compare_digest(user, BASIC_AUTH_USER) and secrets.compare_digest(
                    pwd, BASIC_AUTH_PASSWORD
                )
            except Exception:  # noqa: BLE001
                ok = False
        if not ok:
            return Response(
                status_code=401, headers={"WWW-Authenticate": 'Basic realm="Bao Manager"'}
            )
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
        "frame-ancestors 'none'"
    )
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    elif request.url.path.startswith("/static/"):
        # Revalidate (ETag) on every load: an installed app has no hard reload.
        response.headers["Cache-Control"] = "no-cache"
    return response


# --------------------------------------------------------------------------- #
# OpenBao helpers
# --------------------------------------------------------------------------- #
def _headers() -> dict[str, str]:
    token = _read_token()
    if not token:
        raise HTTPException(500, "BAO_TOKEN is not configured")
    h = {"X-Vault-Token": token}
    if BAO_NAMESPACE:
        h["X-Vault-Namespace"] = BAO_NAMESPACE
    return h


async def bao(
    method: str,
    path: str,
    *,
    json: Any = None,
    params: dict | None = None,
    content_type: str | None = None,
    allow_404: bool = False,
) -> dict | None:
    headers = _headers()
    kwargs: dict[str, Any] = {"params": params}
    if json is not None:
        kwargs["content"] = json_mod.dumps(json)
        headers["Content-Type"] = content_type or "application/json"
    try:
        r = await client().request(method, f"/v1/{path}", headers=headers, **kwargs)
    except httpx.HTTPError as exc:
        log.warning("OpenBao request failed: %s", exc)
        raise HTTPException(502, f"OpenBao is unreachable: {exc.__class__.__name__}") from exc
    if r.status_code == 404 and allow_404:
        try:
            return {"_404": True, **(r.json() or {})}
        except ValueError:
            return {"_404": True}
    if r.status_code >= 400:
        try:
            errors = r.json().get("errors") or []
        except ValueError:
            errors = [r.text]
        msg = "; ".join(e for e in errors if e) or f"OpenBao returned HTTP {r.status_code}"
        raise HTTPException(r.status_code, msg)
    if r.status_code == 204 or not r.content:
        return {}
    return r.json()


# --------------------------------------------------------------------------- #
# Token renewal
# --------------------------------------------------------------------------- #
_renew_state: dict[str, str | None] = {"last_renewed": None, "last_error": None}


async def token_lookup() -> dict:
    return (await bao("GET", "auth/token/lookup-self") or {}).get("data") or {}


def _full_ttl(info: dict) -> int:
    """TTL of a freshly renewed token. A period that comes from a token role is
    not part of the lookup response, so fall back to creation_ttl."""
    return int(info.get("period") or info.get("creation_ttl") or 0)


async def renew_token(info: dict) -> int:
    """Renew the app's own token and return its new TTL in seconds."""
    full = _full_ttl(info)
    body = {"increment": f"{full}s"} if full else {}
    try:
        res = await bao("POST", "auth/token/renew-self", json=body)
    except HTTPException as exc:
        _renew_state["last_error"] = str(exc.detail)
        raise
    _renew_state["last_renewed"] = datetime.now(timezone.utc).isoformat()
    _renew_state["last_error"] = None
    return int(((res or {}).get("auth") or {}).get("lease_duration") or 0)


async def _renew_if_needed() -> float:
    """One pass of the renewal loop. Returns the seconds until the next pass."""
    info = await token_lookup()
    _renew_state["last_error"] = None
    ttl = int(info.get("ttl") or 0)
    if not info.get("renewable") or ttl <= 0:
        return TOKEN_RENEW_INTERVAL  # root or non-renewable token
    half = _full_ttl(info) / 2
    if ttl < half:
        ttl = await renew_token(info)
        log.info("Token renewed, new TTL: %ss", ttl)
        if ttl < half:
            log.warning("Token TTL is capped (max TTL reached?): it will expire in %ss", ttl)
    # Look often enough not to miss the renewal window of short-lived tokens.
    return max(min(TOKEN_RENEW_INTERVAL, ttl / 4), min(TOKEN_RENEW_INTERVAL, 30))


async def token_renew_loop() -> None:
    while True:
        try:
            delay = await _renew_if_needed()
        except Exception as exc:  # noqa: BLE001 - the loop must survive any failure
            msg = str(getattr(exc, "detail", "") or exc.__class__.__name__)
            _renew_state["last_error"] = msg
            log.error("Automatic token renewal failed: %s", msg)
            delay = min(TOKEN_RENEW_INTERVAL, 60)
        await asyncio.sleep(delay)


def clean_path(path: str) -> str:
    path = (path or "").strip()
    parts = [p for p in path.split("/") if p != ""]
    if any(p in (".", "..") for p in parts):
        raise HTTPException(400, "Invalid path")
    if any(c in path for c in "?#%\\") or any(ord(c) < 32 for c in path):
        raise HTTPException(400, "Path contains invalid characters")
    out = "/".join(parts)
    if path.endswith("/") and out:
        out += "/"
    return out


def require_secret_path(path: str) -> str:
    p = clean_path(path)
    if not p or p.endswith("/"):
        raise HTTPException(400, "A secret path (not a folder) is required")
    return p


_mount_cache: dict[str, Any] = {"ts": 0.0, "data": None}


async def kv_mounts(force: bool = False) -> dict[str, int]:
    """Return {mount_name: kv_version} for every KV mount visible to the token."""
    now = time.monotonic()
    if not force and _mount_cache["data"] is not None and now - _mount_cache["ts"] < 30:
        return _mount_cache["data"]
    mounts: dict[str, int] = {}
    try:
        res = await bao("GET", "sys/internal/ui/mounts")
        secret = (res or {}).get("data", {}).get("secret", {}) or {}
        for name, info in secret.items():
            if (info or {}).get("type") != "kv":
                continue
            ver = int(((info.get("options") or {}).get("version")) or 1)
            mounts[name.strip("/")] = ver
    except HTTPException as exc:
        log.info("sys/internal/ui/mounts failed (%s), trying sys/mounts", exc.detail)
        try:
            res = await bao("GET", "sys/mounts")
            body = (res or {}).get("data") or res or {}
            for name, info in body.items():
                if isinstance(info, dict) and info.get("type") == "kv":
                    ver = int(((info.get("options") or {}).get("version")) or 1)
                    mounts[name.strip("/")] = ver
        except HTTPException as exc2:
            if not KV_MOUNTS:
                raise
            log.warning("Cannot list mounts (%s); falling back to BAO_KV_MOUNTS", exc2.detail)
    if KV_MOUNTS:
        # Keep only allowed mounts; assume v2 for those not discoverable.
        mounts = {m: mounts.get(m, 2) for m in KV_MOUNTS}
    _mount_cache.update(ts=now, data=mounts)
    return mounts


async def mount_version(mount: str) -> int:
    mount = mount.strip("/")
    mounts = await kv_mounts()
    if mount not in mounts:
        mounts = await kv_mounts(force=True)
    if mount not in mounts:
        raise HTTPException(404, f"KV mount '{mount}' not found or not allowed")
    return mounts[mount]


def _validate_data(data: Any, allow_null: bool = False) -> dict:
    if not isinstance(data, dict):
        raise HTTPException(400, "'data' must be an object")
    for k, v in data.items():
        if not isinstance(k, str) or not k:
            raise HTTPException(400, "Keys must be non-empty strings")
        if v is None and not allow_null:
            raise HTTPException(400, f"Value of '{k}' must not be null")
    return data


# --------------------------------------------------------------------------- #
# Search index: secret paths and key names only, never values
# --------------------------------------------------------------------------- #
class SearchIndex:
    def __init__(self) -> None:
        # path -> key names; None when the key names could not be read
        self.secrets: dict[str, list[str] | None] = {}
        self.denied_folders = 0
        self.built = 0.0


_indexes: dict[str, SearchIndex] = {}
_index_locks: dict[str, asyncio.Lock] = {}
_index_tasks: set[asyncio.Task] = set()


def _index_lock(mount: str) -> asyncio.Lock:
    return _index_locks.setdefault(mount, asyncio.Lock())


def _spawn(coro) -> None:
    async def run() -> None:
        try:
            await coro
        except Exception as exc:  # noqa: BLE001
            log.warning("Search index update failed: %s", getattr(exc, "detail", "") or exc)

    task = asyncio.create_task(run())
    _index_tasks.add(task)  # keep a reference, or the task may be garbage collected
    task.add_done_callback(_index_tasks.discard)


async def _list_folder(mount: str, ver: int, folder: str) -> list[str]:
    base = f"{mount}/metadata/" if ver == 2 else f"{mount}/"
    res = await bao("LIST", base + quote(folder), allow_404=True)
    return [] if res.get("_404") else (res.get("data") or {}).get("keys") or []


async def _key_names(mount: str, path: str) -> list[str] | None:
    """Top-level key names of the latest version, read without the values (KV v2)."""
    try:
        res = await bao(
            "GET", f"{mount}/subkeys/{quote(path)}", params={"depth": "1"}, allow_404=True
        )
    except HTTPException as exc:
        if exc.status_code in (400, 403, 405):
            return None
        raise
    if res.get("errors"):
        return None
    return sorted((res.get("data") or {}).get("subkeys") or {})  # empty if deleted


async def build_index(mount: str, ver: int) -> SearchIndex:
    idx = SearchIndex()
    sem = asyncio.Semaphore(8)
    denied = readable = 0

    async def walk(folder: str) -> None:
        try:
            async with sem:
                names = await _list_folder(mount, ver, folder)
        except HTTPException as exc:
            if not folder or exc.status_code != 403:
                raise
            idx.denied_folders += 1
            return
        for name in names:
            if not name.endswith("/"):
                idx.secrets[folder + name] = None
        await asyncio.gather(*(walk(folder + n) for n in names if n.endswith("/")))

    async def read_keys(path: str) -> None:
        nonlocal denied, readable
        async with sem:
            if denied >= 5 and not readable:
                return  # the policy does not cover subkeys: do not try every secret
            keys = await _key_names(mount, path)
        idx.secrets[path] = keys
        if keys is None:
            denied += 1
        else:
            readable += 1

    start = time.monotonic()
    await walk("")
    if ver == 2:
        await asyncio.gather(*(read_keys(p) for p in list(idx.secrets)))
    idx.built = time.monotonic()
    log.info("Indexed '%s': %d secrets in %.1fs", mount, len(idx.secrets), idx.built - start)
    return idx


async def get_index(mount: str, ver: int, force: bool = False) -> SearchIndex:
    lock = _index_lock(mount)

    async def rebuild(requested: float) -> SearchIndex:
        async with lock:
            idx = _indexes.get(mount)
            if idx is None or idx.built < requested:  # not rebuilt while waiting
                idx = _indexes[mount] = await build_index(mount, ver)
            return idx

    now = time.monotonic()
    idx = _indexes.get(mount)
    if idx is None or force:
        return await rebuild(now)
    if now - idx.built > SEARCH_INDEX_TTL and not lock.locked():
        _spawn(rebuild(now))  # answer from the old index, refresh in the background
    return idx


async def index_touch(mount: str, ver: int, path: str) -> None:
    """Refresh one secret in the index after a write. Never fails the write."""
    lock = _index_lock(mount)
    if mount not in _indexes and not lock.locked():
        return

    async def apply() -> None:
        async with lock:
            idx = _indexes.get(mount)
            if idx is None:
                return
            folder, _, name = path.rpartition("/")
            try:
                names = await _list_folder(mount, ver, folder + "/" if folder else "")
                if name in names:
                    idx.secrets[path] = await _key_names(mount, path) if ver == 2 else None
                else:
                    idx.secrets.pop(path, None)
            except HTTPException as exc:
                log.warning("Cannot refresh the search index: %s", exc.detail)
                idx.built = 0.0

    if lock.locked():
        _spawn(apply())  # an index build is running: do not hold up the write
    else:
        await apply()


def search_index(idx: SearchIndex, query: str, folder: str, limit: int) -> dict:
    """Case-insensitive search; all terms must match. Entries that the folder
    filter in the UI already shows (direct children of `folder`) are left out."""
    q = query.strip().lower()
    terms = q.split()
    folders: set[str] = set()
    for path in idx.secrets:
        parts = path.split("/")[:-1]
        folders.update("/".join(parts[: i + 1]) + "/" for i in range(len(parts)))

    def name_of(path: str) -> str:
        return path.rstrip("/").rpartition("/")[2].lower()

    def shown(path: str) -> bool:
        return path.rstrip("/").rpartition("/")[0] == folder.rstrip("/") and q in name_of(path)

    def rank(text: str) -> int:
        return 0 if text == q else 1 if text.startswith(q) else 2 if q in text else 3

    found_folders = [f for f in folders if all(t in name_of(f) for t in terms) and not shown(f)]
    found_secrets = [p for p in idx.secrets if all(t in p.lower() for t in terms) and not shown(p)]
    found_keys = []
    for path, keys in idx.secrets.items():
        low = path.lower()
        for key in keys or ():
            k = key.lower()
            if any(t in k for t in terms) and all(t in k or t in low for t in terms):
                found_keys.append({"path": path, "key": key})
    found_folders.sort(key=lambda p: (rank(name_of(p)), p.lower()))
    found_secrets.sort(key=lambda p: (rank(name_of(p)), p.lower()))
    found_keys.sort(key=lambda h: (rank(h["key"].lower()), h["path"].lower(), h["key"].lower()))
    return {
        "folders": found_folders[:limit],
        "secrets": found_secrets[:limit],
        "keys": found_keys[:limit],
        "totals": {
            "folders": len(found_folders),
            "secrets": len(found_secrets),
            "keys": len(found_keys),
        },
    }


# --------------------------------------------------------------------------- #
# Routes
# --------------------------------------------------------------------------- #
@app.get("/healthz")
async def healthz():
    return {"status": "ok"}


@app.get("/readyz")
async def readyz():
    try:
        r = await client().get("/v1/sys/health", params={"standbyok": "true"})
        if r.status_code >= 500:
            return JSONResponse({"status": "unavailable", "code": r.status_code}, status_code=503)
    except httpx.HTTPError:
        return JSONResponse({"status": "unreachable"}, status_code=503)
    return {"status": "ok"}


@app.get("/api/config")
async def config():
    return {"cli_addr": CLI_BAO_ADDR, "namespace": BAO_NAMESPACE}


@app.get("/api/token")
async def token_info():
    d = await token_lookup()
    return {
        "display_name": d.get("display_name"),
        "policies": d.get("policies"),
        "ttl": d.get("ttl"),
        "expire_time": d.get("expire_time"),
        "renewable": bool(d.get("renewable")),
        "auto_renew": TOKEN_RENEW,
        **_renew_state,
    }


@app.post("/api/token/renew")
async def token_renew():
    info = await token_lookup()
    if not info.get("renewable"):
        raise HTTPException(400, "This token is not renewable")
    ttl = await renew_token(info)
    log.info("Token renewed manually, new TTL: %ss", ttl)
    return await token_info()


@app.get("/api/mounts")
async def list_mounts():
    mounts = await kv_mounts(force=True)
    return {"mounts": [{"name": k, "version": v} for k, v in sorted(mounts.items())]}


@app.get("/api/list")
async def list_keys(mount: str = Query(...), path: str = Query("")):
    ver = await mount_version(mount)
    p = clean_path(path)
    if p and not p.endswith("/"):
        p += "/"
    api = f"{mount}/metadata/{p}" if ver == 2 else f"{mount}/{p}"
    res = await bao("LIST", api, allow_404=True)
    keys = [] if res.get("_404") else (res.get("data") or {}).get("keys", [])
    return {"mount": mount, "path": p, "version": ver, "keys": sorted(keys, key=lambda k: (not k.endswith("/"), k.lower()))}


@app.get("/api/secret")
async def read_secret(mount: str = Query(...), path: str = Query(...), version: int | None = None):
    ver = await mount_version(mount)
    p = require_secret_path(path)
    if ver == 1:
        res = await bao("GET", f"{mount}/{p}", allow_404=True)
        if res.get("_404"):
            raise HTTPException(404, "Secret not found")
        return {"kv_version": 1, "data": res.get("data") or {}, "metadata": None}
    params = {"version": str(version)} if version else None
    res = await bao("GET", f"{mount}/data/{p}", params=params, allow_404=True)
    body = res.get("data") or {}
    meta = body.get("metadata")
    if res.get("_404") and not meta:
        raise HTTPException(404, "Secret not found")
    return {"kv_version": 2, "data": body.get("data"), "metadata": meta}


@app.get("/api/metadata")
async def read_metadata(mount: str = Query(...), path: str = Query(...)):
    ver = await mount_version(mount)
    p = require_secret_path(path)
    if ver == 1:
        return {"kv_version": 1, "metadata": None}
    res = await bao("GET", f"{mount}/metadata/{p}")
    return {"kv_version": 2, "metadata": (res or {}).get("data")}


@app.get("/api/search")
async def search(
    mount: str = Query(...),
    q: str = Query(..., min_length=1, max_length=200),
    folder: str = Query(""),
    limit: int = Query(50, ge=1, le=500),
    refresh: bool = False,
):
    """Search folder, secret and key names in the whole mount (never values)."""
    mount = mount.strip("/")
    ver = await mount_version(mount)
    if not q.strip():
        raise HTTPException(400, "Empty query")
    idx = await get_index(mount, ver, force=refresh)
    return {
        "kv_version": ver,
        **search_index(idx, q, clean_path(folder), limit),
        "indexed_secrets": len(idx.secrets),
        "unreadable_keys": sum(k is None for k in idx.secrets.values()),
        "denied_folders": idx.denied_folders,
    }


@app.post("/api/secret")
async def create_secret(payload: dict = Body(...)):
    mount = str(payload.get("mount", ""))
    ver = await mount_version(mount)
    p = require_secret_path(str(payload.get("path", "")))
    data = _validate_data(payload.get("data"))
    if ver == 2:
        try:
            res = await bao(
                "POST", f"{mount}/data/{p}", json={"options": {"cas": 0}, "data": data}
            )
        except HTTPException as exc:
            if exc.status_code == 400 and "check-and-set" in str(exc.detail):
                raise HTTPException(409, "Secret already exists") from exc
            raise
        await index_touch(mount, ver, p)
        return {"ok": True, "metadata": (res or {}).get("data")}
    existing = await bao("GET", f"{mount}/{p}", allow_404=True)
    if not existing.get("_404"):
        raise HTTPException(409, "Secret already exists")
    await bao("POST", f"{mount}/{p}", json=data)
    await index_touch(mount, ver, p)
    return {"ok": True}


@app.patch("/api/secret")
async def patch_secret(payload: dict = Body(...)):
    """JSON merge patch: keys with null value are removed."""
    mount = str(payload.get("mount", ""))
    ver = await mount_version(mount)
    p = require_secret_path(str(payload.get("path", "")))
    data = _validate_data(payload.get("data"), allow_null=True)
    cas = payload.get("cas")
    if ver == 2:
        body: dict[str, Any] = {"data": data}
        if cas is not None:
            body["options"] = {"cas": int(cas)}
        res = await bao(
            "PATCH", f"{mount}/data/{p}", json=body, content_type="application/merge-patch+json"
        )
        await index_touch(mount, ver, p)
        return {"ok": True, "metadata": (res or {}).get("data")}
    existing = await bao("GET", f"{mount}/{p}", allow_404=True)
    if existing.get("_404"):
        raise HTTPException(404, "Secret not found")
    merged = dict(existing.get("data") or {})
    for k, v in data.items():
        if v is None:
            merged.pop(k, None)
        else:
            merged[k] = v
    await bao("POST", f"{mount}/{p}", json=merged)
    await index_touch(mount, ver, p)
    return {"ok": True}


async def _read_latest(mount: str, ver: int, path: str) -> tuple[dict | None, int]:
    """Return (data, version) of the latest version. The data is None if there is no
    secret or its latest version is deleted. The version is 0 if there is none (and on v1)."""
    if ver == 1:
        res = await bao("GET", f"{mount}/{path}", allow_404=True)
        return (None if res.get("_404") else res.get("data") or {}), 0
    res = await bao("GET", f"{mount}/data/{path}", allow_404=True)
    body = res.get("data") or {}
    return body.get("data"), int((body.get("metadata") or {}).get("version") or 0)


async def _write_all(mount: str, ver: int, path: str, data: dict, cas: int) -> None:
    """Write the whole secret. Unlike a merge patch, this keeps nested values exactly."""
    if ver == 1:
        await bao("POST", f"{mount}/{path}", json=data)
    else:
        await bao("POST", f"{mount}/data/{path}", json={"options": {"cas": cas}, "data": data})


@app.post("/api/move")
async def move_keys(payload: dict = Body(...)):
    """Move keys of the latest version to another (new or existing) secret.

    The destination is written first, so a failure can leave the keys in both
    places but never loses them. If no key is left, the source is deleted (a soft
    delete of the latest version on v2).
    """
    mount = str(payload.get("mount", "")).strip("/")
    to_mount = str(payload.get("to_mount") or mount).strip("/")
    ver = await mount_version(mount)
    to_ver = await mount_version(to_mount)
    src = require_secret_path(str(payload.get("path", "")))
    dst = require_secret_path(str(payload.get("to_path", "")))
    keys = payload.get("keys")
    if not isinstance(keys, list) or not keys or not all(isinstance(k, str) and k for k in keys):
        raise HTTPException(400, "'keys' must be a non-empty list of key names")
    if (mount, src) == (to_mount, dst):
        raise HTTPException(400, "The destination is the same secret")

    data, version = await _read_latest(mount, ver, src)
    if data is None:
        raise HTTPException(404, "Secret not found, or its latest version is deleted")
    cas = payload.get("cas")
    if ver == 2 and cas is not None and int(cas) != version:
        raise HTTPException(409, "The secret was modified meanwhile. Reload and try again.")
    missing = [k for k in keys if k not in data]
    if missing:
        raise HTTPException(409, f"Not in the secret any more: {', '.join(missing)}")

    to_data, to_version = await _read_latest(to_mount, to_ver, dst)
    existing = [k for k in keys if k in (to_data or {})]
    if existing and payload.get("overwrite") is not True:
        raise HTTPException(409, f"Already exists at the destination: {', '.join(existing)}")
    merged = {**(to_data or {}), **{k: data[k] for k in keys}}
    try:
        await _write_all(to_mount, to_ver, dst, merged, to_version)
    except HTTPException as exc:
        if exc.status_code == 400 and "check-and-set" in str(exc.detail):
            raise HTTPException(409, "The destination was modified meanwhile. Try again.") from exc
        raise
    await index_touch(to_mount, to_ver, dst)

    rest = {k: v for k, v in data.items() if k not in keys}
    try:
        if rest and ver == 2:
            await bao(
                "PATCH",
                f"{mount}/data/{src}",
                json={"options": {"cas": version}, "data": dict.fromkeys(keys)},
                content_type="application/merge-patch+json",
            )
        else:
            # Neither a delete nor KV v1 has check-and-set: look again before the change.
            if await _read_latest(mount, ver, src) != (data, version):
                raise HTTPException(409, "the secret was modified meanwhile")
            if rest:
                await _write_all(mount, ver, src, rest, version)
            else:
                await bao("DELETE", f"{mount}/data/{src}" if ver == 2 else f"{mount}/{src}")
    except HTTPException as exc:
        raise HTTPException(
            exc.status_code,
            f"Copied to {to_mount}/{dst}, but not removed from {mount}/{src}: {exc.detail}",
        ) from exc
    await index_touch(mount, ver, src)
    return {"ok": True, "source_deleted": not rest}


@app.delete("/api/secret")
async def delete_secret(
    mount: str = Query(...),
    path: str = Query(...),
    mode: str = Query("latest", pattern="^(latest|versions|destroy|all)$"),
    versions: str = Query(""),
):
    """Delete a secret.

    mode=latest   soft delete latest version (v2) / delete (v1)
    mode=versions soft delete the given comma separated versions (v2)
    mode=destroy  permanently destroy the given versions (v2)
    mode=all      delete metadata and all versions permanently (v2) / delete (v1)
    """
    ver = await mount_version(mount)
    p = require_secret_path(path)
    if ver == 1:
        await bao("DELETE", f"{mount}/{p}")
        await index_touch(mount, ver, p)
        return {"ok": True}
    vers = [int(v) for v in versions.split(",") if v.strip().isdigit()]
    if mode == "latest":
        await bao("DELETE", f"{mount}/data/{p}")
    elif mode == "versions":
        if not vers:
            raise HTTPException(400, "versions required")
        await bao("POST", f"{mount}/delete/{p}", json={"versions": vers})
    elif mode == "destroy":
        if not vers:
            raise HTTPException(400, "versions required")
        await bao("POST", f"{mount}/destroy/{p}", json={"versions": vers})
    else:
        await bao("DELETE", f"{mount}/metadata/{p}")
    await index_touch(mount, ver, p)
    return {"ok": True}


@app.post("/api/undelete")
async def undelete(payload: dict = Body(...)):
    mount = str(payload.get("mount", ""))
    ver = await mount_version(mount)
    if ver != 2:
        raise HTTPException(400, "Undelete requires KV v2")
    p = require_secret_path(str(payload.get("path", "")))
    vers = [int(v) for v in payload.get("versions") or [] if str(v).isdigit()]
    if not vers:
        raise HTTPException(400, "versions required")
    await bao("POST", f"{mount}/undelete/{p}", json={"versions": vers})
    await index_touch(mount, ver, p)
    return {"ok": True}


# --------------------------------------------------------------------------- #
# Static frontend
# --------------------------------------------------------------------------- #
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


@app.get("/sw.js")
async def service_worker():
    """Served from the root, because the scope of a service worker is its own folder."""
    return FileResponse(
        STATIC_DIR / "sw.js", media_type="text/javascript", headers={"Cache-Control": "no-cache"}
    )


@app.get("/")
async def index():
    return FileResponse(STATIC_DIR / "index.html", headers={"Cache-Control": "no-cache"})
