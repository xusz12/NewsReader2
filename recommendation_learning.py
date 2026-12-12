import json
import logging
import sqlite3
import threading
import time
import uuid
from contextlib import closing
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import news_recommendations
import recommendation_rules
import recommendation_samples
import runtime_tasks
from settings import feature_model_config


TZ = ZoneInfo("Asia/Shanghai")
LEASE_SECONDS = 600
MAX_ATTEMPTS = 3
REBUILD_WINDOW = timedelta(days=90)
MIN_NEGATIVES = 50
BUSY = "status IN ('pending','running')"
JOB_FIELDS = "id,status,skip_reason,error,result_version,period_start,period_end,model_label,trigger_kind,stats_json,created_at,started_at,updated_at"


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))


def month_shift(first, months):
    year, month = divmod(first.year * 12 + first.month - 1 + months, 12)
    return first.replace(year=year, month=month + 1, day=1)


def slot_at(at, interval=2):
    first = at.astimezone(TZ).replace(day=1, hour=8, minute=0, second=0, microsecond=0)
    anchor = 2 if interval == 2 else 1
    slot = month_shift(first, -((first.month - anchor) % interval))
    return slot if slot <= at else month_shift(slot, -interval)


def next_slot(cursor, interval=2):
    return month_shift(slot_at(datetime.fromtimestamp(cursor, TZ), interval), interval)


def current(conn):
    return conn.execute("SELECT * FROM recommendation_rule_versions WHERE status='active'").fetchone()


def schedule_state(conn):
    row = conn.execute("""SELECT s.*,p.enabled FROM recommendation_learning_schedule s
        JOIN recommendation_pinned p ON p.singleton=s.singleton""").fetchone()
    interval = row['learning_interval_months']
    next_at = None
    if row['enabled'] and not row['paused'] and row['scheduled_through'] is not None:
        next_at = next_slot(row['scheduled_through'], interval).isoformat()
    return dict(paused=bool(row['paused']), enabled=bool(row['enabled']), learning_interval_months=interval, next_at=next_at)


def version_data(row):
    if not row:
        return None
    data = dict(row)
    for key in ('learned', 'changes', 'stats'):
        data[key] = json.loads(data.pop(key + '_json'))
    return data


def status(conn):
    row = conn.execute(f"SELECT {JOB_FIELDS} FROM recommendation_learning_jobs ORDER BY created_at DESC,rowid DESC LIMIT 1").fetchone()
    job = dict(row) if row else None
    if job:
        job["stats"] = json.loads(job.pop("stats_json"))
    versions = conn.execute("""SELECT version,activated_at,model_label,learned_json FROM recommendation_rule_versions
        WHERE status='archived' ORDER BY activated_at DESC,created_at DESC""")
    history = [dict(version=v, activated_at=at, model_label=model, learned=json.loads(rules)) for v, at, model, rules in versions]
    return dict(schedule=schedule_state(conn), job=job, active=version_data(current(conn)),
                draft=version_data(conn.execute("SELECT * FROM recommendation_rule_versions WHERE status='draft'").fetchone()),
                history=history)


def set_paused(conn, paused, at):
    if type(paused) is not bool:
        raise ValueError("invalid_schedule_pause")
    changed = conn.execute("""UPDATE recommendation_learning_schedule SET paused=?,paused_at=?,scheduled_through=?
        WHERE singleton=1 AND paused<>?""", (paused, at if paused else None, at, paused)).rowcount
    if paused and changed:
        conn.execute("""UPDATE recommendation_learning_jobs SET status='skipped',skip_reason='paused',updated_at=?
            WHERE trigger_kind='scheduled' AND status='pending'""", (datetime.fromtimestamp(at, TZ).isoformat(),))


def transition(conn, version, action, expected=None, check_expected=False):
    active = current(conn)
    base = active['version'] if active else None
    target = conn.execute("SELECT * FROM recommendation_rule_versions WHERE version=?", (version,)).fetchone()
    if action == 'discard':
        if target and target['status'] in ('draft','discarded'):
            conn.execute("UPDATE recommendation_rule_versions SET status='discarded' WHERE version=?", (version,))
            return
        raise ValueError("recommendation_version_changed")
    if version == (base or 'pinned-only'):
        return
    if check_expected and expected != base:
        raise ValueError("recommendation_version_changed")
    if version != 'pinned-only' and (not target or target['status'] not in ('draft','archived') or
                                     (target['status'] == 'draft' and target['base_version'] != base)):
        raise ValueError("recommendation_version_changed")
    now = datetime.now(TZ).isoformat()
    conn.execute("UPDATE recommendation_rule_versions SET status='archived' WHERE status='active'")
    if target:
        conn.execute("UPDATE recommendation_rule_versions SET status='active',activated_at=? WHERE version=?", (now, version))
    conn.execute("UPDATE recommendation_rule_versions SET status='discarded' WHERE status='draft'")
    conn.execute(f"""UPDATE recommendation_learning_jobs SET status='skipped',skip_reason='base_changed',
        lease_token=NULL,lease_until=0,updated_at=? WHERE {BUSY}""", (now,))
    enabled = conn.execute("SELECT enabled FROM recommendation_pinned WHERE singleton=1").fetchone()[0]
    news_recommendations.configure(conn, enabled)


