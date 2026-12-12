from contextlib import closing
from pathlib import Path
import argparse
import json
import sqlite3
import statistics
import subprocess
import sys
import tempfile
import time
import types

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import database_schema, news_recommendations as online, edit_versions
import recommendation_samples as feedback
from nr.ideas import available_tags
from feed_sources import register_feed_functions

BASE = "c45e162e0a17315efb6199e2ad5ff93e226ad222"
EARLIER = "f8235426ac05fa9e16903848baf96682c42dffcb"


def old(name, revision=BASE):
    return subprocess.check_output(["git", "show", revision + ":" + name], cwd=ROOT, text=True)


def module(name, revision=BASE):
    obj = types.ModuleType(name)
    exec(compile(old(name + ".py", revision), name + ".py", "exec"), vars(obj))
    return obj


def connect(path):
    c = sqlite3.connect(path)
    c.row_factory = sqlite3.Row
    c.create_function("nr_lower", 1, lambda v: str(v).lower(), deterministic=True)
    register_feed_functions(c)
    c.execute("PRAGMA journal_mode=WAL")
    return c


def build(c, n, previous):
    c.executemany(
        """INSERT INTO items(id,title,source_file,item_order,published_at,date,url,created_at,updated_at)
                 VALUES(?,?,'test',?,?,'2026-11-01',?,'2026-11-01','2026-11-01')""",
        (
            (f"id-{i:06}", f"合成工厂 {i} 号投产", i, f"2026-11-{1+i%25:02}", f"https://example.org/{i}")
            for i in range(n)
        ),
    )
    c.executemany(
        "INSERT INTO standalone_ideas(note,title,created_at,updated_at) VALUES(?,?,'t','t')",
        ((f"笔记{i}", f"标题{i}") for i in range(n)),
    )
    c.executemany(
        "INSERT INTO standalone_idea_tags(idea_id,tag,sort_order) VALUES(?,?,0)",
        ((i + 1, "分类" + str(i % 100)) for i in range(n)),
    )
    previous.configure(c, True, dict(interests=["新厂交付"], exclusions=["价格评论"]))
    c.commit()


def stats(samples):
    return {
        "median_ms": round(statistics.median(samples), 4),
        "p95_ms": round(sorted(samples)[int(0.95 * len(samples))], 4),
    }


def measure(c, op, n=21):
    sql = []
    durations = []
    held = []
    counts = []
    begin = 0

    def trace(statement):
        nonlocal begin
        sql.append(statement)
        if statement.startswith("BEGIN"):
            begin = time.perf_counter()
        if statement.startswith(("ROLLBACK", "COMMIT")) and begin:
            held.append((time.perf_counter() - begin) * 1000)
            begin = 0

    for i in range(n):
        sql.clear()
        c.set_trace_callback(trace)
        start = time.perf_counter()
        op(i)
        durations.append((time.perf_counter() - start) * 1000)
        c.set_trace_callback(None)
        counts.append(len(sql))
    plan = {}
    for s in set(sql):
        if s.strip().startswith("SELECT") and ("recommendation" in s or "standalone_idea_tags" in s):
            plan[s[:120]] = [r[-1] for r in c.execute("EXPLAIN QUERY PLAN " + s)]
    return {
        **stats(durations),
        "sql_traces": int(statistics.median(counts)),
        "transaction": stats(held) if held else None,
        "plans": plan,
        "catalog_reads": sum("GROUP BY nr_lower" in s for s in sql),
    }


def exercise(c, api, previous):
    result = {}

    def save(i):
        with c:
            c.execute("BEGIN IMMEDIATE")
            c.execute("SELECT * FROM standalone_ideas WHERE id=1").fetchone()
            c.execute("SELECT * FROM standalone_idea_tags WHERE idea_id=1").fetchall()
            if api == previous:
                c.execute("UPDATE standalone_ideas SET note=?,updated_at='later' WHERE id=1", (str(i),))
                available_tags(c)
            else:
                edit_versions.library(c)
                c.execute(
                    "UPDATE standalone_ideas SET note=?,updated_at='later',revision=revision+1 WHERE id=1",
                    (str(i),),
                )

    result["note_write_sql"] = measure(c, save)
    result["catalog"] = measure(c, lambda i: available_tags(c))
    result["claim"] = measure(c, lambda i: api.claim(c))
    c.execute("INSERT INTO item_state(item_id,read_at,updated_at) SELECT id,'2026-11-30','t' FROM items")
    c.commit()
    result["frozen_idle"] = measure(c, lambda i: api.claim(c))
    c.execute("DELETE FROM item_state")
    c.execute(
        "UPDATE item_recommendations SET status='done',probability=.7,provider='jev',model='test',recommended=1"
    )
    c.commit()
    result["complete_idle"] = measure(c, lambda i: api.claim(c))
    result["model_requests"] = 0
    return result


