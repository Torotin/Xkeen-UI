"""Routing-related API routes as a Flask Blueprint."""
from __future__ import annotations

import os
import json
import urllib.request
import urllib.error

from flask import Blueprint, request, jsonify, current_app
from typing import Any, Callable, Dict, Optional

from routes_remotefs import _local_allowed_roots, _local_resolve


# --- core.log helpers (never fail) ---
try:
    from services.logging_setup import core_logger as _get_core_logger
    _CORE_LOGGER = _get_core_logger()
except Exception:
    _CORE_LOGGER = None


def _core_log(level: str, msg: str, **extra) -> None:
    if _CORE_LOGGER is None:
        return
    try:
        if extra:
            try:
                tail = ", ".join(f"{k}={v}" for k, v in extra.items())
            except Exception:
                tail = repr(extra)
            full = f"{msg} | {tail}"
        else:
            full = msg
        fn = getattr(_CORE_LOGGER, str(level or "info").lower(), None)
        if callable(fn):
            fn(full)
        else:
            _CORE_LOGGER.info(full)
    except Exception:
        pass


def _apply_local_metadata_best_effort(dst_path: str, st0: os.stat_result | None) -> None:
    if st0 is None:
        return
    try:
        mode = int(getattr(st0, 'st_mode', 0) or 0) & 0o7777
        if mode:
            try:
                os.chmod(dst_path, mode)
            except Exception:
                pass
        try:
            uid = int(getattr(st0, 'st_uid', -1))
            gid = int(getattr(st0, 'st_gid', -1))
            if uid >= 0 and gid >= 0:
                os.chown(dst_path, uid, gid)
        except Exception:
            pass
    except Exception:
        return


