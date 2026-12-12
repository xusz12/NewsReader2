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
import edit_versions
import recommendation_calibration as calibration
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
    draft = version_data(conn.execute("SELECT * FROM recommendation_rule_versions WHERE status='draft'").fetchone())
    active = version_data(current(conn))
    if draft and draft["base_version"] != (active["version"] if active else None):
        draft["changes"] = draft_diff(active, draft)
        draft["rebased"] = True
    return dict(schedule=schedule_state(conn), job=job, active=active, automatic=calibration.overview(conn),draft=draft,
                history=history)


def set_paused(conn, paused, at):
    if type(paused) is not bool:
        raise ValueError("invalid_schedule_pause")
    changed = conn.execute("""UPDATE recommendation_learning_schedule SET paused=?,paused_at=?,scheduled_through=?
        WHERE singleton=1 AND paused<>?""", (paused, at if paused else None, at, paused)).rowcount
    if paused and changed:
        news_recommendations.invalidate(conn,'paused')
    elif changed:
        conn.execute("UPDATE recommendation_calibration SET next_check=? WHERE json_extract(previous_json,'$.phase')='monitoring'",(at,))


def draft_diff(active, draft):
    def unpack(version):
        return {r["id"]:(group,r) for group in recommendation_rules.LIMITS
                for r in (version or {}).get("learned",{}).get(group,[])}
    before,after = unpack(active),unpack(draft)
    source = {r["id"]:r for r in draft["changes"]}
    result = []
    for key in sorted(before.keys()|after.keys()):
        a, b = before.get(key,(None,None)), after.get(key,(None,None))
        if a!=b:
            result.append(dict(id=key,before_group=a[0],before=a[1],after_group=b[0],after=b[1],
                               reason=source.get(key,{}).get("reason","按当前生效版本重新核对"),
                               evidence=source.get(key,{}).get("evidence",[])))
    return result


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
                                     (target['status'] == 'draft' and target['base_version'] != base and not check_expected)):
        raise ValueError("recommendation_version_changed")
    previous = json.loads(calibration.record(conn)["previous_json"] or "null")
    if previous and previous['active']==base and (previous['base'] or 'pinned-only')==version and previous['identity']==calibration.identity(conn):
        calibration.restore(conn,previous,'withdrawn',time.time())
        return
    news_recommendations.invalidate(conn,"base_changed",clear_previous=True)
    now = datetime.now(TZ).isoformat()
    if target and target["status"]=="draft" and target["base_version"]!=base:
        changes = draft_diff(version_data(active),version_data(target))
        conn.execute("UPDATE recommendation_rule_versions SET base_version=?,changes_json=? WHERE version=?",
                     (base,encode(changes),version))
    conn.execute("UPDATE recommendation_rule_versions SET status='archived' WHERE status='active'")
    if target:
        conn.execute("UPDATE recommendation_rule_versions SET status='active',activated_at=? WHERE version=?", (now, version))
    conn.execute(f"""UPDATE recommendation_learning_jobs SET status='skipped',skip_reason='base_changed',
        lease_token=NULL,lease_until=0,updated_at=? WHERE {BUSY}""", (now,))
    enabled = conn.execute("SELECT enabled FROM recommendation_pinned WHERE singleton=1").fetchone()[0]
    news_recommendations.configure(conn, enabled)


