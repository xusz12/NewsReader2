from datetime import datetime, time, timedelta, timezone
import json
import os
from pathlib import Path
import re
import uuid
from zoneinfo import ZoneInfo

from trading_calendar_data import read_years, trading_day


BEIJING = ZoneInfo("Asia/Shanghai")
OPEN = ("active", "paused")
HISTORY_LIMIT = 50
CALENDAR_WAIT = "等待交易日历"
SCHEDULE_KEYS = {
    "once": {"at"}, "daily": {"time"}, "workday": {"time"}, "trading_day": {"time"},
    "weekly": {"time", "weekdays"}, "interval": {"hours", "anchor"},
}


def initialize(conn):
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS reminders (
            id TEXT PRIMARY KEY, title TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('direct','agent')),
            instruction TEXT NOT NULL DEFAULT '', message_text TEXT NOT NULL DEFAULT '', schedule_json TEXT NOT NULL,
            snooze_until TEXT, auto_snooze_count INTEGER NOT NULL DEFAULT 0, first_scheduled_for TEXT, event_at TEXT,
            state_note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL CHECK(status IN ('active','paused','completed','cancelled','failed','missed')),
            revision INTEGER NOT NULL DEFAULT 1, next_run_at TEXT, pending_scheduled_for TEXT, schedule_from TEXT NOT NULL,
            last_scheduled_for TEXT, last_run_at TEXT, last_job_id TEXT, last_status TEXT NOT NULL DEFAULT '',
            last_error TEXT NOT NULL DEFAULT '', source_thread_id TEXT, source_message_id INTEGER REFERENCES messages(id),
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS reminders_due ON reminders(status,next_run_at);
        CREATE INDEX IF NOT EXISTS reminders_history ON reminders(updated_at DESC,id DESC) WHERE status NOT IN ('active','paused');
        CREATE TABLE IF NOT EXISTS reminder_runs (
            id TEXT PRIMARY KEY, reminder_id TEXT NOT NULL, scheduled_for TEXT NOT NULL, captured_revision INTEGER NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('running','done','failed','missed','discarded')), attempts INTEGER NOT NULL DEFAULT 1,
            retry_at TEXT, job_id TEXT, error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            UNIQUE(reminder_id,scheduled_for));
        CREATE INDEX IF NOT EXISTS reminder_runs_calendar ON reminder_runs(scheduled_for,reminder_id)
            WHERE status!='discarded';
        CREATE TABLE IF NOT EXISTS reminder_staged_ops (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
            op TEXT NOT NULL CHECK(op IN ('create','update','cancel')), reminder_id TEXT NOT NULL, base_revision INTEGER, payload_json TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS reminder_ops_job ON reminder_staged_ops(job_id,seq);
        CREATE TABLE IF NOT EXISTS job_reminders (
            job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE, reminder_id TEXT NOT NULL, reminder_title TEXT NOT NULL,
            scheduled_for TEXT NOT NULL, outcome TEXT NOT NULL DEFAULT 'done' CHECK(outcome IN ('running','done','failed','missed')),
            runtime TEXT);
        CREATE TABLE IF NOT EXISTS queued_chat (
            id INTEGER PRIMARY KEY CHECK(id=1), request_id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL, text TEXT NOT NULL,
            quote_json TEXT, selection_json TEXT NOT NULL, epoch INTEGER NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS thread_synced_messages (
            thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE, last_message_id INTEGER NOT NULL);
    """)
    if "runtime" not in {row[1] for row in conn.execute("PRAGMA table_info(job_reminders)")}:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("ALTER TABLE job_reminders ADD COLUMN runtime TEXT")


def migrate_queue_quotes(conn):
    column = conn.execute("SELECT hidden FROM pragma_table_xinfo('queued_chat') WHERE name='quotes_json'").fetchone()
    if column and column[0]:
        return
    if column:
        conn.execute("""UPDATE queued_chat SET selection_json=json_set(selection_json,'$.quotes',json(quotes_json))
                        WHERE quotes_json IS NOT NULL""")
        conn.execute("ALTER TABLE queued_chat DROP COLUMN quotes_json")
    conn.execute("""ALTER TABLE queued_chat ADD COLUMN quotes_json TEXT
                    GENERATED ALWAYS AS (json_extract(selection_json,'$.quotes')) VIRTUAL""")


def queued_quotes(row):
    if row["quotes_json"]:
        return json.loads(row["quotes_json"])
    return [json.loads(row["quote_json"])] if row["quote_json"] else []


def stamp(value):
    return value.astimezone(timezone.utc).isoformat(timespec="milliseconds")


def local_input(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}", value):
        raise ValueError("请填写北京时间 YYYY-MM-DD HH:MM")
    try:
        return datetime.strptime(value, "%Y-%m-%d %H:%M").replace(tzinfo=BEIJING)
    except ValueError:
        raise ValueError("北京时间无效") from None


def display(value):
    return datetime.fromisoformat(value).astimezone(BEIJING).strftime("%Y-%m-%d %H:%M")


def calendar(db):
    override = os.environ.get("NEWS_READER_TRADING_CALENDAR_PATH")
    try:
        return read_years(Path(__file__).parent / "reports/trading-calendar.json",
                          Path(db).parent / "trading-calendar-cache.json", Path(override).expanduser() if override else None)
    except (OSError, ValueError, TypeError, AttributeError):
        return {}


def normalize_schedule(rule):
    if not isinstance(rule, dict) or not isinstance(rule.get("kind"), str) or rule["kind"] not in SCHEDULE_KEYS:
        raise ValueError("请选择有效排期类型")
    kind = rule["kind"]
    required = SCHEDULE_KEYS[kind] | {"kind"}
    allowed = required if kind == "once" else required | {"until"}
    if not required <= rule.keys() <= allowed:
        raise ValueError("排期参数不完整或包含不适用的字段")
    rule = dict(rule)
    for name in ("at", "anchor", "until"):
        if name in rule:
            local_input(rule[name])
    if "time" in rule:
        local_input("2000-01-01 " + str(rule["time"]))
    if kind == "interval" and (type(rule["hours"]) is not int or not 2 <= rule["hours"] <= 24):
        raise ValueError("检查间隔须为 2–24 个整小时")
    if kind == "weekly":
        days = rule["weekdays"]
        if not isinstance(days, list) or not days or any(type(n) is not int or not 1 <= n <= 7 for n in days):
            raise ValueError("星期须为 1–7 的非空列表")
        rule["weekdays"] = sorted(set(days))
    return rule


class CalendarUnavailable(ValueError):
    pass


def occurrence(rule, reference, db, *, latest=False, trading_years=None):
    point = reference.astimezone(BEIJING)
    until = local_input(rule["until"]) if rule.get("until") else None
    if until and point >= until:
        if not latest:
            return None
        point = until
    kind = rule["kind"]
    if kind == "once":
        candidate = local_input(rule["at"])
    elif kind == "interval":
        anchor = local_input(rule["anchor"])
        step = timedelta(hours=rule["hours"])
        candidate = anchor + max(0, (point - anchor) // step + (0 if latest else 1)) * step
    else:
        candidate = datetime.combine(point.date(), time.fromisoformat(rule["time"]), BEIJING)
        step = timedelta(days=-1 if latest else 1)
        if (latest and candidate > point) or (not latest and candidate <= point):
            candidate += step
        years = calendar(db) if kind == "trading_day" and trading_years is None else trading_years
        while True:
            if until and candidate > until:
                return None
            day = candidate.date()
            if kind == "trading_day":
                matches = trading_day(day, years)
                if matches is None:
                    raise CalendarUnavailable(f"{CALENDAR_WAIT}（{day.year} 年）")
            elif kind == "weekly":
                matches = day.isoweekday() in rule["weekdays"]
            else:
                matches = kind == "daily" or day.isoweekday() <= 5
            if matches:
                break
            candidate += step
    if (latest and candidate > point) or (not latest and candidate <= point) or (until and candidate > until):
        return None
    return candidate


def plan_next(row, reference, db):
    row.update(schedule_from=stamp(reference), pending_scheduled_for=None, snooze_until=None, next_run_at=None)
    try:
        nxt = occurrence(json.loads(row["schedule_json"]), reference, db)
    except CalendarUnavailable as exc:
        row["last_error"] = str(exc)
        return
    if row.get("last_error", "").startswith(CALENDAR_WAIT):
        row["last_error"] = ""
    if nxt is None:
        row["status"] = "completed"
    else:
        row["next_run_at"] = stamp(nxt)


def clean_text(value, limit, required=False):
    if not isinstance(value, str) or len(value.strip()) > limit or (required and not value.strip()):
        raise ValueError(f"提醒内容须为{'1' if required else '0'}–{limit} 字")
    return value.strip()


def describe(rule):
    kind = rule["kind"]
    if kind == "once":
        return "单次 " + rule["at"]
    if kind == "interval":
        return f"每 {rule['hours']} 小时，从 {rule['anchor']} 起"
    label = {"daily": "每天", "workday": "周一至周五", "trading_day": "A 股交易日"}.get(kind)
    if kind == "weekly":
        label = "每周" + "、".join("一二三四五六日"[n-1] for n in rule["weekdays"])
    return label + " " + rule["time"]


def public(row):
    data = dict(row)
    data.pop("auto_snooze_count", None)
    data.pop("first_scheduled_for", None)
    rule = json.loads(data.pop("schedule_json"))
    return data | {"schedule": rule, "schedule_text": describe(rule),
                   "next_run_beijing": display(data["next_run_at"]) if data.get("next_run_at") else None}


def job_context(conn, job_id):
    row = conn.execute("""SELECT j.thread_id,j.status,j.stop_requested,r.reminder_id
        FROM jobs j LEFT JOIN job_reminders r ON r.job_id=j.id WHERE j.id=?""", (job_id,)).fetchone()
    if not row or row["status"] != "running" or row["stop_requested"]:
        raise ValueError("这轮回复已停止或中断，无法写入")
    return row


def overlay(conn, job_id=None):
    items = {r["id"]: dict(r) for r in conn.execute("SELECT * FROM reminders WHERE status IN ('active','paused')")}
    if job_id:
        for op in conn.execute("SELECT * FROM reminder_staged_ops WHERE job_id=? ORDER BY seq", (job_id,)):
            key = op["reminder_id"]
            if op["base_revision"] is not None and items.get(key, {}).get("revision") != op["base_revision"]:
                raise ValueError("提醒已被修改，请重新读取")
            items[key] = items.get(key, {}) | json.loads(op["payload_json"])
    return items


def ended_rows(conn, *, before=None, limit=HISTORY_LIMIT):
    cursor = " AND (updated_at,id)<(?,?)" if before else ""
    return conn.execute("""SELECT * FROM reminders WHERE status NOT IN ('active','paused')""" + cursor +
                        " ORDER BY updated_at DESC,id DESC LIMIT ?", (*(before or ()), limit))


def listing(conn, status="all", job_id=None):
    if status not in ("all", "history", *OPEN):
        raise ValueError("提醒筛选无效")
    items = list(overlay(conn, job_id).values())
    running = {row[0] for row in conn.execute("""SELECT r.reminder_id FROM jobs j JOIN job_reminders r ON r.job_id=j.id
        WHERE j.status IN ('queued','running') AND r.outcome='running'""")}
    active = sorted((r for r in items if r["status"] == "active"), key=lambda r: (r["next_run_at"] or "z", r["id"]))
    paused = sorted((r for r in items if r["status"] == "paused"), key=lambda r: r["updated_at"], reverse=True)
    history = [r for r in items if r["status"] not in OPEN]
    total_history = len(history) + conn.execute("SELECT count(*) FROM reminders WHERE status NOT IN ('active','paused')").fetchone()[0]
    if status in ("all", "history"):
        history.extend(dict(r) for r in ended_rows(conn))
        history.sort(key=lambda r: (r["updated_at"], r["id"]), reverse=True)
        history = history[:HISTORY_LIMIT]
    groups = {"active": active, "paused": paused, "history": history}
    rows = active + paused + history if status == "all" else groups[status]
    return {"reminders": [public(r) | {"running": r["id"] in running} for r in rows],
            "summary": {"active": len(active), "paused": len(paused), "history": total_history}}


def change(existing, args, at, db):
    row = dict(existing)
    for name, limit in (("title",120), ("instruction",4000), ("message_text",4000), ("state_note",4000)):
        if name in args:
            row[name] = clean_text(args[name], limit, name == "title" or
                                   name == ("instruction" if row["mode"] == "agent" else "message_text"))
    rule = normalize_schedule(args["schedule"]) if "schedule" in args else json.loads(row["schedule_json"])
    row["schedule_json"] = json.dumps(rule, ensure_ascii=False, sort_keys=True)
    if "event_at" in args:
        row["event_at"] = None if args["event_at"] == "" and "schedule_json" in existing else args["event_at"]
    event = local_input(row["event_at"]) if row.get("event_at") is not None else None
    until = local_input(rule["until"]) if "until" in rule else None
    if event and rule["kind"] != "once" and (not until or until > event):
        raise ValueError("周期准备提醒需确认截止时间，且不能晚于事项发生时间")
    status = args.get("status", row["status"])
    if status not in (*OPEN, "completed", "cancelled"):
        raise ValueError("提醒状态无效")
    resume = row["status"] == "paused" and status == "active"
    clear_snooze = "snooze_until" in args and args["snooze_until"] in (None, "")
    row["status"] = status
    if "schedule" in args or resume:
        if rule["kind"] == "once" and local_input(rule["at"]) <= at and not args.get("snooze_until"):
            raise ValueError("原定时刻已过，请先改为将来的时间")
        plan_next(row, at, db)
        if row["status"] == "completed" and not args.get("snooze_until"):
            if not resume or rule["kind"] == "once":
                raise ValueError("截止前没有可执行时刻")
            status = "completed"
        row["status"] = status
    elif clear_snooze and row.get("snooze_until") and status == "active":
        reference = datetime.fromisoformat(row["schedule_from"]) if rule["kind"] == "once" else at
        plan_next(row, reference, db)
        status = row["status"]
    if "snooze_until" in args and not clear_snooze:
        target = local_input(args["snooze_until"])
        if status != "active" or target <= at or (until and target > until) or (event and target > event):
            raise ValueError("顺延时刻须在将来且在事项及截止时间以内")
        row.update(snooze_until=args["snooze_until"], next_run_at=stamp(target), pending_scheduled_for=None)
    new_timing = resume or {"schedule", "event_at", "snooze_until"}.intersection(args)
    if status == "active" and new_timing and event and row.get("next_run_at") and datetime.fromisoformat(row["next_run_at"]) > event:
        raise ValueError("事项时间不能早于计划提醒时刻")
    if status != "active":
        row.update(next_run_at=None, snooze_until=None, pending_scheduled_for=None)
    row.update(revision=existing.get("revision", 0) + 1, updated_at=stamp(at))
    return row


def insert_row(conn, table, data):
    columns = ",".join(data)
    placeholders = ",".join("?" for _ in data)
    conn.execute(f"INSERT INTO {table} ({columns}) VALUES ({placeholders})", tuple(data.values()))


def update_row(conn, key, data):
    if "pending_scheduled_for" in data and data["pending_scheduled_for"] is None:
        conn.execute("""UPDATE reminder_runs SET status='discarded',retry_at=NULL,updated_at=COALESCE(?,updated_at)
            WHERE reminder_id=? AND status='running' AND retry_at IS NOT NULL""", (data.get("updated_at"), key))
    columns = ",".join(f"{name}=?" for name in data)
    conn.execute(f"UPDATE reminders SET {columns} WHERE id=?", (*data.values(), key))


def stage(conn, job_id, name, args, at, db):
    job = job_context(conn, job_id)
    own = job["reminder_id"]
    items = overlay(conn, job_id)
    fields = {"title", "instruction", "message_text", "schedule", "event_at", "state_note"}
    if name == "reminder_schedule":
        if own or args.keys() - (fields | {"mode"}):
            raise ValueError("本轮不能创建此提醒")
        if sum(r["status"] in OPEN for r in items.values()) >= 20:
            raise ValueError("最多同时保留 20 条启用或暂停的提醒")
        mode = args.get("mode")
        if mode not in ("agent", "direct"):
            raise ValueError("请选择提醒模式")
        clean_text(args.get("title"), 120, True)
        clean_text(args.get("instruction" if mode == "agent" else "message_text"), 4000, True)
        if "schedule" not in args:
            raise ValueError("请提供提醒排期")
        user = conn.execute("SELECT id FROM messages WHERE job_id=? AND role='user'", (job_id,)).fetchone()
        if not user:
            raise ValueError("需要原委托消息")
        key = "rem_" + uuid.uuid4().hex
        base = {"id": key, "mode": mode, "status": "active", "created_at": stamp(at), "state_note": "",
                "instruction": "", "message_text": "", "source_thread_id": job["thread_id"], "source_message_id": user[0]}
        row = change(base, args, at, db)
        delta, revision, op = row, None, "create"
    else:
        key = args.get("reminder_id")
        if own and own != key:
            raise ValueError("定时轮只能修改自身提醒")
        base = items.get(key)
        if not base or base["status"] not in OPEN:
            raise ValueError("提醒不存在或已结束")
        if name == "reminder_cancel":
            outcome = args.get("outcome", "cancelled")
            if args.keys() - {"reminder_id", "outcome"} or outcome not in ("cancelled", "completed"):
                raise ValueError("无效的结单状态")
            patch, op = {"status": outcome}, "cancel"
        else:
            patch = {k:v for k,v in args.items() if k != "reminder_id"}
            allowed = {"state_note"} if own else fields | {"snooze_until", "status"}
            if not patch or patch.keys() - allowed or ("status" in patch and patch["status"] not in OPEN):
                raise ValueError("本轮不能修改这些提醒字段")
            op = "update"
        row = change(base, patch, at, db)
        delta = {k:v for k,v in row.items() if v != base.get(k)}
        revision = base["revision"]
    conn.execute("INSERT INTO reminder_staged_ops(job_id,op,reminder_id,base_revision,payload_json) VALUES(?,?,?,?,?)",
                 (job_id, op, key, revision, json.dumps(delta, ensure_ascii=False)))
    return public(row)


def apply_staged(conn, job_id):
    ops = conn.execute("SELECT * FROM reminder_staged_ops WHERE job_id=? ORDER BY seq", (job_id,)).fetchall()
    for op in ops:
        data = json.loads(op["payload_json"])
        if op["op"] == "create":
            if conn.execute("SELECT COUNT(*) FROM reminders WHERE status IN ('active','paused')").fetchone()[0] >= 20:
                raise ValueError("最多同时保留 20 条启用或暂停的提醒")
            insert_row(conn, "reminders", data)
        else:
            key = op["reminder_id"]
            current = conn.execute("SELECT revision FROM reminders WHERE id=?", (key,)).fetchone()
            if not current or current[0] != op["base_revision"]:
                raise ValueError("提醒已被修改，请重新读取")
            update_row(conn, key, data)
    conn.execute("DELETE FROM reminder_staged_ops WHERE job_id=?", (job_id,))
