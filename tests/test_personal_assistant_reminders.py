from datetime import datetime, timedelta
import json
import sqlite3
import subprocess
import sys
import threading
import uuid

import pytest
from flask import Flask

from personal_assistant import Service, register
import personal_assistant_reminders as rules
import personal_assistant_tools as tools
import personal_reminder_calendar
import news_versions
from test_personal_assistant import service, send, wait_done


QUOTE = {"item_id":"n1", "title":"会议公告", "url":"https://example.test/meeting", "quote_text":"周四公布议程",
         "quote_source":"original", "quote_paragraph":2}


def once(title="会议提醒", mode="direct", at="2026-11-27 09:00", **kwargs):
    text = {"message_text":"带上资料。"} if mode == "direct" else {"instruction":"查公告与准备清单"}
    return {"title":title, "mode":mode, "schedule":{"kind":"once","at":at}, **text, **kwargs}


class Scenario:
    def __init__(self, service):
        self.service = service
        self.at = rules.local_input("2026-11-27 08:00")
        service.scheduler.clock = lambda: self.at

    def book(self, *items, quotes=None):
        keys = []
        def runner(**args):
            server = self.tools(args["job_id"])
            for item in items:
                keys.append(server.call("reminder_schedule", item)["id"])
            assert len(server.call("reminder_list", {})["reminders"]) >= len(items)
            return "已按约定建立提醒。"
        self.service.runner = runner
        thread = self.service.send("main", "请跟进会议并提醒我准备。", str(uuid.uuid4()), quotes=quotes or [QUOTE])["thread"]["id"]
        assert wait_done(self.service, thread)["job"]["status"] == "done"
        return keys

    def tools(self, job):
        return tools.ToolServer(self.service.db_path(), self.service.workspace, self.service.state_db, job)

    def tick(self, at):
        self.at = rules.local_input(at)
        self.service.scheduler.drain(wait=True)

    def rows(self, query, *args):
        with self.service.connect() as conn:
            return [dict(row) for row in conn.execute(query, args)]

    def reminder(self, key):
        return self.rows("SELECT * FROM reminders WHERE id=?", key)[0]


@pytest.fixture
def scenario(service, monkeypatch):
    result = Scenario(service)
    class FixedTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return result.at.astimezone(tz)
    monkeypatch.setattr(tools, "datetime", FixedTime)
    return result


@pytest.mark.parametrize("schedule,start,next_at", [
    ({"kind":"once","at":"2026-11-29 09:00"}, "2026-11-27 09:00","2026-11-29 09:00"),
    ({"kind":"daily","time":"09:00"}, "2026-11-27 09:00","2026-11-28 09:00"),
    ({"kind":"workday","time":"09:00"}, "2026-11-27 09:00","2026-11-30 09:00"),
    ({"kind":"weekly","weekdays":[4,1,4],"time":"09:00"}, "2026-11-27 09:00","2026-11-30 09:00"),
    ({"kind":"interval","hours":3,"anchor":"2026-11-27 09:15"}, "2026-11-27 12:15","2026-11-27 15:15"),
    ({"kind":"interval","hours":24,"anchor":"2026-12-01 09:15"}, "2026-11-27 12:15","2026-12-01 09:15"),
])
def test_calendar_slots(tmp_path, schedule, start, next_at):
    rule = rules.normalize_schedule(schedule)
    if rule["kind"] == "weekly":
        assert rule["weekdays"] == [1,4]
    assert rules.occurrence(rule, rules.local_input(start), tmp_path) == rules.local_input(next_at)
    assert rules.occurrence(rule, rules.local_input(next_at), tmp_path, latest=True) == rules.local_input(next_at)


@pytest.mark.parametrize("rule", [{"kind":"interval","hours":v,"anchor":"2026-11-27 10:00"} for v in [1,25,2.5,True]] +
                         [{"kind":"weekly","weekdays":[0],"time":"10:00"}, {"kind":"daily","time":"9:00"},
                          {"kind":"once","at":"2026-02-30 03:00"}])
def test_invalid_schedule(rule):
    with pytest.raises(ValueError):
        rules.normalize_schedule(rule)


def test_trading_day_waits_for_local_calendar_and_resumes(scenario, tmp_path, monkeypatch):
    path = tmp_path / "override.json"
    path.write_text("{}")
    monkeypatch.setenv("NEWS_READER_TRADING_CALENDAR_PATH", str(path))
    key, = scenario.book(once(schedule={"kind":"trading_day","time":"09:00"}))
    row = scenario.reminder(key)
    assert row["next_run_at"] is None and "2026 年" in row["last_error"]
    scenario.tick("2026-11-30 10:00")
    assert not scenario.rows("SELECT * FROM reminder_runs")
    path.write_text(json.dumps({"2026":{"closed_ranges":[["2026-11-30","2026-11-30"]]}}))
    scenario.tick("2026-11-30 10:01")
    row = scenario.reminder(key)
    assert rules.display(row["last_scheduled_for"]) == "2026-11-27 09:00"
    assert rules.display(row["next_run_at"]) == "2026-12-01 09:00" and not row["last_error"]