class LearningService:
    def __init__(self, connect, settings, *, clock=time.time, runner=runtime_tasks.run):
        self.connect, self.settings = connect, settings
        self.decisions = None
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
            state = calibration.record(conn)
            if state["candidate_json"]:
                calibration.reject(conn,json.loads(state["candidate_json"]),"expired",at.timestamp())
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
            job["identity"] = calibration.identity(conn)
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
        if job.get("identity") and job["identity"][0] != edit_versions.library(conn):
            return False
        return conn.execute("""SELECT 1 FROM recommendation_learning_jobs WHERE id=? AND status='running'
            AND lease_token=? AND lease_until>?""", (job['id'], job['lease_token'], self.clock())).fetchone() is not None

    def finish(self, job, stats, *, result=None, skip='', error='', candidate=None):
        ts = datetime.fromtimestamp(self.clock(), TZ).isoformat()
        with closing(self.connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            if not self.owns_job(conn, job):
                return
            active = current(conn)
            if job['base_version'] != (active['version'] if active else None):
                result, skip, error = None, 'base_changed', ''
            version = None
            if job['trigger_kind'] == 'scheduled':
                if candidate and not skip and not error:
                    skip = calibration.stage(conn,candidate,self.clock())
                elif not skip and not error:
                    skip = "unchanged"
            elif result is not None:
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
                ('done' if version or (candidate and not skip and not error) else 'skipped' if skip else 'failed', version, skip, error, encode(stats), ts, job['id']))

    def process_one(self):
        job = self.claim()
        if not job:
            return calibration.run(self)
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
                learned = json.loads(active['learned_json']) if active else {}
                selection = None
                if rebuild:
                    stats, samples = recommendation_samples.collect(conn, *window, historical=False, include_legacy_later=True)
                    if stats['negative'] < MIN_NEGATIVES:
                        stats, samples = recommendation_samples.collect(conn, *window, historical=True, include_legacy_later=True)
                else:
                    rows, stats = recommendation_samples.events(conn, *window, include_legacy_later=not active)
                    stats,_ = recommendation_samples.select(rows,stats)
                    if stats['negative'] < MIN_NEGATIVES and not conn.execute(
                            "SELECT 1 FROM recommendation_learning_jobs WHERE trigger_kind='scheduled' AND id<>? LIMIT 1",
                            (job["id"],)).fetchone() and not active:
                        rows, stats = recommendation_samples.events(conn, *window, historical=True, include_legacy_later=True)
                        stats,_ = recommendation_samples.select(rows,stats)
                    fit, holdout = calibration.partition(rows)
                    train, samples = recommendation_samples.select(fit,{})
                    stats.update(holdout=len(holdout),training=train["signals"])
                    rule = news_recommendations.compile_rule(pinned,learned)
                    route = self.decisions.validation_identity() if self.decisions else None
                    selection = calibration.local_change(fit,learned,pinned,route)
                    expires = datetime.fromisoformat(schedule_state(conn)["next_at"]).timestamp()
            targeted = not rebuild and rule and (sum(r["quadrant"] == "FN" for r in fit) >= 2 or
                                                sum(r["quadrant"] == "FP" and r["reliable"] for r in fit) >= 2)
            if not selection and not targeted and (stats['positive'] < 15 or stats['negative'] < MIN_NEGATIVES):
                self.finish(job, stats, skip='insufficient_samples')
                return True
            if not rebuild and (not samples or not train["positive"] or not train["negative"]):
                self.finish(job,stats,skip="insufficient_holdout")
                return True
            if rebuild:
                baseline = {'interests': [], 'exclusions': []}
            else:
                baseline = recommendation_rules.decayed(learned, job['period_key'], active['period_key'] if active else None)
            if not selection:
                training_stats = stats if rebuild else train
                material, samples = recommendation_rules.prompt_material(pinned, baseline, training_stats, samples)
                stats.update(sampled=len(samples), **{key:training_stats[key] for key in ("sent","sent_bytes","pairs","selected")})
                if not rebuild:
                    material["active_weights"] = {r["id"]: r["weight"] for group in recommendation_rules.LIMITS
                                                  for r in learned.get(group, [])}
                prompt = recommendation_rules.learning_prompt(material, rebuild=rebuild)
                if not rebuild:
                    prompt = "本轮优先提议一项有证据的微调，只引用未参与验证的训练样本。\n" + prompt
                with closing(self.connect()) as conn:
                    if not self.owns_job(conn, job):
                        return True
                answer = self.runner(json.loads(job['config_json']), prompt, task='recommendation_rules', timeout=600)
                result = recommendation_rules.validated_changes(answer, learned, baseline, samples, rebuild=rebuild)
                if rebuild:
                    stats['rebuilt'] = True
                    self.finish(job, stats, result=result)
                    return True
                selection = calibration.change_one(learned,result[1],samples,pinned,rule)
            if not selection:
                self.finish(job,stats,skip="unchanged")
                return True
            if not route or stats["historical_negative"]:
                self.finish(job,stats,skip="missing_service" if not route else "historical_only")
                return True
            candidate = calibration.proposal(job,selection,holdout,samples.values(),route,self.clock(),expires)
            candidate["baseline"] = rule
            self.finish(job,stats,candidate=candidate)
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