def upgrade(c, path, previous, earlier):
    c.execute(
        "INSERT INTO item_state(item_id,read_at,important_at,updated_at) VALUES('id-000001','t','t','t')"
    )
    c.execute(
        "UPDATE item_recommendations SET status='done',recommended=1,probability=.71,provider='jev',model='test' WHERE item_id='id-000001'"
    )
    c.execute(
        "INSERT INTO recommendation_rule_versions(version,status,period_key,learned_json,period_start,period_end,model_label,trigger_kind,created_at) VALUES('d','draft','2026-10','{}','a','b','m','manual','c')"
    )
    c.execute("UPDATE recommendation_learning_schedule SET paused=1")
    c.commit()
    snapshot = tuple(c.execute("SELECT * FROM item_recommendations WHERE item_id='id-000001'").fetchone())
    copy = path / "backup.db"
    with closing(connect(copy)) as b:
        c.backup(b)
    c.executescript((ROOT / "schema.sql").read_text())
    c.execute("ALTER TABLE standalone_ideas ADD COLUMN revision INTEGER NOT NULL DEFAULT 1")
    c.close()
    with closing(connect(path / "migrate.db")) as reopened:
        for _ in range(2):
            database_schema.apply_schema(reopened, (ROOT / "schema.sql"))
            reopened.commit()
        assert reopened.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert snapshot == tuple(
            reopened.execute("SELECT * FROM item_recommendations WHERE item_id='id-000001'").fetchone()
        )
        assert (
            reopened.execute("SELECT status FROM recommendation_rule_versions WHERE version='d'").fetchone()[
                0
            ]
            == "draft"
        )
        assert reopened.execute("SELECT COUNT(*) FROM recommendation_due").fetchone()[0] == 99
        assert reopened.execute("SELECT paused FROM recommendation_learning_schedule").fetchone()[0] == 1
        assert reopened.execute("SELECT COUNT(*) FROM standalone_idea_tags").fetchone()[0] == 100
        assert reopened.execute("SELECT first_opened_at,read_surface FROM item_state").fetchone()[:] == (
            None,
            None,
        )
        assert online.claim(reopened)
        with reopened:
            reopened.execute("UPDATE standalone_ideas SET title='已恢复编辑',revision=revision+1 WHERE id=1")
    with closing(connect(path / "migrate.db")) as restarted:
        assert (
            restarted.execute("SELECT title FROM standalone_ideas WHERE id=1").fetchone()[0] == "已恢复编辑"
        )
    with closing(connect(copy)) as b, closing(connect(path / "restore.db")) as restored:
        b.backup(restored)
        earlier.apply_schema(restored, path / "old.sql")
        assert restored.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert restored.execute("SELECT COUNT(*) FROM items").fetchone()[0] == 100
        assert snapshot == tuple(
            restored.execute("SELECT * FROM item_recommendations WHERE item_id='id-000001'").fetchone()
        )
        assert previous.claim(restored)
    return dict(
        integrity="ok",
        frozen_unchanged=True,
        draft_retained=True,
        paused=True,
        recovered=99,
        rows_per_table=100,
        restart=True,
        backup_restored=True,
    )