def test_calendar_view_projects_only_planned_beijing_slots(scenario, tmp_path, monkeypatch):
    trading = tmp_path / "calendar.json"
    trading.write_text(json.dumps({"2026": {"closed_ranges": [["2026-12-01", "2026-12-01"]]}}))
    monkeypatch.setenv("NEWS_READER_TRADING_CALENDAR_PATH", str(trading))
    once_id, weekly, interval, market, paused = scenario.book(
        once(at="2026-11-30 22:00", event_at="2026-12-02 10:00"),
        once(schedule={"kind":"weekly", "time":"09:00", "weekdays":[1], "until":"2026-12-07 09:00"}),
        once(schedule={"kind":"interval", "anchor":"2026-11-30 23:00", "hours":2, "until":"2026-12-01 05:00"}),
        once(schedule={"kind":"trading_day", "time":"10:00", "until":"2026-12-03 10:00"}),
        once(at="2026-12-03 12:00"))
    service = scenario.service
    service.manage_reminder(paused, "pause")
    with service.connect() as conn:
        row = rules.change(scenario.reminder(once_id), {"snooze_until":"2026-12-01 00:15"}, scenario.at, service.db_path())
        rules.update_row(conn, once_id, row)
    def read(month, day=None):
        with service.connect() as conn:
            result = personal_reminder_calendar.view(conn, service.db_path(), scenario.at, month, day)
            assert conn.total_changes == 0
            return result
    result = read("2026-12")
    assert result["today"] == "2026-11-27"
    assert result["summary"] == {"active":4, "paused":1, "history":0}
    dates = result["dates"]
    assert dates["2026-11-30"].keys() == {weekly, interval, market}
    assert dates["2026-12-01"] == {once_id:{"00:15":"snoozed"}, interval:dict.fromkeys(["01:00","03:00","05:00"], "scheduled")}
    assert dates["2026-12-02"] == {market:{"10:00":"scheduled"}}
    assert dates["2026-12-07"] == {weekly:{"09:00":"scheduled"}}
    assert "2026-12-14" not in dates and all(paused not in entries for entries in dates.values())
    assert read("2027-02", "2026-12-01")["dates"] == {"2026-12-01":dates["2026-12-01"]}
    with pytest.raises(ValueError):
        read("2026-13")
    scenario.tick("2026-12-01 00:16")
    recorded = read("2026-12")["dates"]["2026-12-01"]
    assert recorded[once_id] == {"00:15":"done"}
    assert list(recorded[interval]) == ["01:00","03:00","05:00"]


def test_reminder_detail_pages_actual_deliveries_and_resolves_original_quote(scenario, monkeypatch):
    s = scenario.service
    key, plain = scenario.book(once(mode="agent", schedule={"kind":"daily","time":"09:00"}), once())
    s.runner = lambda **args: "**当时的议程**"
    for day in range(1, 16):
        scenario.tick(f"2026-12-{day:02} 09:02")
    with s.connect() as conn:
        source_id = scenario.reminder(key)["source_message_id"]
        conn.execute("UPDATE message_quote_items SET item_id='old-id',url='https://example.com/news' WHERE message_id=? AND seq=0", (source_id,))
        conn.execute("UPDATE message_quotes SET item_id='old-id',url='https://example.com/news' WHERE message_id=?", (source_id,))
        conn.execute("UPDATE reminders SET state_note='今天的核查进展' WHERE id=?", (key,))
    with sqlite3.connect(s.db_path()) as conn:
        news_versions.install_schema(conn)
    monkeypatch.setenv("NEWS_READER_PERSONAL_ASSISTANT_DIR", str(s.root))
    app = Flask(__name__)
    register(app, s.db_path, s.settings)
    client = app.test_client()
    path = "/api/personal-assistant/reminders/"
    data = client.get(path + key, query_string={"at":"2026-12-01 09:00"}).get_json()
    assert data["reminder"]["state_note"] == "今天的核查进展"
    assert len(data["runs"]) == personal_reminder_calendar.RUN_PAGE and data["more"]
    assert data["selected_run"] not in data["runs"]
    assert data["selected_run"]["content"] == "**当时的议程**" and data["selected_run"]["runtime"] == "codex"
    assert rules.display(data["selected_run"]["delivered_at"]) == "2026-12-01 09:02"
    assert data["source"]["id"] == source_id and data["source"]["quote"]["quote_text"] == QUOTE["quote_text"]
    assert data["target"]["item"]["id"] == "n1" and data["target"]["kind"] == "news"
    messages = client.get("/api/personal-assistant/threads/" + data["source"]["thread_id"], query_string={"message":source_id}).json
    assert messages["messages"][-1]["id"] == source_id and messages["messages"][-1]["role"] == "user"
    more = client.get(path + key, query_string={"before":data["runs"][-1]["scheduled_for"]}).json
    assert len(more["runs"]) == 3 and not more["more"] and more["runs"][-1] == data["selected_run"]
    assert client.get(path + key, query_string={"at":"2026-12-31 09:00"}).json["selected_run"] is None
    assert client.get(path + plain).json["runs"][0]["runtime"] is None
    assert client.get(path + "missing").status_code == 404
    assert client.get(path + key + "?before=bad").status_code == 400
    assert personal_reminder_calendar.quote_target(s.db_path(), QUOTE) is None
    id_only = QUOTE | {"url":""}
    assert personal_reminder_calendar.quote_target(s.db_path(), id_only, str(s.db_path()))["item"]["id"] == "n1"
    assert personal_reminder_calendar.quote_target(s.db_path(), id_only, "another library") is None