def _download_to_file(url: str, tmp_path: str, max_bytes: int | None) -> int:
    req = urllib.request.Request(url, headers={"User-Agent": "Xkeen-UI"})
    with urllib.request.urlopen(req, timeout=45) as resp:
        status = getattr(resp, "status", None)
        if isinstance(status, int) and status >= 400:
            raise RuntimeError(f"http_{status}")
        try:
            length = resp.headers.get("Content-Length")
            if length is not None and max_bytes is not None and int(length) > max_bytes:
                raise RuntimeError("size_limit")
        except ValueError:
            pass

        total = 0
        with open(tmp_path, "wb") as f:
            while True:
                chunk = resp.read(256 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if max_bytes is not None and total > max_bytes:
                    raise RuntimeError("size_limit")
                f.write(chunk)
    return total



def error_response(message: str, status: int = 400, *, ok: bool | None = None, **extra) -> Any:
    """Return a JSON error response for this blueprint.

    Mirrors ``app.api_error`` format: at least ``{"error": ...}``,
    optionally with ``"ok": False`` when ``ok`` is explicitly passed.
    """
    payload: Dict[str, Any] = {"error": message}
    if ok is not None:
        payload["ok"] = ok
    if extra:
        payload.update(extra)
    return jsonify(payload), status



def create_routing_blueprint(
    ROUTING_FILE: str,
    ROUTING_FILE_RAW: str,
    load_json: Callable[[str, Dict[str, Any]], Optional[Dict[str, Any]]],
    strip_json_comments_text: Callable[[str], str],
    restart_xkeen: Callable[..., bool],
) -> Blueprint:
    """Create blueprint with /api/routing endpoints.

    All heavy lifting is still done by the original helper functions and
    constants passed in from app.py.
    """
    bp = Blueprint("routing", __name__)

    @bp.get("/api/routing")
    def api_get_routing() -> Any:
        """Return routing config as raw text with comments if available.

        Selection rules:

        - If both ROUTING_FILE and ROUTING_FILE_RAW exist:
          - If ROUTING_FILE is newer than ROUTING_FILE_RAW (edited externally),
            return ROUTING_FILE.
          - Otherwise return ROUTING_FILE_RAW.
        - If only ROUTING_FILE_RAW exists, return it.
        - Else, read ROUTING_FILE and return a pretty-printed JSON.

        Additionally, disable HTTP caching so the editor always gets fresh data.
        """
        def _no_cache(resp: Any) -> Any:
            # Avoid stale data due to browser/proxy caching.
            try:
                resp.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
                resp.headers["Pragma"] = "no-cache"
                resp.headers["Expires"] = "0"
            except Exception:
                pass
            return resp

        raw_exists = os.path.exists(ROUTING_FILE_RAW)
        main_exists = os.path.exists(ROUTING_FILE)

        # If the main JSON was edited outside of the UI after JSONC was created,
        # show the main file to avoid the UI "sticking" to the older *.jsonc.
        if raw_exists and main_exists:
            try:
                st_raw = os.stat(ROUTING_FILE_RAW)
                st_main = os.stat(ROUTING_FILE)
                raw_mtime_ns = getattr(st_raw, "st_mtime_ns", int(st_raw.st_mtime * 1_000_000_000))
                main_mtime_ns = getattr(st_main, "st_mtime_ns", int(st_main.st_mtime * 1_000_000_000))
                if main_mtime_ns > raw_mtime_ns:
                    with open(ROUTING_FILE, "r", encoding="utf-8") as f:
                        text = f.read()
                    return _no_cache(current_app.response_class(text, mimetype="application/json"))
            except Exception:
                # Any failure -> fall back to the normal preference order.
                pass

        # Prefer raw file with comments if it exists
        if raw_exists:
            try:
                with open(ROUTING_FILE_RAW, "r", encoding="utf-8") as f:
                    raw = f.read()
                return _no_cache(current_app.response_class(raw, mimetype="application/json"))
            except FileNotFoundError:
                pass

        # Fallback: pretty-print cleaned JSON from main file
        data = load_json(ROUTING_FILE, default={})
        if data is None:
            text = ""
        else:
            text = json.dumps(data, ensure_ascii=False, indent=2)
        return _no_cache(current_app.response_class(text, mimetype="application/json"))


    @bp.post("/api/routing")
    def api_set_routing() -> Any:
        """Accept raw routing JSON with comments, validate it and save.

        - Raw body (with comments) is saved to ROUTING_FILE_RAW.
        - Cleaned JSON (without comments) is written to ROUTING_FILE for xkeen/xray.
        """
        raw_bytes = request.get_data(cache=False)
        try:
            raw_text = raw_bytes.decode("utf-8")
        except UnicodeDecodeError:
            try:
                raw_text = raw_bytes.decode("utf-8", errors="replace")
            except Exception:
                return jsonify({"ok": False, "error": "cannot decode body as utf-8"}), 400

        if not raw_text.strip():
            return jsonify({"ok": False, "error": "empty body"}), 400

        # Remove comments and validate JSON
        cleaned = strip_json_comments_text(raw_text)
        try:
            obj = json.loads(cleaned)
        except Exception as e:
            return jsonify({"ok": False, "error": f"invalid json: {e}"}), 400

        # Save raw text (with comments)
        try:
            d_raw = os.path.dirname(ROUTING_FILE_RAW)
            if d_raw and not os.path.isdir(d_raw):
                os.makedirs(d_raw, exist_ok=True)
            with open(ROUTING_FILE_RAW, "w") as f:
                f.write(raw_text)
        except Exception as e:
            return jsonify({"ok": False, "error": f"failed to write raw file: {e}"}), 500

        # Save cleaned JSON for xkeen/xray
        try:
            d = os.path.dirname(ROUTING_FILE)
            if d and not os.path.isdir(d):
                os.makedirs(d, exist_ok=True)
            tmp_path = ROUTING_FILE + ".tmp"
            with open(tmp_path, "w") as f:
                json.dump(obj, f, ensure_ascii=False, indent=2)
            os.replace(tmp_path, ROUTING_FILE)
        except Exception as e:
            return jsonify({"ok": False, "error": f"failed to write routing file: {e}"}), 500

        restart_arg = request.args.get("restart", None)
        restart_flag = True
        if restart_arg is not None:
            restart_arg = restart_arg.strip().lower()
            restart_flag = restart_arg in ("1", "true", "yes", "on", "y")
        restarted = restart_flag and restart_xkeen(source="routing")
        _core_log("info", "routing.save", restarted=bool(restarted), restart_flag=bool(restart_flag), remote_addr=str(request.remote_addr or ""))

        return jsonify({"ok": True, "restarted": restarted}), 200

    @bp.post("/api/routing/dat/update")
    def api_update_dat() -> Any:
        data = request.get_json(silent=True) or {}
        path = str(data.get("path") or "").strip()
        url = str(data.get("url") or "").strip()
        kind = str(data.get("kind") or "").strip().lower()

        if not path:
            return error_response("path_required", 400, ok=False)
        if not url:
            return error_response("url_required", 400, ok=False)
        if not (url.startswith("http://") or url.startswith("https://")):
            return error_response("bad_url", 400, ok=False)
        if not path.lower().endswith(".dat"):
            return error_response("path_must_end_with_dat", 400, ok=False)

        try:
            roots = _local_allowed_roots()
            rp = _local_resolve(path, roots)
        except PermissionError as e:
            return error_response(str(e), 403, ok=False)

        max_mb_raw = str(os.getenv("XKEEN_MAX_DAT_MB", "128") or "128").strip()
        try:
            max_mb = int(float(max_mb_raw))
        except Exception:
            max_mb = 128
        max_bytes = None if max_mb <= 0 else max_mb * 1024 * 1024

        parent = os.path.dirname(rp)
        if parent and not os.path.isdir(parent):
            try:
                os.makedirs(parent, exist_ok=True)
            except Exception as e:
                return error_response(f"mkdir_failed: {e}", 500, ok=False)

        st0 = None
        try:
            if os.path.exists(rp):
                st0 = os.stat(rp)
        except Exception:
            st0 = None

        tmp_path = rp + ".tmp"
        try:
            size = _download_to_file(url, tmp_path, max_bytes)
            os.replace(tmp_path, rp)
            _apply_local_metadata_best_effort(rp, st0)
        except RuntimeError as e:
            try:
                if os.path.exists(tmp_path):
                    os.remove(tmp_path)
            except Exception:
                pass
            msg = str(e) or ""
            if msg == "size_limit":
                return error_response("size_limit", 413, ok=False, max_mb=max_mb)
            return error_response("download_failed", 400, ok=False, details=msg)
        except (urllib.error.URLError, urllib.error.HTTPError) as e:
            try:
                if os.path.exists(tmp_path):
                    os.remove(tmp_path)
            except Exception:
                pass
            return error_response(f"download_failed: {e}", 400, ok=False)
        except Exception as e:
            try:
                if os.path.exists(tmp_path):
                    os.remove(tmp_path)
            except Exception:
                pass
            return error_response(f"download_failed: {e}", 400, ok=False)

        _core_log("info", "routing.dat_update", kind=kind, path=rp, url=url, size=size, remote_addr=str(request.remote_addr or ""))
        return jsonify({"ok": True, "path": rp, "size": size}), 200

    return bp
