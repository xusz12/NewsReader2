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


def quote_targets(db, quotes, source_library=None, assistant=None, *, idea_loader=None):
    targets = [None] * len(quotes)
    news = {True: [], False: []}
    reports, messages, ideas = {}, {}, {}
    same_library = source_library == str(db.resolve())
    for i, quote in enumerate(quotes):
        key, url, source = quote["item_id"], quote["url"], quote["quote_source"]
        if source in ("user_message", "assistant_message"):
            messages[i] = key.removeprefix("message:")
        elif source == "idea":
            if idea_loader and same_library and key != "standalone:draft":
                ideas[i] = key
        elif url or same_library:
            if key.startswith(report_reader.ID_PREFIX):
                report = key[len(report_reader.ID_PREFIX):]
                if not url or url == report_reader.URL_PREFIX + report:
                    reports[i] = report
            else:
                news[not url].append({"ref": i, "id": key, "url": url})
    if assistant is not None and messages:
        rows = assistant.execute(f"""SELECT id,thread_id,role FROM messages WHERE status='done'
            AND id IN ({','.join('?' for _ in messages)})""", list(messages.values()))
        by_id = {str(row["id"]): dict(row) for row in rows}
        for i, key in messages.items():
            if key in by_id and quotes[i]["quote_source"] == by_id[key]["role"] + "_message":
                targets[i] = {"kind": "message", "item": by_id[key]}
    if not (reports or ideas or any(news.values())) or not db.is_file():
        return targets
    with closing(read_connection(db)) as library:
        register_feed_functions(library)
        for match_id, sources in news.items():
            if sources:
                items = reader_sources.source_items(library, sources, visible_news_sql(by_id=True), match_by_id=match_id)
                for i, item in items.items():
                    targets[i] = {"kind": "news", "item": item}
        if reports:
            rows = library.execute(f"""SELECT id,kind,title FROM periodic_reports WHERE status='done'
                AND id IN ({','.join('?' for _ in reports)})""", list(reports.values()))
            records = {row["id"]: dict(row) for row in rows}
            for i, key in reports.items():
                if key in records:
                    targets[i] = {"kind": "report", "item": records[key]}
        if ideas:
            records = {row["idea_id"]: row for row in idea_loader(library, "unlinked", "default", list(ideas.values()))}
            for i, key in ideas.items():
                if key in records:
                    targets[i] = {"kind": "idea", "item": records[key]}
    return targets


def quote_target(db, quote, source_library=None):
    return quote_targets(db, [quote], source_library)[0] if quote else None