def test_direct_catchup_receipts_and_missed_once(scenario):
    s = scenario.service
    fixed, daily, event = scenario.book(once(), once("进展", schedule={"kind":"daily","time":"09:00"}),
        once("会前清单", "agent", schedule={"kind":"daily","time":"09:30","until":"2026-11-29 11:00"},
             event_at="2026-11-29 12:00"))
    def unexpected(**args):
        pytest.fail("fixed and expired reminders may not start OAR")
    s.runner = unexpected
    scenario.tick("2026-11-30 10:00")
    scenario.tick("2026-11-30 10:01")
    assert scenario.reminder(fixed)["status"] == "completed"
    assert rules.display(scenario.reminder(daily)["last_scheduled_for"]) == "2026-11-30 09:00"
    assert rules.display(scenario.reminder(daily)["next_run_at"]) == "2026-12-01 09:00"
    expired = scenario.reminder(event)
    assert (expired["status"],expired["next_run_at"]) == ("missed",None)
    snap = s.snapshot("main")
    assert [m["role"] for m in snap["messages"]] == ["user","assistant","assistant","assistant","assistant"]
    assert all(m["status"] == "done" for m in snap["messages"])
    delivered = [m for m in snap["messages"] if m.get("reminder")]
    assert len(delivered) == 3
    late, = [m for m in delivered if m["reminder"]["id"] == event]
    assert "2026-11-29 12:00" in late["content"] and late["reminder"]["outcome"] == "missed"
    assert [m["content"] for m in delivered if m is not late] == ["带上资料。"] * 2
    assert s.reply_notice() == delivered[-1]["job_id"]
    for m in delivered:
        target = json.loads(scenario.rows("SELECT target FROM browser_push_events WHERE kind='personal_reply' AND event_key=?", m["job_id"])[0]["target"])
        assert target["message_id"] == m["id"] and s.snapshot(target["id"], message_id=m["id"])["messages"][-1] == m
    assert s.reply_notice(delivered[-1]["job_id"]) is None


@pytest.mark.parametrize("code,attempts", [("oar_auth_required",1), ("pi_model_not_selected",1), ("oar_overloaded",2)])
def test_final_failure_reuses_slot_and_delivers(scenario, code, attempts):
    key, = scenario.book(once(mode="agent"))
    s = scenario.service
    if code == "pi_model_not_selected":
        s.save_profile(s.profile() | {"runtime":"pi","pi":{"provider":"","model":""}})
    def fail(**args):
        raise RuntimeError(code)
    s.runner = fail
    scenario.tick("2026-11-27 09:00")
    if attempts == 2:
        assert len(s.snapshot("main")["messages"]) == 2
        run, = scenario.rows("SELECT * FROM reminder_runs")
        assert run["attempts"] == 1 and rules.display(run["retry_at"]) == "2026-11-27 09:01"
        scenario.at += timedelta(seconds=59)
        s.scheduler.drain(wait=True)
        assert scenario.rows("SELECT * FROM reminder_runs") == [run]
    scenario.tick("2026-11-27 09:01")
    scenario.tick("2026-11-27 09:15")
    run, = scenario.rows("SELECT * FROM reminder_runs")
    assert run["attempts"] == attempts and rules.display(run["scheduled_for"]) == "2026-11-27 09:00"
    assert run["status"] == "failed" and not run["retry_at"]
    snap = s.snapshot("main")
    reply = snap["messages"][-1]
    assert len(snap["messages"]) == 3 and snap["job"]["kind"] == "reminder"
    assert reply["status"] == "done" and reply["reminder"]["outcome"] == "failed"
    assert s.error_text(code) in reply["content"] and "09:00" in reply["content"]
    assert s.reply_notice() == reply["job_id"] and s.reply_notice(reply["job_id"]) is None
    assert len(scenario.rows("SELECT * FROM browser_push_events WHERE event_key=?",reply["job_id"])) == 1
    assert scenario.reminder(key)["status"] == "failed"


def test_scoped_tools_isolated_session_and_replay(scenario):
    s = scenario.service
    interval = {"kind":"interval","hours":2,"anchor":"2026-11-27 09:00"}
    own, other = scenario.book(once(mode="agent",schedule=interval), once("稍后",at="2026-11-28 09:00"))
    source = scenario.reminder(own)["source_message_id"]
    def lookup(**args):
        assert args["state_dir"] == s.root / "runtime" / "_reminders" / args["job_id"]
        args["state_dir"].mkdir(parents=True)
        assert all(text in args["build_prompt"](False) for text in ("请跟进会议", QUOTE["quote_text"], "长期记忆"))
        server = scenario.tools(args["job_id"])
        names = {t["name"] for t in server.tools}
        assert {"reminder_cancel","reminder_update","reminder_list"} <= names
        assert names.isdisjoint({"memory_write","reminder_schedule"})
        schema = next(t["inputSchema"] for t in server.tools if t["name"] == "reminder_update")
        assert set(schema["properties"]) == set(schema["required"]) == {"reminder_id", "state_note"}
        assert schema["additionalProperties"] is False
        for name, body in [("memory_write",{"path":"notes/test.md","revision":"","content":"test","source_message_ids":[source]}),
                           ("reminder_schedule",once()), ("reminder_update",{"reminder_id":other,"state_note":"changed"}),
                           ("reminder_cancel",{"reminder_id":other}), ("reminder_update",{"reminder_id":own,"title":"changed"}),
                           ("reminder_update",{"reminder_id":own,"schedule":{"kind":"daily","time":"16:30"}}),
                           ("reminder_update",{"reminder_id":own,"snooze_until":"2026-11-27 12:15"}),
                           ("reminder_update",{"reminder_id":own,"state_note":"不应生效","snooze_until":"2026-11-27 12:15"})]:
            with pytest.raises(ValueError):
                server.call(name,body)
        assert not scenario.rows("SELECT * FROM reminder_staged_ops WHERE job_id=?",args["job_id"])
        server.call("reminder_update",{"reminder_id":own,"state_note":"公告尚未发布"})
        assert server.call("reminder_list",{})["reminders"][0]["state_note"] == "公告尚未发布"
        return "公告尚未发布。"
    s.runner = lookup
    scenario.tick("2026-11-27 09:00")
    snap = s.snapshot("main")
    assert snap["messages"][-1]["content"] == "公告尚未发布。"
    assert rules.display(scenario.reminder(own)["next_run_at"]) == "2026-11-27 11:00"
    assert not list((s.root/"runtime"/"_reminders").iterdir())
    prompts = []
    def chat(**args):
        prompts.append(args["build_prompt"](True))
        return "已核对。"
    s.runner = chat
    for text in ["刚才查到了什么？","明白了"]:
        thread = send(s,text)
        assert wait_done(s,thread)["job"]["status"] == "done"
    assert "公告尚未发布。" in prompts[0] and "公告尚未发布。" not in prompts[1]
    def close(**args):
        assert "公告尚未发布" in args["build_prompt"](False)
        scenario.tools(args["job_id"]).call("reminder_cancel",{"reminder_id":own,"outcome":"completed"})
        return "公告已发布，跟进结束。"
    s.runner = close
    scenario.tick("2026-11-27 11:00")
    assert scenario.reminder(own)["status"] == "completed"