class LearningService:
    def __init__(self, connect, settings, *, clock=time.time, runner=runtime_tasks.run):
        self.connect, self.settings = connect, settings
        self.clock, self.runner = clock, runner
        self.wake = threading.Event()
        self.stopped = threading.Event()
        self.thread = None
        self.lock = threading.Lock()

    def start(self):
        with self.lock:
            if self.thread and self.thread.is_alive():
                return
            self.stopped.clear()
            self.thread = threading.Thread(target=self.loop, name="recommendation-learning", daemon=True)
            self.thread.start()

    def stop(self):
        self.stopped.set()
        self.wake.set()

    def create_job(self, conn, trigger, at, slot=None, *, interval=None):
        settings = self.settings()
        if interval is None:
            interval = settings['recommendations']['learning_interval_months']
        if slot is None:
            slot = slot_at(at, interval)
        active = current(conn)
        if trigger == 'scheduled':
            end = slot.replace(hour=0)
            start = month_shift(end, -interval)
        else:
            end = at
            start = at - REBUILD_WINDOW
        config = feature_model_config(settings, 'recommendations')
        runtime = config['runtime']
        selected = config[runtime]
        config = {'runtime': runtime, runtime: selected}
        runtime_label = {'pi': 'Pi', 'codex': 'Codex', 'dsh': 'DSH', 'antigravity': 'Antigravity'}[runtime]
        label = ' · '.join(filter(None, (runtime_label, selected.get('provider') if runtime != 'antigravity' else '',
            selected.get('model') or '默认模型', selected.get('reasoning_effort'))))
        key = uuid.uuid4().hex
        conn.execute("""INSERT INTO recommendation_learning_jobs(id,trigger_kind,status,base_version,period_key,
            period_start,period_end,model_label,config_json,created_at,updated_at)
            VALUES (?,?,'pending',?,?,?,?,?,?,?,?)""", (key, trigger, active['version'] if active else None,
            slot.strftime('%Y-%m'), start.isoformat(), end.isoformat(), label, encode(config), at.isoformat(), at.isoformat()))
        return key

    def manual(self):
        at = datetime.fromtimestamp(self.clock(), TZ)
        with closing(self.connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            if conn.execute(f"SELECT 1 FROM recommendation_learning_jobs WHERE {BUSY}").fetchone():
                raise ValueError("recommendation_learning_busy")
            key = self.create_job(conn, 'manual', at)
        self.wake.set()
        return key

    def schedule(self):
        now = self.clock()
        with closing(self.connect()) as conn, conn:
            state = schedule_state(conn)
            if not state['next_at']:
                return 60
            delay = datetime.fromisoformat(state['next_at']).timestamp() - now
            if delay > 0:
                return min(60, delay)
            conn.execute("BEGIN IMMEDIATE")
            state = schedule_state(conn)
            if not state['next_at']:
                return 60
            if datetime.fromisoformat(state['next_at']).timestamp() > now or conn.execute(f"SELECT 1 FROM recommendation_learning_jobs WHERE {BUSY}").fetchone():
                return 60
            at = datetime.fromtimestamp(now, TZ)
            interval = state['learning_interval_months']
            slot = slot_at(at, interval)
            if not conn.execute("""SELECT 1 FROM recommendation_learning_jobs WHERE trigger_kind='scheduled'
                    AND period_key=?""", (slot.strftime('%Y-%m'),)).fetchone():
                self.create_job(conn, 'scheduled', at, slot, interval=interval)
            conn.execute("UPDATE recommendation_learning_schedule SET scheduled_through=? WHERE singleton=1", (slot.timestamp(),))
            return 0

    def claim(self):
        now = self.clock()
        query = f"""SELECT * FROM recommendation_learning_jobs WHERE {BUSY}
            AND ((status='pending' AND next_attempt_at<=?) OR (status='running' AND lease_until<=?))"""
        with closing(self.connect()) as conn, conn:
            if not conn.execute(query, (now, now)).fetchone():
                return None
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(query, (now, now)).fetchone()
            if not row:
                return None
            ts = datetime.fromtimestamp(now, TZ).isoformat()
            if row['attempts'] >= MAX_ATTEMPTS:
                conn.execute("""UPDATE recommendation_learning_jobs SET status='failed',error='learning_interrupted',
                    lease_token=NULL,lease_until=0,updated_at=? WHERE id=?""", (ts, row['id']))
                return None
            job = dict(row)
            if job['trigger_kind'] == 'manual':
                job['period_start'] = (datetime.fromisoformat(job['period_end']) - REBUILD_WINDOW).isoformat()
            job['lease_token'] = uuid.uuid4().hex
            conn.execute("""UPDATE recommendation_learning_jobs SET status='running',attempts=attempts+1,lease_token=?,
                lease_until=?,started_at=COALESCE(started_at,?),updated_at=?,period_start=? WHERE id=?""",
                (job['lease_token'], now + LEASE_SECONDS, ts, ts, job['period_start'], job['id']))
            return job

    def renew(self, job, done):
        while not done.wait(60):
            try:
                with closing(self.connect()) as conn, conn:
                    renewed = conn.execute("""UPDATE recommendation_learning_jobs SET lease_until=?
                        WHERE id=? AND lease_token=? AND status='running'""",
                        (self.clock()+LEASE_SECONDS, job['id'], job['lease_token'])).rowcount
                if not renewed:
                    return
            except sqlite3.Error:
                logging.getLogger(__name__).exception("推荐规则学习续租失败")

    def owns_job(self, conn, job):
        return conn.execute("""SELECT 1 FROM recommendation_learning_jobs WHERE id=? AND status='running'
            AND lease_token=? AND lease_until>?""", (job['id'], job['lease_token'], self.clock())).fetchone() is not None

    def finish(self, job, stats, *, result=None, skip='', error=''):
        ts = datetime.fromtimestamp(self.clock(), TZ).isoformat()
        with closing(self.connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            if not self.owns_job(conn, job):
                return
            active = current(conn)
            if job['base_version'] != (active['version'] if active else None):
                result, skip, error = None, 'base_changed', ''
            version = None
            if result is not None:
                learned, changes = result
                version = uuid.uuid4().hex
                conn.execute("UPDATE recommendation_rule_versions SET status='discarded' WHERE status='draft'")
                conn.execute("""INSERT INTO recommendation_rule_versions(version,status,base_version,period_key,
                    learned_json,changes_json,stats_json,period_start,period_end,model_label,trigger_kind,created_at)
                    VALUES (?,'draft',?,?,?,?,?,?,?,?,?,?)""", (version, job['base_version'], job['period_key'],
                    encode(learned), encode(changes), encode(stats), job['period_start'], job['period_end'],
                    job['model_label'], job['trigger_kind'], ts))
            conn.execute("""UPDATE recommendation_learning_jobs SET status=?,result_version=?,skip_reason=?,error=?,
                stats_json=?,lease_token=NULL,lease_until=0,updated_at=? WHERE id=?""",
                ('done' if version else 'skipped' if skip else 'failed', version, skip, error, encode(stats), ts, job['id']))

    def process_one(self):
        job = self.claim()
        if not job:
            return False
        done = threading.Event()
        keeper = threading.Thread(target=self.renew, args=(job, done), daemon=True)
        keeper.start()
        stats = {}
        rebuild = job['trigger_kind'] == 'manual'
        try:
            with closing(self.connect()) as conn:
                conn.execute("BEGIN")
                active = current(conn)
                base = active['version'] if active else None
                if job['base_version'] != base:
                    self.finish(job, stats, skip='base_changed')
                    return True
                pinned = news_recommendations.pinned(conn)
                window = (job['period_start'], job['period_end'])
                stats, samples = recommendation_samples.collect(conn, *window, historical=False)
                if stats['negative'] < MIN_NEGATIVES and (rebuild or not conn.execute(
                        "SELECT 1 FROM recommendation_rule_versions LIMIT 1").fetchone()):
                    stats, samples = recommendation_samples.collect(conn, *window, historical=True)
            if stats['positive'] < 15 or stats['negative'] < MIN_NEGATIVES:
                self.finish(job, stats, skip='insufficient_samples')
                return True
            learned = json.loads(active['learned_json']) if active else {}
            if rebuild:
                baseline = {'interests': [], 'exclusions': []}
            else:
                baseline = recommendation_rules.decayed(learned, job['period_key'], active['period_key'] if active else None)
            material, samples = recommendation_rules.prompt_material(pinned, baseline, stats, samples)
            stats["sampled"] = len(samples)
            prompt = recommendation_rules.learning_prompt(material, rebuild=rebuild)
            with closing(self.connect()) as conn:
                if not self.owns_job(conn, job):
                    return True
            answer = self.runner(json.loads(job['config_json']), prompt, task='recommendation_rules', timeout=600)
            result = recommendation_rules.validated_changes(answer, learned, baseline, samples, rebuild=rebuild)
            if rebuild:
                stats['rebuilt'] = True
            self.finish(job, stats, result=result)
        except Exception as exc:
            logging.getLogger(__name__).warning("推荐规则学习失败：%s", exc)
            self.finish(job, stats, error=str(exc)[:300] or type(exc).__name__)
        finally:
            done.set()
            keeper.join()
        return True

    def loop(self):
        while not self.stopped.is_set():
            self.wake.clear()
            delay = 60
            try:
                delay = self.schedule()
                if self.process_one():
                    continue
            except Exception:
                logging.getLogger(__name__).exception("推荐规则学习任务未完成")
            self.wake.wait(delay)