def direct_upgrade(path):
    schema = path / "legacy.sql"
    schema.write_text(old("schema.sql", EARLIER))
    origin = module("database_schema", EARLIER)
    origin.resolve_pending_feed_keys = module("feed_sources", EARLIER).resolve_pending_feed_keys
    origin.task_notices = module("task_notices", EARLIER)
    date = "2026-11-05 12:00:00"
    with closing(connect(path / "legacy.db")) as conn:
        origin.apply_schema(conn, schema)
        conn.execute(
            "INSERT INTO standalone_ideas(title,note,created_at,updated_at) VALUES('存量','工作记录',?,?)",
            (date, date),
        )
        for i in range(13):
            title = ["航天通信试验", "海上风电并网", "城市交通规划"][i] if i < 3 else f"同批记录 {i}"
            conn.execute(
                """INSERT INTO items(id,title,source_file,item_order,published_at,date,url,created_at,updated_at)
                VALUES(?,?,'legacy',?,?,'2026-11-05',?,?,?)""",
                (str(i), title, i, date, f"https://example.org/{i}", date, date),
            )
            if i != 2:
                done = None if i == 0 else date if i == 1 else "2026-11-06 12:00:00"
                conn.execute(
                    """INSERT INTO item_state(item_id,read_at,read_later_at,read_later_done_at,updated_at)
                            VALUES(?,?,?,?,?)""",
                    (str(i), date, date if i == 0 else None, done, date),
                )
        conn.commit()
        with closing(connect(path / "legacy-backup.db")) as b:
            conn.backup(b)
        for _ in range(2):
            database_schema.apply_schema(conn, ROOT / "schema.sql")
        assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert tuple(conn.execute("SELECT title,note,revision FROM standalone_ideas").fetchone()) == (
            "存量",
            "工作记录",
            1,
        )
        assert not online.state(conn)["enabled"]
        stats, samples = feedback.collect(
            conn, "2026-09-14", "2026-12-13", historical=False, include_legacy_later=True
        )
        assert stats["signals"] == {"title_interest": 2} and stats["excluded"]["legacy_batch"] == 10
        assert not conn.execute("SELECT 1 FROM item_state WHERE read_later_joined_at IS NOT NULL").fetchone()
        assert {row["item_id"] for row in samples.values()} == {"0", "1"}
        online.configure(conn, True, dict(interests=["交通规划"], exclusions=[]))
        assert online.progress(conn)["pending"] == 1
        conn.commit()
    with closing(connect(path / "legacy-backup.db")) as restored:
        origin.apply_schema(restored, schema)
        assert restored.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert restored.execute("SELECT COUNT(*) FROM item_state").fetchone()[0] == 12
    return dict(
        baseline=EARLIER, integrity="ok", title_interest=2, excluded_batch=10, pending=1, backup_restored=True
    )


def main():
    parser = argparse.ArgumentParser(
        description="在临时 SQLite 库验证从 v0.7.5 和 v0.7.7 升级、回退及队列查询。"
    )
    parser.add_argument("--migration-only", action="store_true")
    parser.add_argument("--output", type=Path, default=ROOT / "output/v0.7.8/checks/perf.json")
    args = parser.parse_args()
    previous = module("news_recommendations")
    earlier = module("database_schema")
    with tempfile.TemporaryDirectory() as name:

        path = Path(name)
        (path / "old.sql").write_text(old("schema.sql"))
        c = connect(path / "migrate.db")
        earlier.apply_schema(c, path / "old.sql")
        build(c, 100, previous)
        data = dict(
            migration=upgrade(c, path, previous, earlier),
            direct_upgrade=direct_upgrade(path),
            baseline=BASE,
            sqlite=sqlite3.sqlite_version,
            runs=21,
        )
        print(data, flush=True)
        if not args.migration_only:
            for n in (1000, 10000, 50000):
                with closing(connect(path / f"old{n}.db")) as a, closing(connect(path / f"new{n}.db")) as b:
                    earlier.apply_schema(a, path / "old.sql")
                    build(a, n, previous)
                    a.backup(b)
                    database_schema.apply_schema(b, (ROOT / "schema.sql"))
                    b.commit()
                    data[n] = {
                        "0.7.7": exercise(a, previous, previous),
                        "0.7.8": exercise(b, online, previous),
                    }
                    print(
                        n,
                        [
                            (
                                v["claim"]["median_ms"],
                                v["frozen_idle"]["median_ms"],
                                v["note_write_sql"]["median_ms"],
                            )
                            for v in data[n].values()
                        ],
                        flush=True,
                    )
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