@pytest.mark.parametrize("action", ["pause","delete"])
def test_inflight_revision_discards_and_queue_has_priority(scenario, action):
    s = scenario.service
    own, other = scenario.book(once(mode="agent"), once("第二项",at="2026-11-27 09:01"))
    s.scheduler.drain(wait=True)
    started = threading.Event()
    release = threading.Event()
    def run(**args):
        if args["state_dir"].parent.name == "_reminders":
            scenario.tools(args["job_id"]).call("reminder_update", {"reminder_id":own,"state_note":"迟到记录"})
            started.set()
            assert release.wait(5)
            return "迟到汇报"
        assert args["profile"]["runtime"] == "codex"
        assert "「排队后改名」" in args["system_instructions"]
        return "优先回复"
    s.runner = run
    scenario.at = rules.local_input("2026-11-27 09:02")
    worker = threading.Thread(target=s.scheduler.drain)
    worker.start()
    try:
        assert started.wait(3)
        snap = s.stop("main")
        assert not snap["job"]["stop_requested"] and snap["job"]["kind"] == "reminder"
        assert snap["job"]["runtime"] == "codex"
        cursor = snap["messages"][-1]["id"]
        req = str(uuid.uuid4())
        queued = s.send("main","排队提问",req,quote=QUOTE)
        assert queued["queued_chat"]["quote"] == QUOTE and queued["messages"] == snap["messages"]
        assert s.send("main","排队提问",req,quote=QUOTE)["queued_chat"] == queued["queued_chat"]
        with pytest.raises(ValueError):
            s.send("main","不同",req)
        with pytest.raises(RuntimeError, match="assistant_busy"):
            send(s,"多发")
        assert s.stop("main", str(uuid.uuid4()))["queued_chat"] == queued["queued_chat"]
        withdrawn = s.stop("main", req)
        assert withdrawn["queued_chat"] is None and withdrawn["cancelled_request_id"] == req
        assert s.stop("main", req)["cancelled_request_id"] is None
        next_request = str(uuid.uuid4())
        s.send("main","再次排队",next_request)
        assert s.stop("main")["cancelled_request_id"] == next_request
        req = str(uuid.uuid4())
        s.send("main","排队提问",req,quote=QUOTE)
        s.save_profile(s.profile() | {"name":"排队后改名","runtime":"pi","pi":{"model":"a","provider":"b"}})
        s.manage_reminder(own,action)
        with s.connect() as conn:
            calendar = personal_reminder_calendar.view(conn, s.db_path(), scenario.at, "2026-11", None)
            assert calendar["dates"]["2026-11-27"] == {other: {"09:01": "scheduled"}}
    finally:
        release.set()
        worker.join(5)
    assert not worker.is_alive()
    assert scenario.reminder(own)["status"] == ("paused" if action == "pause" else "cancelled")
    assert not scenario.reminder(own)["state_note"]
    assert scenario.rows("SELECT status FROM reminder_runs WHERE reminder_id=?",own) == [{"status":"discarded"}]
    delta = s.snapshot("main",after=cursor)
    assert delta["after"] == cursor and not delta["queued_chat"]
    assert [m["content"] for m in delta["messages"]] == ["排队提问","优先回复","带上资料。"]
    assert delta["messages"][0]["quote"] == QUOTE and delta["job"]["reminder"]["id"] == other
    assert not scenario.rows("SELECT * FROM browser_push_events WHERE event_key=?",snap["job"]["id"])


def test_initialization_waits_without_creating_storage(tmp_path):
    code = """
import pathlib,sys,threading
from personal_assistant import Service
root = pathlib.Path(sys.argv[1])
service = Service(root,lambda:root,lambda:{})
ready = threading.Event()
original = service.scheduler.condition.wait
def observed(timeout=None):
    ready.set()
    assert timeout is None
    return original(timeout)
service.scheduler.condition.wait = observed
service.start()
service.start()
assert ready.wait(3) and not root.exists()
assert sum(t.name=='personal-assistant-scheduler' for t in threading.enumerate()) == 1
"""
    subprocess.run([sys.executable,"-c",code,str(tmp_path/"personal-assistant")],check=True,timeout=8)


def test_opening_empty_calendar_keeps_assistant_uninitialized(tmp_path, monkeypatch):
    root = tmp_path / "unused-assistant"
    monkeypatch.setenv("NEWS_READER_PERSONAL_ASSISTANT_DIR", str(root))
    app = Flask(__name__)
    register(app, lambda: tmp_path / "news.sqlite3", lambda: {})
    client = app.test_client()
    url = "/api/personal-assistant/reminders/calendar"
    data = client.get(url).json
    assert data["month"] == data["today"][:7] and data["dates"] == {} and data["reminders"] == []
    assert client.get(url + "?month=2026-13").status_code == 400
    assert client.get(url + "?day=2026-02-30").status_code == 400
    assert client.get(url + "?before_id=id").status_code == 400
    assert not root.exists()



