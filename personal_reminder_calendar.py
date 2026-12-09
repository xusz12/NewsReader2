from contextlib import closing
from datetime import date, datetime, time, timedelta

from feed_sources import register_feed_functions, visible_news_sql
from personal_assistant_tools import read_connection
import reader_sources
import report_reader

import personal_assistant_reminders as rules


def local_day(value):
    try:
        day = date.fromisoformat(value)
        if day.isoformat() == value:
            return datetime.combine(day, time.min, rules.BEIJING)
    except (TypeError, ValueError):
        pass
    raise ValueError("请填写有效的日历日期")


def view(conn, db, now, month, selected):
    today = now.astimezone(rules.BEIJING).date().isoformat()
    month = today[:7] if month is None else month
    first = local_day(month + "-01")
    try:
        start = first - timedelta(days=first.weekday())
        end = start + timedelta(days=42)
        windows = [(start, end)]
        if selected is not None:
            day = local_day(selected)
            if not start <= day < end:
                windows.append((day, day + timedelta(days=1)))
        return read_windows(conn, db, now, windows) | {"today": today, "month": month, "now": rules.stamp(now)}
    except OverflowError:
        raise ValueError("日期超出日历范围") from None


def read_windows(conn, db, now, windows):
    listing = rules.listing(conn) if conn is not None else {
        "reminders": [], "summary": {"active": 0, "paused": 0, "history": 0}}
    dates = {}
    extra = {}
    known = {item["id"] for item in listing["reminders"]}
    active = [item for item in listing["reminders"] if item["status"] == "active"]
    active.sort(key=lambda item: (item["pending_scheduled_for"] or item["next_run_at"] or "z", item["id"]))
    revisions = {item["id"]: item["revision"] for item in active}
    listing["reminders"] = active + [item for item in listing["reminders"] if item["status"] != "active"]
    years = rules.calendar(db) if any(item["next_run_at"] and item["schedule"]["kind"] == "trading_day" for item in active) else None
    for start, end in windows:
        for item in active:
            for slot, status in upcoming_slots(item, start, end, now, db, years):
                add_slot(dates, item["id"], slot, status)
        if conn is None:
            continue
        bounds = (rules.stamp(start), rules.stamp(end))
        condition = "FROM reminder_runs WHERE status!='discarded' AND scheduled_for>=? AND scheduled_for<?"
        missing = set()
        for key, stamp, status, revision in conn.execute("SELECT reminder_id,scheduled_for,status,captured_revision " + condition, bounds):
            if status == "running" and revisions.get(key) != revision:
                continue
            add_slot(dates, key, datetime.fromisoformat(stamp), status)
            if key not in known:
                missing.add(key)
        if missing:
            for row in conn.execute("SELECT * FROM reminders WHERE id IN (SELECT reminder_id " + condition + ")", bounds):
                if row["id"] in missing:
                    extra[row["id"]] = rules.public(row)
            known.update(missing)
    return listing | {"dates": dates, "historical": extra}


def upcoming_slots(item, start, end, now, db, years):
    if not item["next_run_at"]:
        return
    due = datetime.fromisoformat(item["next_run_at"])
    slot = datetime.fromisoformat(item["pending_scheduled_for"]) if item["pending_scheduled_for"] else due
    if start <= slot < end:
        yield slot, "snoozed" if item["snooze_until"] else "scheduled"
    after = max(due, slot, now, start - timedelta(microseconds=1))
    if item["schedule"]["kind"] == "once" or after >= end:
        return
    try:
        while (slot := rules.occurrence(item["schedule"], after, db, trading_years=years)) and slot < end:
            yield slot, "scheduled"
            after = slot
    except rules.CalendarUnavailable:
        return


def add_slot(dates, key, slot, status):
    local = slot.astimezone(rules.BEIJING)
    entries = dates.setdefault(local.date().isoformat(), {}).setdefault(key, {})
    entries[local.strftime("%H:%M")] = status


def history(conn, before_time, before_id):
    if not before_time or not before_id:
        raise ValueError("缺少历史提醒的分页位置")
    rows = list(rules.ended_rows(conn, before=(before_time, before_id), limit=rules.HISTORY_LIMIT + 1)) if conn is not None else []
    return {"reminders": [rules.public(row) for row in rows[:rules.HISTORY_LIMIT]],
            "more": len(rows) > rules.HISTORY_LIMIT}


RUN_PAGE = 12


def execution_page(conn, row, before=None, selected=None):
    condition = """r.reminder_id=? AND r.status!='discarded'
        AND (r.status!='running' OR (?='active' AND r.captured_revision=?))"""
    params = [row["id"], row["status"], row["revision"]]
    select = """SELECT r.scheduled_for,r.status,r.attempts,r.retry_at,
        CASE WHEN m.id IS NOT NULL THEN r.updated_at END AS delivered_at,
        jr.runtime,m.content FROM reminder_runs r LEFT JOIN job_reminders jr ON jr.job_id=r.job_id
        LEFT JOIN messages m ON m.job_id=r.job_id AND m.role='assistant' AND m.status='done' WHERE """ + condition
    cursor = ""
    if before is not None:
        when = datetime.fromisoformat(before)
        if when.tzinfo is None:
            raise ValueError("执行记录的分页时间无效")
        cursor = " AND r.scheduled_for<?"
        params.append(rules.stamp(when))
    rows = list(conn.execute(select + cursor + " ORDER BY r.scheduled_for DESC LIMIT ?", (*params, RUN_PAGE + 1)))
    result = {"runs": [dict(run) for run in rows[:RUN_PAGE]], "more": len(rows) > RUN_PAGE}
    if selected is not None:
        at = rules.local_input(selected)
        run = conn.execute(select + " AND r.scheduled_for>=? AND r.scheduled_for<? ORDER BY r.scheduled_for LIMIT 1",
                           (*params[:3], rules.stamp(at), rules.stamp(at + timedelta(minutes=1)))).fetchone()
        result["selected_run"] = dict(run) if run else None
    return result


def quote_target(db, quote, source_library=None):
    if not quote or quote["quote_source"] in ("idea", "user_message", "assistant_message") or not db.is_file():
        return None
    key, url = quote["item_id"], quote["url"]
    if not url and source_library != str(db.resolve()):
        return None
    with closing(read_connection(db)) as library:
        if key.startswith(report_reader.ID_PREFIX):
            report_id = key[len(report_reader.ID_PREFIX):]
            if url and url != report_reader.URL_PREFIX + report_id:
                return None
            row = library.execute("SELECT id,kind,title FROM periodic_reports WHERE id=? AND status='done'", (report_id,)).fetchone()
            return {"kind": "report", "item": dict(row)} if row else None
        register_feed_functions(library)
        source = {"ref": "quote", "id": key, "url": url}
        item = reader_sources.source_items(library, [source], visible_news_sql(by_id=True), match_by_id=not url).get("quote")
        return {"kind": "news", "item": item} if item else None
