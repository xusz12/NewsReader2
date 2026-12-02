from __future__ import annotations

import os
import shutil
import subprocess
import sys
import threading
import time


_cache = {}
_cache_lock = threading.Lock()
_cache_seconds = 30


def _account():
    return os.environ.get("NEWS_READER_KEYCHAIN_ACCOUNT", "").strip() or "newsreader-workbench"


KEYCHAIN_ACCOUNT = _account()


class SecretStoreError(RuntimeError):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def _ensure_keychain_available() -> None:
    if sys.platform != "darwin":
        raise SecretStoreError("keychain_unavailable")
    if not shutil.which("security"):
        raise SecretStoreError("keychain_unavailable")


def _run_security(args: list[str]) -> subprocess.CompletedProcess[str]:
    _ensure_keychain_available()
    try:
        return subprocess.run(
            ["security", *args],
            capture_output=True,
            text=True,
            check=False,
        )
    except Exception as exc:  # pragma: no cover - env-specific
        raise SecretStoreError("keychain_unavailable") from exc


def _lookup(service_name, *, read_value):
    account = _account()
    key = (account, service_name, read_value)
    with _cache_lock:
        now = time.monotonic()
        for expired in [k for k, (until, _) in _cache.items() if until <= now]:
            del _cache[expired]
        if key in _cache:
            return _cache[key][1]
        args = ["find-generic-password", "-a", account, "-s", service_name]
        result = _run_security(args + (["-w"] if read_value else []))
        if result.returncode not in (0, 44):
            raise SecretStoreError("read_failed" if read_value else "keychain_unavailable")
        present = result.returncode == 0
        until = time.monotonic() + _cache_seconds
        _cache[account, service_name, False] = (until, present)
        if read_value or not present:
            value = result.stdout.strip() if present else ""
            _cache[account, service_name, True] = (until, value or None)
        return _cache[key][1]


def has_secret(service_name: str) -> bool:
    return _lookup(service_name, read_value=False)


def read_secret(service_name: str) -> str | None:
    return _lookup(service_name, read_value=True)


def _invalidate(account, service_name):
    for read_value in (True, False):
        _cache.pop((account, service_name, read_value), None)


def write_secret(service_name: str, secret: str) -> None:
    if not isinstance(secret, str) or not secret.strip():
        raise SecretStoreError("empty_key")
    account = _account()
    with _cache_lock:
        result = _run_security(["add-generic-password", "-a", account, "-s", service_name, "-w", secret.strip(), "-U"])
        if result.returncode != 0:
            raise SecretStoreError("write_failed")
        _invalidate(account, service_name)


def delete_secret(service_name: str) -> None:
    account = _account()
    with _cache_lock:
        result = _run_security(["delete-generic-password", "-a", account, "-s", service_name])
        if result.returncode not in (0, 44):
            raise SecretStoreError("delete_failed")
        _invalidate(account, service_name)