@pytest.mark.parametrize("outcome", ["failed","stopped","conflict"])
def test_chat_operations_commit_together(scenario, outcome):
    s = scenario.service
    key, = scenario.book(once())
    def runner(**kwargs):
        server = scenario.tools(kwargs["job_id"])
        server.call("reminder_schedule",once("新提醒"))
        server.call("reminder_update",{"reminder_id":key,"title":"新标题"})
        if outcome == "conflict":
            s.manage_reminder(key,"pause")
        elif outcome == "stopped":
            s.stop("main")
        else:
            raise RuntimeError("assistant_failed")
        return "本轮结束"
    s.runner = runner
    thread = send(s,"更新约定")
    snap = wait_done(s,thread)
    assert snap["job"]["status"] == ("stopped" if outcome == "stopped" else "failed")
    assert len(scenario.rows("SELECT id FROM reminders")) == 1
    assert scenario.reminder(key)["title"] == "会议提醒"
    assert not scenario.rows("SELECT * FROM reminder_staged_ops")


def test_event_confirmation_capacity_and_manual_snooze_until_deadline(scenario):
    s = scenario.service
    def chat(**kwargs):
        assert "先询问是否截止" in kwargs["system_instructions"]
        server = scenario.tools(kwargs["job_id"])
        for options in [{},{"until":"2026-12-01 09:01"}]:
            with pytest.raises(ValueError,match="截止"):
                server.call("reminder_schedule",once(event_at="2026-12-01 09:00",schedule={"kind":"daily","time":"09:00",**options}))
        for i in range(20):
            server.call("reminder_schedule",once(str(i)))
        with pytest.raises(ValueError,match="20"):
            server.call("reminder_schedule",once("第21条"))
        return "已记录"
    s.runner = chat
    assert wait_done(s,send(s))["job"]["status"] == "done"
    row = scenario.rows("SELECT * FROM reminders LIMIT 1")[0]
    limited = rules.change(row,{"schedule":{"kind":"daily","time":"09:00","until":"2026-11-27 14:00"}},scenario.at,s.db_path())
    assert rules.change(limited,{"snooze_until":"2026-11-27 14:00"},scenario.at,s.db_path())["snooze_until"] == "2026-11-27 14:00"
    with pytest.raises(ValueError):
        rules.change(limited,{"snooze_until":"2026-11-27 14:01"},scenario.at,s.db_path())


def test_pause_resume_and_one_time_override(scenario):
    s = scenario.service
    periodic, expired = scenario.book(once(schedule={"kind":"daily","time":"09:00"}),once("单次"))
    for key in (periodic,expired):
        s.manage_reminder(key,"pause")
    scenario.tick("2026-11-30 10:00")
    s.manage_reminder(periodic,"resume")
    with pytest.raises(ValueError,match="将来"):
        s.manage_reminder(expired,"resume")
    assert rules.display(scenario.reminder(periodic)["next_run_at"]) == "2026-12-01 09:00"
    def chat(**kwargs):
        scenario.tools(kwargs["job_id"]).call("reminder_update",{"reminder_id":periodic,"snooze_until":"2026-12-01 11:15"})
        return "这一次改到 11:15。"
    s.runner = chat
    assert wait_done(s,send(s))["job"]["status"] == "done"
    scenario.tick("2026-12-01 10:00")
    assert not scenario.rows("SELECT * FROM reminder_runs")
    scenario.tick("2026-12-01 11:15")
    row = scenario.reminder(periodic)
    assert not row["snooze_until"] and rules.display(row["next_run_at"]) == "2026-12-02 09:00"


@pytest.mark.parametrize("layout", ["current", "rollback", "stored_column"])
def test_power_loss_recovers_queued_quote_and_only_one_retry(scenario, tmp_path, layout):
    s = scenario.service
    key, = scenario.book(once(mode="agent"))
    scenario.at = rules.local_input("2026-11-27 09:00")
    with s.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        first = s.scheduler.claim(conn)
        legacy_snooze = {"snooze_until":"2026-11-27 12:00", "auto_snooze_count":1,
                         "next_run_at":rules.stamp(rules.local_input("2026-11-27 12:00"))}
        conn.execute("""INSERT INTO reminder_staged_ops(job_id,op,reminder_id,base_revision,payload_json)
            VALUES(?,'update',?,?,?)""", (first["job_id"],key,first["captured_revision"],json.dumps(legacy_snooze)))
    request = str(uuid.uuid4())
    quotes = [QUOTE, QUOTE | {"quote_text":"第二段会议原话"}]
    queued = s.send("main","断电时已发送的问题",request,quotes=quotes)["queued_chat"]
    assert queued["quotes"] == quotes and queued["quote"] == QUOTE
    with pytest.raises(ValueError):
        s.send("main","断电时已发送的问题",request,quotes=[QUOTE])
    backup = tmp_path/"restored"
    backup.mkdir()
    with s.connect() as conn, sqlite3.connect(backup/"assistant.sqlite3") as copy:
        conn.backup(copy)
        stored = copy.execute("SELECT quote_json,quotes_json FROM queued_chat").fetchone()
        assert json.loads(stored[0]) == QUOTE and json.loads(stored[1]) == quotes
        if layout == "rollback":
            request_id, thread_id, text, quote_json, selection_json, epoch, created_at = copy.execute(
                "SELECT request_id,thread_id,text,quote_json,selection_json,epoch,created_at FROM queued_chat").fetchone()
            selection = json.loads(selection_json)
            selection.pop("quotes")
            copy.execute("DELETE FROM queued_chat")
            copy.execute("INSERT INTO queued_chat VALUES(1,?,?,?,?,?,?,?)",
                         (request_id,thread_id,text,quote_json,json.dumps(selection),epoch,created_at))
            assert copy.execute("SELECT quotes_json FROM queued_chat").fetchone() == (None,)
        elif layout == "stored_column":
            copy.execute("ALTER TABLE queued_chat DROP COLUMN quotes_json")
            copy.execute("ALTER TABLE queued_chat ADD COLUMN quotes_json TEXT")
            copy.execute("UPDATE queued_chat SET selection_json=json_remove(selection_json,'$.quotes'),quotes_json=?", (stored[1],))
        index, = conn.execute("SELECT sql FROM sqlite_master WHERE name='one_active_turn'").fetchone()
        assert "UNIQUE INDEX one_active_turn ON jobs((1)) WHERE status IN ('queued','running')" in index
        assert conn.execute("SELECT COUNT(*) FROM jobs WHERE status IN ('queued','running')").fetchone()[0] == 1
    restarted = Service(backup,s.db_path,s.settings,lambda **kwargs:"恢复后回复")
    restarted.scheduler.clock = lambda:scenario.at
    snap = restarted.snapshot("main")
    assert snap["queued_chat"] is None and snap["job"]["error"] == "assistant_restarted"
    assert [(m["role"],m["status"]) for m in snap["messages"][-2:]] == [("user","done"),("assistant","failed")]
    assert snap["messages"][-2]["quote"] == QUOTE and snap["messages"][-2]["quotes"] == ([QUOTE] if layout == "rollback" else quotes)
    assert snap["messages"][-2]["content"] == "断电时已发送的问题"
    assert not any(m.get("reminder") for m in snap["messages"])
    scenario.at += timedelta(minutes=1)
    with restarted.connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        assert not conn.execute("SELECT 1 FROM reminder_staged_ops").fetchone()
        assert conn.execute("SELECT snooze_until FROM reminders WHERE id=?", (key,)).fetchone()[0] is None
        retry = restarted.scheduler.claim(conn)
    assert (retry["id"],retry["scheduled_for"],retry["attempts"]) == (first["id"],first["scheduled_for"],2)
    again = Service(backup,s.db_path,s.settings,lambda **kwargs:"恢复后回复")
    again.scheduler.clock = lambda:scenario.at
    snap = again.snapshot("main")
    assert snap["job"]["reminder"]["outcome"] == "failed"
    assert "应用已重启" in snap["messages"][-1]["content"]
    with again.connect() as conn:
        assert conn.execute("SELECT status FROM reminders WHERE id=?",(key,)).fetchone()[0] == "failed"
        assert conn.execute("SELECT COUNT(*) FROM reminder_runs").fetchone()[0] == 1
    again.send("main",None,str(uuid.uuid4()),retry_job=request)
    assert wait_done(again,snap["thread"]["id"])["job"]["status"] == "done"


