import hashlib
import json


class EditConflict(ValueError):
    def __init__(self, code, fields=()):
        super().__init__(code)
        self.fields = list(fields)


def library(conn):
    identity = conn.execute("SELECT identity FROM library_edits WHERE singleton=1").fetchone()[0]
    path = conn.execute("PRAGMA database_list").fetchone()[2]
    return hashlib.sha256(f"{identity}:{path}".encode()).hexdigest()


def check_library(conn, token):
    if token != library(conn):
        raise EditConflict("edit_library_changed")


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def snapshot(token, revision, values):
    return dict(library=token, revision=revision, fields={key: digest(value) for key, value in values.items()})


def verify(conn, base, revision, current, changes):
    changed = {key for key in changes if changes[key] != current[key]}
    if base is None:
        if changed:
            raise EditConflict("edit_base_required", sorted(changed))
        return False
    if (
        not isinstance(base, dict)
        or type(base.get("revision")) is not int
        or not isinstance(base.get("fields"), dict)
    ):
        raise EditConflict("edit_base_required")
    check_library(conn, base.get("library"))
    conflicts = [k for k in sorted(changed) if base["fields"].get(k) != digest(current[k])]
    if conflicts or base["revision"] > revision or base["revision"] < 0:
        raise EditConflict("edit_conflict", conflicts)
    return bool(changed)