def test_missing_calendar_year_does_not_hold_other_reminders(scenario, tmp_path, monkeypatch):
    path = tmp_path/"calendar.json"
    path.write_text(json.dumps({"2026":{"closed_ranges":[]}}))
    monkeypatch.setenv("NEWS_READER_TRADING_CALENDAR_PATH",str(path))
    trading, other = scenario.book(once(schedule={"kind":"trading_day","time":"09:00"}),once(at="2027-01-04 14:00"))
    scenario.tick("2027-01-04 14:00")
    assert scenario.reminder(other)["status"] == "completed"
    assert "2027 年" in scenario.reminder(trading)["last_error"]
    assert scenario.reminder(trading)["next_run_at"] is None


def test_background_service_wakes_for_existing_schedule_without_a_chat(scenario):
    key, = scenario.book(once())
    code = """
import sys,time
from pathlib import Path
from personal_assistant import Service
import personal_assistant_reminders as rules
from settings import default_app_settings
root,db,key=sys.argv[1:]
s=Service(root, lambda: Path(db), default_app_settings)
s.scheduler.clock=lambda: rules.local_input('2026-11-27 09:01')
s.start()
for _ in range(120):
    with s.connect() as c:
        row=c.execute('SELECT status FROM reminders WHERE id=?',(key,)).fetchone()
    if row[0]=='completed':
        assert s.snapshot('main')['messages'][-1]['content']=='带上资料。'
        break
    time.sleep(.02)
else:
    raise AssertionError('scheduler did not deliver')
"""
    subprocess.run([sys.executable,"-c",code,str(scenario.service.root),str(scenario.service.db_path()),key],check=True,timeout=6)

def test_failed_recurring_run_advances_and_finite_backlog_delivers_only_latest(scenario):
    s = scenario.service
    failed, ended = scenario.book(
        once("每日查进展","agent",schedule={"kind":"daily","time":"09:00"}),
        once("短期准备",schedule={"kind":"daily","time":"09:15","until":"2026-11-29 10:00"}))
    def unavailable(**kwargs):
        raise RuntimeError("oar_auth_required")
    s.runner = unavailable
    scenario.tick("2026-11-30 12:00")
    row = scenario.reminder(failed)
    assert (row["status"], row["last_status"]) == ("active","failed")
    assert rules.display(row["next_run_at"]) == "2026-12-01 09:00"
    row = scenario.reminder(ended)
    assert row["status"] == "completed" and rules.display(row["last_scheduled_for"]) == "2026-11-29 09:15"
    assert len(scenario.rows("SELECT * FROM reminder_runs")) == 2

def test_original_request_stays_idempotent_after_repeated_chat_retries(service):
    def transient(**kwargs):
        raise RuntimeError("assistant_timeout")
    service.runner = transient
    first, second, third = (str(uuid.uuid4()) for _ in range(3))
    thread = send(service, "同一问题", request_id=first, quote=QUOTE)
    assert wait_done(service, thread)["job"]["status"] == "failed"
    service.send("main", None, second, retry_job=first)
    assert wait_done(service, thread)["job"]["status"] == "failed"
    service.runner = lambda **kwargs:"成功"
    service.send("main", None, third, retry_job=second)
    snap = wait_done(service,thread)
    assert service.send("main","同一问题",first,quote=QUOTE)["messages"] == snap["messages"]
    assert service.send("main",None,second,retry_job=first)["messages"] == snap["messages"]
    with pytest.raises(ValueError,match="不同内容"):
        service.send("main","另一个问题",first,quote=QUOTE)
    with pytest.raises(ValueError,match="不同内容"):
        service.send("main",None,third,retry_job=first)


def test_unpublished_once_reports_and_finishes_without_an_extra_check(scenario):
    key, = scenario.book(once(mode="agent"))
    requested = "2026-11-27 11:30"
    def follow(**args):
        with pytest.raises(ValueError, match="本轮不能修改"):
            scenario.tools(args["job_id"]).call("reminder_update", {"reminder_id": key, "snooze_until": requested})
        return "公告延期，发布日期待定。"
    s = scenario.service
    s.runner = follow
    scenario.tick("2026-11-27 09:00")
    reply = s.snapshot("main")["messages"][-1]
    assert reply["content"] == "公告延期，发布日期待定。" and reply["reminder"]["outcome"] == "done"
    assert s.reply_notice() == reply["job_id"]
    row = scenario.reminder(key)
    assert row["status"] == "completed" and row["next_run_at"] is None and row["snooze_until"] is None
    scenario.tick(requested)
    assert s.snapshot("main")["messages"][-1] == reply
    assert len(scenario.rows("SELECT id FROM reminder_runs WHERE reminder_id=?", key)) == 1


@pytest.mark.parametrize("empty", [None, ""])
def test_chat_clears_timing_fields_without_replacing_the_schedule(scenario, empty):
    schedule = {"kind": "daily", "time": "09:00", "until": "2026-12-01 09:00"}
    key, = scenario.book(once(mode="agent", schedule=schedule, event_at="2026-12-01 12:00"))

    def edit(**args):
        server = scenario.tools(args["job_id"])
        schema = next(t["inputSchema"]["properties"] for t in server.tools if t["name"] == "reminder_update")
        for field in ("event_at", "snooze_until"):
            assert schema[field]["type"] == ["string", "null"]
        server.call("reminder_update", {"reminder_id": key, "snooze_until": "2026-11-29 13:00"})
        updated = server.call("reminder_update", {"reminder_id": key, "event_at": empty})
        assert updated["event_at"] is None and updated["snooze_until"] == "2026-11-29 13:00"
        updated = server.call("reminder_update", {"reminder_id": key, "snooze_until": empty})
        assert updated["next_run_beijing"] == "2026-11-27 09:00" and updated["schedule"] == schedule
        return "已恢复原排期"

    s = scenario.service
    s.runner = edit
    assert wait_done(s, send(s))["job"]["status"] == "done"
    assert scenario.reminder(key)["snooze_until"] is None and scenario.reminder(key)["event_at"] is None
    def follow(**args):
        server = scenario.tools(args["job_id"])
        for field in ("event_at", "snooze_until"):
            with pytest.raises(ValueError):
                server.call("reminder_update", {"reminder_id": key, field: empty})
        return "完成检查"
    s.runner = follow
    scenario.tick("2026-11-27 09:00")
    assert scenario.reminder(key)["last_status"] == "done"


def test_listing_and_purge_keep_delivered_messages_and_push_targets(scenario, monkeypatch):
    service = scenario.service
    sent, future = scenario.book(once(), once("下一次", at="2026-11-28 16:00"))
    scenario.tick("2026-11-27 09:00")
    state = service.snapshot("main")
    message = state["messages"][-1]
    assert state["job"]["runtime"] is None
    template = scenario.reminder(sent)
    with service.connect() as conn:
        for i in range(55):
            rules.insert_row(conn, "reminders", template | {"id": f"archive-{i:02}", "updated_at": rules.stamp(scenario.at + timedelta(seconds=i+1))})
    monkeypatch.setenv("NEWS_READER_PERSONAL_ASSISTANT_DIR", str(service.root))
    app = Flask(__name__)
    register(app, service.db_path, service.settings)
    client = app.test_client()
    api = "/api/personal-assistant/reminders"
    for data in (client.get(api).json, scenario.tools(None).call("reminder_list", {})):
        assert data["summary"] == {"active": 1, "paused": 0, "history": 56}
        assert [r["id"] for r in data["reminders"]] == [future] + [f"archive-{i:02}" for i in range(54, 4, -1)]
    calendar = client.get(api + "/calendar?month=2026-11").get_json()
    assert calendar["dates"]["2026-11-27"][sent] == {"09:00": "done"}
    assert calendar["historical"][sent]["message_text"] == "带上资料。"
    last = calendar["reminders"][-1]
    older = client.get(api + "/calendar", query_string={"before_time": last["updated_at"], "before_id": last["id"]}).json
    assert not older["more"]
    assert [r["id"] for r in older["reminders"]] == [f"archive-{i:02}" for i in range(4, -1, -1)] + [sent]
    response = client.delete(api + "/" + sent)
    assert response.status_code == 200 and response.json["summary"]["history"] == 55
    assert not scenario.rows("SELECT * FROM reminder_runs WHERE reminder_id=?", sent)
    assert service.snapshot("main", message_id=message["id"])["messages"][-1] == message
    assert service.snapshot("main")["job"]["reminder"]["id"] == sent
    target = json.loads(scenario.rows("SELECT target FROM browser_push_events WHERE event_key=?", message["job_id"])[0]["target"])
    assert target["message_id"] == message["id"] and service.reply_notice() == message["job_id"]
    def cancel(**args):
        server = scenario.tools(args["job_id"])
        server.call("reminder_cancel", {"reminder_id": future})
        data = server.call("reminder_list", {"status": "history"})
        assert data["summary"]["history"] == 56 and len(data["reminders"]) == 50
        assert any(r["id"] == future for r in data["reminders"])
        return "已取消"
    scenario.at += timedelta(days=1)
    service.runner = cancel
    assert wait_done(service, send(service))["job"]["status"] == "done"
    assert client.delete(api + "/" + future, json={"expected_status": "active"}).status_code == 409
    assert scenario.reminder(future)["status"] == "cancelled"
    assert client.delete(api + "/" + future, json={"expected_status": "cancelled"}).status_code == 200
    assert not scenario.rows("SELECT * FROM reminders WHERE id=?", future)


def test_purged_inflight_reminder_is_discarded_after_restart(scenario):
    s = scenario.service
    key, = scenario.book(once(mode="agent"))
    scenario.at = rules.local_input("2026-11-27 09:00")
    with s.connect() as conn:
        run = s.scheduler.claim(conn)
    s.manage_reminder(key, "delete", "active")
    assert scenario.reminder(key)["status"] == "cancelled"
    s.manage_reminder(key, "delete", "cancelled")
    restored = Service(s.root, s.db_path, s.settings)
    snap = restored.snapshot("main")
    assert all(m.get("job_id") != run["job_id"] for m in snap["messages"])
    assert snap["job"]["kind"] == "chat" and snap["job"]["status"] == "done"
    assert not scenario.rows("SELECT id FROM jobs WHERE id=?", run["job_id"])


@pytest.mark.parametrize("kind", ["once", "daily"])
def test_upgrade_honors_an_announced_snooze_once(scenario, kind):
    s = scenario.service
    spec = once(mode="agent") if kind == "once" else once(mode="agent", schedule={"kind":"daily", "time":"09:00"})
    key, = scenario.book(spec)
    s.runner = lambda **args: "公告尚未发布，下次北京时间 11:30 检查。"
    scenario.tick("2026-11-27 09:00")
    target = "2026-11-27 11:30"
    due = rules.stamp(rules.local_input(target))
    with s.connect() as conn:
        if kind == "once":
            conn.execute("ALTER TABLE job_reminders DROP COLUMN runtime")
        conn.execute("""UPDATE reminders SET status='active',snooze_until=?,next_run_at=?,
            first_scheduled_for=last_scheduled_for,auto_snooze_count=1 WHERE id=?""", (target, due, key))
    restored = Service(s.root, s.db_path, s.settings, runner=lambda **args: "公告仍未发布。")
    restored.scheduler.clock = lambda: scenario.at
    snap = restored.snapshot("main")
    assert snap["messages"][-1]["reminder"]["id"] == key
    if kind == "once":
        assert snap["job"]["runtime"] is None
    with restored.connect() as conn:
        item, = rules.listing(conn)["reminders"]
    assert item["snooze_until"] == target and item["next_run_at"] == due
    assert "first_scheduled_for" not in item and "auto_snooze_count" not in item
    scenario.at = rules.local_input("2026-11-27 11:29")
    restored.scheduler.drain(wait=True)
    assert len(scenario.rows("SELECT id FROM reminder_runs WHERE reminder_id=?", key)) == 1
    scenario.at = rules.local_input(target)
    restored.scheduler.drain(wait=True)
    restored.scheduler.drain(wait=True)
    assert restored.snapshot("main")["messages"][-1]["content"] == "公告仍未发布。"
    row = scenario.reminder(key)
    assert row["last_scheduled_for"] == due and row["snooze_until"] is None
    if kind == "once":
        assert row["status"] == "completed" and row["next_run_at"] is None
    else:
        assert row["status"] == "active" and rules.display(row["next_run_at"]) == "2026-11-28 09:00"
    assert len(scenario.rows("SELECT id FROM reminder_runs WHERE reminder_id=?", key)) == 2


def test_clearing_a_postponed_once_restores_its_original_due_slot(scenario):
    key, = scenario.book(once())
    s = scenario.service
    def edit(**args):
        new_time = "2026-11-27 12:00" if scenario.at.hour == 8 else None
        scenario.tools(args["job_id"]).call("reminder_update", {"reminder_id": key, "snooze_until": new_time})
        return "已更新"
    s.runner = edit
    assert wait_done(s, send(s))["job"]["status"] == "done"
    scenario.at = rules.local_input("2026-11-27 10:00")
    send(s)
    scenario.tick("2026-11-27 10:00")
    assert scenario.reminder(key)["status"] == "completed"
    run, = scenario.rows("SELECT scheduled_for FROM reminder_runs WHERE reminder_id=?", key)
    assert rules.display(run["scheduled_for"]) == "2026-11-27 09:00"


def test_reminder_multiple_sources_and_execution_prompt(scenario, monkeypatch):
    from nr.ideas import load_idea_rows
    s = scenario.service
    s.runner = lambda **kwargs: "可继续查询的回复"
    history = wait_done(s, send(s))["messages"][-1]
    quotes = [QUOTE | {"item_id":"missing","url":"https://missing.example/article"},
              QUOTE | {"url":"https://example.com/news"},
              QUOTE | {"item_id":"message:" + str(history["id"]),"quote_source":"assistant_message",
                       "quote_paragraph":None,"quote_text":"原始讨论","url":""},
              QUOTE | {"item_id":"standalone:1","quote_source":"idea","quote_paragraph":None,"quote_text":"旧想法","url":""}]
    key, = scenario.book(once(mode="agent"), quotes=quotes)
    prompts = []
    s.runner = lambda **kwargs: prompts.append(kwargs["build_prompt"](False)) or "已核查"
    scenario.tick("2026-11-27 09:01")
    assert all(q["quote_text"] in prompts[0] for q in quotes)
    with sqlite3.connect(s.db_path()) as conn:
        news_versions.install_schema(conn)
    monkeypatch.setenv("NEWS_READER_PERSONAL_ASSISTANT_DIR", str(s.root))
    app = Flask(__name__)
    register(app, s.db_path, s.settings, idea_loader=load_idea_rows)
    data = app.test_client().get("/api/personal-assistant/reminders/" + key).json
    assert data["source"]["quotes"] == quotes
    assert [target and target["kind"] for target in data["targets"]] == [None, "news", "message", "idea"]
    assert data["target"] == data["targets"][1]
