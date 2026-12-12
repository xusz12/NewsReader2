import json
import uuid
from collections import Counter
from contextlib import closing
from datetime import datetime

import edit_versions
import news_recommendations as online
import recommendation_events
import recommendation_rules
import recommendation_samples as feedback


VALIDATION_LIMIT = 32
PREPARE_LIMIT = 256
BATCH = 8
WINDOW = 7 * 86400
LEASE = 600
RETRY_LIMIT = 3
EMPTY = {"interests": [], "exclusions": []}


def stamp(now):
    return datetime.fromtimestamp(now, feedback.BEIJING).isoformat()


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), sort_keys=True)


def record(conn):
    return dict(conn.execute("SELECT * FROM recommendation_calibration WHERE singleton=1").fetchone())


def active(conn):
    row = conn.execute("SELECT version FROM recommendation_rule_versions WHERE status='active'").fetchone()
    return row[0] if row else None


def identity(conn):
    enabled, version, pinned = conn.execute(
        "SELECT enabled,rule_version,pinned_revision FROM recommendation_pinned WHERE singleton=1"
    ).fetchone()
    return [edit_versions.library(conn), enabled, version, pinned, active(conn)]


def overview(conn):
    state = record(conn)
    result = json.loads(state["latest_json"] or "null")
    if result and state["previous_json"]:
        previous = json.loads(state["previous_json"])
        if previous['active'] == active(conn):
            if result["status"] not in PASSED and result["status"] != "monitor_paused":
                result["previous"] = previous["decision"]
            result["restore"] = previous["base"] or "pinned-only"
    return result


def evidence(row):
    return {
        key: row.get(key)
        for key in (
            "item_id",
            "event",
            "signal",
            "title",
            "members",
            "important",
            "favorite",
            "note",
            "later",
            "quadrant",
            "reliable",
            "surface",
            "first",
            "at",
            "uncertain",
            "legacy_later",
        )
    }


def partition(rows):
    usable = [row for row in rows if row["positive"] or (row["reliable"] and not row["uncertain"])]
    usable.sort(key=lambda row: (row["at"], row["item_id"]))
    keep = min(16, max(2, len(usable) // 5))
    holdout = usable[-keep:]
    for positive in (True, False):
        if not any(r["positive"] == positive for r in holdout):
            latest = next((row for row in reversed(usable) if row["positive"] == positive), None)
            if latest:
                holdout.append(latest)
    ids = {row["event"] for row in holdout}
    protected_neighbors = {key for row in holdout for key in row.get("related", [])}
    fit = [
        row
        for row in usable
        if row["event"] not in ids and not protected_neighbors.intersection(row["members"])
    ]
    protected = [row for row in holdout if row["positive"]]
    contrast = [row for row in holdout if row["reliable"]]
    picked = (
        sorted(protected, key=lambda r: (not r['important'], not r['favorite'], not r['note']))[:5]
        + contrast[:3]
    )
    return fit, picked


def change_one(old, changes, shown, fixed, baseline):
    for change in changes:
        group = change["after_group"]
        after = change["after"]
        before = change["before"]
        if not after or not change["evidence"] or (before and change["before_group"] != group):
            continue
        if before and abs(before["weight"] - after["weight"]) > 0.150001:
            continue
        if (
            group == "interests"
            and before
            and any(
                after["weight"] <= rule["weight"] < before["weight"] for rule in old.get("exclusions", [])
            )
        ):
            continue
        if group == "exclusions":
            if (
                not any(old.get("interests", []))
                or not before
                and not any(
                    r.get("pair")
                    for r in shown.values()
                    if r["item_id"] in {e["item_id"] for e in change["evidence"]} and r["reliable"]
                )
            ):
                continue
            if any(rule["weight"] <= after["weight"] for rule in old["interests"]):
                continue
        rows = [r for r in shown.values() if r["item_id"] in {e["item_id"] for e in change["evidence"]}]
        if any(r["uncertain"] or r["signal"] == "historical_unmarked" for r in rows):
            continue
        if not before and not old.get("interests") and group != "interests":
            continue
        learned = {**EMPTY, **old}
        learned[group] = [r for r in learned[group] if r["id"] != after["id"]] + [after]
        if len(learned[group]) > recommendation_rules.LIMITS[group]:
            continue
        rule = online.compile_rule(fixed, learned)
        if rule and rule != baseline:
            return learned, change, rows
    return None


def local_change(fit, old, fixed, route):
    base = online.compile_rule(fixed, old)
    if not base:
        return
    feedback_rows = [
        r
        for r in fit
        if r["version"] == base["version"]
        and r["route"] == route
        and r["quadrant"] in ("FN", "FP")
        and len(r["members"]) == 1
    ]
    for delta in (-0.03, 0.03):
        threshold = round(base["threshold"] + delta, 2)
        if not 0.54 <= threshold <= 0.66:
            continue
        found = []
        for row in feedback_rows:
            if not (
                row["quadrant"] == "FN" and row["important"]
                if delta < 0
                else row["quadrant"] == "FP" and row["reliable"]
            ):
                continue
            score = row["probability"]
            if score is not None and (score >= threshold) != (score >= base["threshold"]):
                found.append(row)
            if len(found) == 2:
                break
        if len(found) == 2:
            return policy_change(old, found, "threshold", threshold, "核对临界分数附近的重复漏选或略过")
    missed = [row for row in feedback_rows if row["important"] and row["quadrant"] == "FN"]
    if len(missed) >= 2 and not old.get("policy", {}).get("impact"):
        return policy_change(old, missed[:3], "impact", True, "单独核验标题中的重大变化与直接影响")


def policy_change(old, rows, key, value, reason):
    policy = old.get("policy", {})
    learned = {**EMPTY, **old, "policy": {**policy, key: value}}
    label = "入选门槛" if key == "threshold" else "重大变化与直接影响"
    change = dict(
        id=key,
        before=dict(rule=label, weight=policy.get(key, online.THRESHOLD if key == "threshold" else False)),
        after=dict(rule=label, weight=value),
        before_group="policy",
        after_group="policy",
        reason=reason,
        evidence=[dict(item_id=r["item_id"], title=r["title"], signal=r["signal"]) for r in rows],
    )
    return learned, change, rows


def proposal(job, selection, holdout, training, route, at, expires):
    learned, change, rows = selection
    return dict(
        job=job["id"],
        base=job["base_version"],
        identity=job["identity"],
        route=route,
        issued=at,
        expires=expires,
        learned=learned,
        change=change,
        evidence=[evidence(r) for r in rows],
        holdout=[evidence(r) for r in holdout],
        trained=sorted({i for r in [*training, *rows] for i in r["members"]}),
        fingerprint=edit_versions.digest(
            [
                job["identity"],
                change["after_group"],
                change["after"]["rule"],
                change["after"]["weight"],
                sorted(r["event"] for r in rows),
            ]
        ),
        validation=0,
        prepared=0,
        cache={},
        predictions={},
        replay=False,
        budget=VALIDATION_LIMIT,
        prep_limit=PREPARE_LIMIT,
        phase="checking",
        pending=None,
        counts={},
    )


def summary(data, status, now):
    return dict(
        status=status,
        at=stamp(now),
        change=data["change"],
        counts=data["counts"],
        validation=data["validation"],
        prepared=data["prepared"],
        model=data["route"],
        assessed=len(data["predictions"]),
        held=len(data["holdout"]),
        wait_reason=data.get("wait_reason"),
    )


def stage(conn, candidate, now):
    state = record(conn)
    cooldown = json.loads(state["cooldown_json"] or "[]")
    if candidate["fingerprint"] in cooldown:
        return "cooldown"
    if state["previous_json"] and json.loads(state["previous_json"]).get("monitor_until", 0) > now:
        return "monitoring"
    if candidate["identity"] != identity(conn):
        return "base_changed"
    conn.execute(
        """UPDATE recommendation_calibration SET candidate_json=?,next_check=?,latest_json=?,
        revision=revision+1 WHERE singleton=1""",
        (encode(candidate), now, encode(summary(candidate, "checking", now))),
    )
    return ""


def reject(conn, data, reason, now, *, rollback=False):
    cooldown = record(conn)["cooldown_json"]
    if rollback or reason in {"protected_loss", "fixed_conflict", "cold_noise"}:
        previous = json.loads(cooldown or "[]")
        cooldown = encode((previous + [data["fingerprint"]])[-12:])
    conn.execute(
        """UPDATE recommendation_calibration SET candidate_json=NULL,revision=revision+1,
        next_check=NULL,latest_json=?,cooldown_json=? WHERE singleton=1""",
        (encode(summary(data, reason, now)), cooldown),
    )


def aggregate(pairs):
    result = Counter()
    for row, old, new in pairs:
        result["events"] += 1
        result["duplicates"] += len(row["members"]) - 1
        result["opportunities"] += int(row["opportunity"])
        result["before"] += int(old)
        result["after"] += int(new)
        if row["positive"]:
            value = row["signal"] == "confirmed_value"
            result["value"] += int(value)
            result["important"] += int(row['important'])
            result["important_before"] += int(row["important"] and old)
            result["important_after"] += int(row["important"] and new)
            result["notes"] += int(row["note"])
            result["interests"] += int(row["later"])
            result["retained"] += int(old and new)
            result["lost"] += int(old and not new)
            result["core_lost"] += int(old and not new and (row["important"] or row["favorite"]))
            result["gained"] += int(new and not old and value)
            result["important_gained"] += int(new and not old and row["important"])
            result["interest_gained"] += int(new and not old and not value)
        elif row["reliable"] and row["quadrant"] == "FP":
            result["avoided"] += int(old and not new)
            result["skips"] += int(new)
            result["extra"] += int(new and not old)
        elif row["reliable"]:
            result["contrast"] += 1
            result["extra"] += int(new and not old)
        else:
            result["unknown"] += 1
            result["removed_unknown"] += int(old and not new)
    return result


def decision(counts, before=0, after=0, *, cold=False):
    c = Counter(counts)
    if c["lost"] or c["core_lost"]:
        return "protected_loss"
    if not c["value"] or not (c["contrast"] or c["avoided"] or c["skips"]):
        return "insufficient_feedback"
    if cold:
        return (
            "cold_start"
            if c["gained"] >= 2 and c["contrast"] >= 2 and not c["extra"]
            else "insufficient_feedback"
        )
    if c["gained"] >= 2 and c["extra"] < c["gained"]:
        return "important" if after > before and c["important_gained"] else "recall"
    if c["retained"] and c["avoided"] >= 2 and not c["extra"]:
        return "quieter"
    return "insufficient_feedback"


PASSED = {"cold_start", "recall", "quieter", "important"}


def ready_rows(conn):
    rows = conn.execute(
        f"""SELECT i.id,i.title,r.status,r.title AS assessed_title,r.rule_version,r.title_hash,
        r.provider,r.model,r.probability,r.recommended,r.updated_at FROM items i
        LEFT JOIN item_recommendations r ON r.item_id=i.id
        WHERE {online.READABLE}
        AND NOT EXISTS (SELECT 1 FROM item_state s WHERE s.item_id=i.id AND s.read_at IS NOT NULL)
        ORDER BY i.id"""
    )
    return [dict(row) for row in rows]


def cache_key(rule, title):
    return rule["score_key"] + online.fingerprint(title)


def valid(row, rule, route):
    return (
        rule
        and row["status"] == "done"
        and row["rule_version"] == rule["version"]
        and row["assessed_title"] == row["title"]
        and row["title_hash"] == online.fingerprint(row["title"])
        and type(row["probability"]) in (int, float)
        and 0 <= row["probability"] <= 1
        and row["recommended"] in (0, 1)
        and [row["provider"], row["model"]] == route
    )


def fixtures(fixed, impact):
    interests, exclusions = fixed["interests"], fixed["exclusions"]
    cases = [(v, False) for v in exclusions]
    if interests and exclusions:
        cases.append((interests[0] + "，" + exclusions[0], False))
    cases += [(v, True) for v in interests if not any(x in v for x in exclusions)]
    if impact:
        cases += [
            ("全国关键电网接入新规今日生效，现有项目须重新审批", True),
            ("此前获批的跨境主干运输项目因最新调查结论被撤销", True),
            ("市场热议明星企业，机构称未来值得期待", False),
        ]
    return cases


class Stale(Exception):
    pass


class Deferred(Exception):
    def __init__(self, delay=15):
        self.delay = delay


class Calibration:
    def __init__(self, service, data, revision, activity, monitoring):
        self.service, self.data = service, data
        self.revision, self.activity = revision, activity
        self.monitoring = monitoring
        self.column = "previous_json" if monitoring else "candidate_json"
        self.calls = 0
        self.data.pop("wait_reason", None)
        self.until = data["lease"]
        self.clock = service.clock

    def write(self, conn, *, finished=False):
        current = record(conn)
        if current["revision"] != self.revision or not current[self.column] or self.clock() >= self.until:
            raise Stale
        if self.data["identity"] != identity(conn) or (finished and current["activity"] != self.activity):
            raise Stale
        if conn.execute("SELECT paused FROM recommendation_learning_schedule WHERE singleton=1").fetchone()[
            0
        ]:
            raise Stale
        if self.service.decisions.validation_identity() != self.data["route"]:
            raise ValueError("route_changed")

    def persist(self, next_check, *, status=None, complete=False):
        self.data["lease"] = (
            0 if complete or self.data.get("defer", 0) > self.clock() else self.clock() + LEASE
        )
        with closing(self.service.connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            self.write(conn)
            latest = encode(summary(self.data, status, self.clock())) if status else None
            conn.execute(
                f"""UPDATE recommendation_calibration SET {self.column}=?,revision=revision+1,
                checked=CASE WHEN ? THEN ? ELSE checked END,next_check=?,latest_json=COALESCE(?,latest_json)
                WHERE singleton=1""",
                (encode(self.data), complete, self.activity, next_check, latest),
            )
            self.revision += 1

    def retry(self, delay=0):
        data = self.data
        data["pending"] = None
        data["failures"] = data.get("failures", 0) + 1
        if data["failures"] > RETRY_LIMIT:
            raise ValueError("validation_failed")
        if delay:
            data["wait_reason"] = "retry"
            raise Deferred(max(delay, 15 * 2 ** (data["failures"] - 1)))

    def score(self, title, rule, budget="validation"):
        if rule is None:
            return 0.0
        data = self.data
        key = cache_key(rule, title)
        if key in data["cache"]:
            return data["cache"][key]
        if data[budget] >= data["budget" if budget == "validation" else "prep_limit"]:
            raise ValueError("budget")
        if self.calls >= BATCH:
            raise Deferred
        data["pending"] = key
        data[budget] += 1
        self.persist(self.clock() + LEASE)
        try:
            answer = self.service.decisions.validation_score(title, rule["question"], data["route"])
        except BlockingIOError as exc:
            if str(exc) == "decision_busy":
                data["pending"] = None
                data[budget] -= 1
                raise Deferred
            self.retry(getattr(exc, "retry_after", 0) or 15)
        except (TimeoutError, ConnectionError):
            self.retry(15)
        if type(answer) not in (float, int) or not 0 <= answer <= 1:
            raise ValueError("invalid_score")
        data["cache"][key] = answer
        data["failures"] = 0
        data["pending"] = None
        self.calls += 1
        self.persist(self.clock() + LEASE)
        return answer

    def replay(self, fixed, baseline, candidate, held):
        data = self.data
        threshold_only = baseline and candidate["score_key"] == baseline["score_key"]
        if threshold_only:
            for title, expected in fixtures(fixed, False):
                cached = data["cache"].get(cache_key(candidate, title))
                if cached is not None and (cached >= candidate["threshold"]) != expected:
                    raise ValueError("fixed_conflict")
        else:
            cases = fixtures(
                fixed,
                candidate.get("question") != (baseline or {}).get("question")
                and data["learned"].get("policy", {}).get("impact"),
            )
            if len(cases) > data["budget"]:
                raise ValueError("budget")
            for title, expected in cases:
                if (self.score(title, candidate) >= candidate["threshold"]) != expected:
                    raise ValueError("fixed_conflict")
        protected, found, negatives = 0, 0, 0
        for row in held:
            title = row["title"]
            if threshold_only and cache_key(baseline, title) not in data["cache"]:
                raise ValueError("missing_baseline")
            old = bool(baseline and self.score(title, baseline) >= baseline["threshold"])
            new = self.score(title, candidate) >= candidate["threshold"]
            if row["positive"]:
                protected += 1
                if old and not new:
                    raise ValueError("protected_loss")
                found += int(new)
            elif row["reliable"]:
                negatives += 1
                if not baseline and new:
                    raise ValueError("cold_noise")
        if not protected or not negatives or (not baseline and not found):
            raise ValueError("insufficient_holdout")
        data["replay"] = True

    def inspect(self, conn, baseline, candidate):
        data, now = self.data, self.clock()
        keys = [r["item_id"] for r in data["evidence"] + data["holdout"]] + list(data["predictions"])
        rows, _ = feedback.events(
            conn,
            stamp(data['issued'] - 180 * 86400),
            stamp(now + 0.001),
            extra=keys,
            include_legacy_later=any(r.get("legacy_later") for r in data["evidence"] + data["holdout"]),
        )
        by_id = {item: row for row in rows for item in row["members"]}
        checked = []
        for ref in data["evidence"] + data["holdout"]:
            row = by_id.get(ref["item_id"])
            if not row:
                raise ValueError("evidence_changed")
            if row["event"] != ref["event"] and not (
                set(row["eligible_members"]) <= set(ref["members"]) <= set(row["members"])
            ):
                raise ValueError("evidence_changed")
            if any(
                row.get(k) != ref.get(k)
                for k in (
                    "title",
                    "first",
                    "at",
                    "signal",
                    "important",
                    "favorite",
                    "note",
                    "later",
                    "uncertain",
                    "reliable",
                    "quadrant",
                    "surface",
                )
            ):
                raise ValueError("evidence_changed")
            if ref in data["holdout"]:
                checked.append(row)
        for row in checked:
            original = conn.execute(
                """SELECT r.*,r.title AS assessed_title FROM item_recommendations r
                WHERE item_id=?""",
                (row["item_id"],),
            ).fetchone()
            if original and original["title"] == row["title"] and valid(original, baseline, data["route"]):
                data["cache"][cache_key(baseline, original["title"])] = original["probability"]
        pairs = []
        seen = set()
        recovered = set()
        trained = set(data["trained"]) | {i for r in data["holdout"] for i in r['members']}
        for item, prediction in data["predictions"].items():
            row = by_id.get(item)
            if not row or row["uncertain"] or trained.intersection(row["members"]):
                continue
            if not row["signal"] and now < prediction["at"] + WINDOW:
                continue
            if row["event"] in seen or (row["first"] and row["first"] <= prediction["at"]):
                continue
            if not row["first"] and row["signal"]:
                continue
            arrived = conn.execute("SELECT title FROM items WHERE id=?", (item,)).fetchone()
            if not arrived or online.fingerprint(arrived[0]) != prediction["hash"]:
                raise ValueError("title_changed")
            if item not in row["eligible_members"]:
                continue
            members = [data["predictions"].get(k) for k in row["eligible_members"]]
            if not all(m and m["at"] < (row["first"] or now) for m in members):
                continue
            old, new = any(m["old"] for m in members), any(m["new"] for m in members)
            if row["positive"] and new and not old:
                if trained.intersection(row["related"]) or recovered.intersection(row["related"]):
                    continue
                if not self.monitoring and row["possible_hit"]:
                    continue
                recovered.update(row["members"])
            seen.add(row["event"])
            pairs.append((row, old, new))
        return checked, pairs

    def observe(self, baseline, candidate):
        data = self.data
        boundary = data.get("switched", data["issued"])
        observed = (
            sum(p["at"] > boundary for p in data["predictions"].values())
            if self.monitoring
            else len(data["predictions"])
        )
        if observed >= 96:
            return
        current, other = (candidate, baseline) if self.monitoring else (baseline, candidate)
        with closing(self.service.connect()) as conn:
            if current:
                rows = conn.execute(
                    f"""SELECT i.id,i.title,r.status,r.title AS assessed_title,r.rule_version,r.title_hash,
                    r.provider,r.model,r.probability,r.recommended,r.updated_at
                    FROM item_recommendations r JOIN items i ON i.id=r.item_id WHERE r.rule_version=? AND r.status='done'
                    AND r.updated_at>? AND {online.READABLE} AND NOT EXISTS(SELECT 1 FROM item_state s WHERE s.item_id=i.id AND s.read_at IS NOT NULL)
                    ORDER BY r.updated_at DESC,r.item_id DESC LIMIT 128""",
                    (current["version"], boundary),
                ).fetchall()
            else:
                rows = conn.execute(
                    f"""SELECT i.id,i.title,i.created_at FROM items i WHERE i.created_at>=? AND {online.READABLE}
                    AND NOT EXISTS(SELECT 1 FROM item_state s WHERE s.item_id=i.id AND s.read_at IS NOT NULL)
                    ORDER BY i.created_at DESC LIMIT 128""",
                    (stamp(boundary)[:10],),
                ).fetchall()
        context = set().union(*(recommendation_events.terms(r["title"]) for r in data["evidence"]))
        if data["change"]["id"] == "impact":
            context.update(
                recommendation_events.terms(
                    "新规 生效 终止 政策 取消 反转 推翻 撤销 实施 中止 暂停 关键约束 审批 技术突破 调查结论"
                )
            )
        ranked = sorted(rows, key=lambda r: -len(recommendation_events.terms(r["title"]) & context))
        for row in ranked:
            key, title = row["id"], row["title"]
            if observed >= 96:
                break
            if key in data["predictions"] or key in data["trained"]:
                continue
            if current:
                if not valid(row, current, data["route"]):
                    continue
                data["cache"][cache_key(current, title)] = row["probability"]
            elif (feedback.timestamp(row["created_at"]) or 0) <= boundary:
                continue
            if (
                data["validation"] >= data["budget"]
                and other
                and cache_key(other, title) not in data["cache"]
            ):
                break
            if observed >= 4 and context and not (recommendation_events.terms(title) & context):
                continue
            score = self.score(title, other)
            with closing(self.service.connect()) as conn:
                if not conn.execute(
                    f"""SELECT 1 FROM items i WHERE i.id=? AND i.title=? AND {online.READABLE} AND NOT EXISTS(
                        SELECT 1 FROM item_state s WHERE s.item_id=i.id AND (s.read_at IS NOT NULL OR s.first_opened_at IS NOT NULL))
                        AND NOT EXISTS(SELECT 1 FROM article_notes WHERE url=i.url)""",
                    (key, title),
                ).fetchone():
                    continue
            left = bool(current and row["recommended"])
            right = bool(other and score >= other["threshold"])
            observed += 1
            data["predictions"][key] = dict(
                hash=online.fingerprint(title),
                at=self.clock(),
                old=right if self.monitoring else left,
                new=left if self.monitoring else right,
            )

    def step(self):
        try:
            self.review()
        except Deferred as pause:
            data = self.data
            data["defer"] = self.clock() + pause.delay
            status = "waiting" if not self.monitoring and data.get("wait_reason") else None
            self.persist(data["defer"], status=status)

    def review(self):
        data, now = self.data, self.clock()
        with closing(self.service.connect()) as conn:
            conn.execute("BEGIN")
            self.write(conn)
            fixed = online.pinned(conn)
            baseline = data["baseline"]
            candidate = online.compile_rule(fixed, data["learned"])
            if not self.monitoring and now >= data["expires"]:
                raise ValueError("expired")
            if not candidate or candidate == baseline:
                raise ValueError("unchanged")
            checked, pairs = self.inspect(conn, baseline, candidate)
        counts = aggregate(pairs)
        data["counts"] = dict(counts)
        if self.monitoring:
            return self.monitor(pairs, now)
        if data["pending"]:
            self.retry()
        if not data["replay"]:
            self.replay(fixed, baseline, candidate, checked)
        if counts["lost"]:
            raise ValueError("protected_loss")
        if decision(counts, cold=not baseline) in PASSED:
            return self.prepare(fixed, baseline, candidate, counts)
        self.observe(baseline, candidate)
        self.persist(
            min(data["expires"], now + WINDOW) if data["predictions"] else data["expires"],
            status="waiting",
            complete=True,
        )

    def prepare(self, fixed, baseline, candidate, counts):
        data = self.data
        with closing(self.service.connect()) as conn:
            unread = ready_rows(conn)
        ready = [r for r in unread if not baseline or valid(r, baseline, data["route"])]
        threshold_only = baseline and candidate["score_key"] == baseline["score_key"]
        scores = {}
        if threshold_only:
            scores = {row["id"]: row["probability"] for row in ready}
        else:
            needed = {cache_key(candidate, row["title"]) for row in ready} - data["cache"].keys()
            if len(needed) + data["prepared"] > data["prep_limit"]:
                data["counts"].update(remaining=len(needed), inventory=len(unread))
                data["wait_reason"] = "inventory"
                self.persist(min(data["expires"], self.clock() + WINDOW), status="waiting", complete=True)
                return
            for row in ready:
                scores[row["id"]] = self.score(row["title"], candidate, "prepared")
        expected = dict(fixtures(fixed, False))
        for row in ready:
            if (
                row["title"] in expected
                and (scores[row["id"]] >= candidate["threshold"]) != expected[row["title"]]
            ):
                raise ValueError("fixed_conflict")
        before = sum(int(bool(r["recommended"])) for r in ready) if baseline else 0
        after = sum(v >= candidate["threshold"] for v in scores.values())
        verdict = decision(counts, before, after, cold=not baseline)
        data["counts"].update(
            inventory_before=before,
            inventory_after=after,
            inventory=len(ready),
            queued=len(unread) - len(ready),
        )
        return self.activate(unread, scores, candidate, verdict)

    def monitor(self, pairs, now):
        data = self.data
        if data["counts"].get("core_lost"):
            return self.restore("core_lost")
        bad = []
        for index in range(2):
            start = data["switched"] + index * WINDOW
            if now < start + 2 * WINDOW:
                break
            batch = [
                pair for pair in pairs if pair[0]["first"] and start <= pair[0]["first"] < start + WINDOW
            ]
            counts = aggregate(batch)
            if counts["value"] and counts["contrast"] + counts["avoided"] + counts["skips"]:
                bad.append(
                    "loss" if counts["lost"] else "noise" if counts["extra"] > counts["gained"] else ""
                )
        if len(bad) == 2 and bad[0] and bad[0] == bad[1]:
            return self.restore("regression")
        if now < data["monitor_until"]:
            if data["pending"]:
                self.retry()
            self.observe(data["baseline"], online.compile_rule(data["fixed"], data["learned"]))
            self.persist(min(data["monitor_until"], now + WINDOW), complete=True)
        else:
            settle(data)
            self.persist(None, complete=True)

    def activate(self, unread, scores, candidate, verdict):
        data, now = self.data, self.clock()
        version = uuid.uuid4().hex
        with closing(self.service.connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            self.write(conn, finished=True)
            if unread != ready_rows(conn):
                raise Deferred
            job = conn.execute(
                "SELECT * FROM recommendation_learning_jobs WHERE id=? AND status='done'", (data["job"],)
            ).fetchone()
            if not job:
                raise Stale
            conn.execute("DELETE FROM recommendation_snapshot")
            if data["baseline"]:
                conn.executemany(
                    """INSERT INTO recommendation_snapshot VALUES(?,?,?,?,?,?,?,?)""",
                    [
                        (
                            r["id"],
                            r["title_hash"],
                            r["rule_version"],
                            r["provider"],
                            r["model"],
                            r["probability"],
                            r["recommended"],
                            r["updated_at"],
                        )
                        for r in unread
                        if r["id"] in scores
                    ],
                )
            conn.execute("UPDATE recommendation_rule_versions SET status='archived' WHERE status='active'")
            note = summary(data, verdict, now)
            stats = json.loads(job["stats_json"])
            stats["automatic"] = note
            conn.execute(
                """INSERT INTO recommendation_rule_versions(version,status,base_version,period_key,
                learned_json,changes_json,stats_json,period_start,period_end,model_label,trigger_kind,created_at,activated_at)
                VALUES(?,'active',?,?,?,?,?,?,?,?,'scheduled',?,?)""",
                (
                    version,
                    data["base"],
                    job["period_key"],
                    encode(data["learned"]),
                    encode([data["change"]]),
                    encode(stats),
                    job["period_start"],
                    job["period_end"],
                    job["model_label"],
                    stamp(now),
                    stamp(now),
                ),
            )
            conn.execute(
                "UPDATE recommendation_learning_jobs SET result_version=?,stats_json=? WHERE id=?",
                (version, encode(stats), data["job"]),
            )
            conn.execute(
                """UPDATE recommendation_pinned SET rule_version=?,updated_at=?,result_revision=result_revision+1
                WHERE singleton=1""",
                (candidate["version"], now),
            )
            conn.executemany(
                """INSERT INTO item_recommendations(item_id,title,title_hash,rule_version,status,recommended,
                probability,provider,model,updated_at) VALUES(?,?,?,?,'done',?,?,?,?,?)
                ON CONFLICT(item_id) DO UPDATE SET title=excluded.title,title_hash=excluded.title_hash,status='done',
                rule_version=excluded.rule_version,recommended=excluded.recommended,probability=excluded.probability,
                provider=excluded.provider,model=excluded.model,updated_at=excluded.updated_at,attempts=0,
                usage_json=NULL,next_attempt_at=0,lease_token=NULL,lease_until=0,last_error=NULL""",
                [
                    (
                        r["id"],
                        r["title"],
                        online.fingerprint(r["title"]),
                        candidate["version"],
                        scores[r["id"]] >= candidate["threshold"],
                        scores[r["id"]],
                        *data["route"],
                        now,
                    )
                    for r in unread
                    if r["id"] in scores
                ],
            )
            gaps = [row["id"] for row in unread if row["id"] not in scores]
            if gaps:
                online.enqueue(conn, gaps)
            changed = {
                r["id"]: dict(
                    hash=online.fingerprint(r["title"]),
                    at=now,
                    old=bool(r["recommended"]),
                    new=scores[r["id"]] >= candidate["threshold"],
                )
                for r in unread
                if r["id"] in scores
                and bool(data["baseline"] and r["recommended"]) != (scores[r["id"]] >= candidate["threshold"])
            }
            data.update(
                switched=now,
                active=version,
                identity=identity(conn),
                fixed=online.pinned(conn),
                monitor_until=now + 3 * WINDOW,
                predictions=changed,
                cache={},
                validation=0,
                phase="monitoring",
                decision=note,
                lease=0,
            )
            conn.execute(
                """UPDATE recommendation_calibration SET candidate_json=NULL,previous_json=?,latest_json=?,
                checked=activity,revision=revision+1,next_check=? WHERE singleton=1""",
                (encode(data), encode(note), now + WINDOW),
            )

    def restore(self, reason):
        with closing(self.service.connect()) as conn, conn:
            conn.execute("BEGIN IMMEDIATE")
            self.write(conn, finished=True)
            restore(conn, self.data, reason, self.clock())


def settle(data):
    data.update(
        phase="settled", cache={}, trained=[], holdout=[], predictions={}, evidence=[], pending=None, lease=0
    )


def restore(conn, data, reason, now):
    if data["identity"] != identity(conn):
        raise ValueError("recommendation_version_changed")
    base = data["base"]
    conn.execute("UPDATE recommendation_rule_versions SET status='archived' WHERE status='active'")
    if base:
        if not conn.execute(
            """UPDATE recommendation_rule_versions SET status='active',activated_at=?
                WHERE version=? AND status='archived'""",
            (stamp(now), base),
        ).rowcount:
            raise ValueError("recommendation_version_changed")
    baseline = online.compile_rule(online.pinned(conn), online.active_learned(conn))
    if baseline != data['baseline']:
        raise ValueError("recommendation_version_changed")
    version = baseline["version"] if baseline else None
    conn.execute(
        """UPDATE recommendation_pinned SET rule_version=?,updated_at=?,result_revision=result_revision+1
        WHERE singleton=1""",
        (version, now),
    )
    if baseline:
        conn.execute(
            """UPDATE item_recommendations AS r SET rule_version=s.version,provider=s.provider,model=s.model,
            recommended=s.recommended,probability=s.probability,status='done',updated_at=?,lease_token=NULL,
            lease_until=0,attempts=0,usage_json=NULL,last_error=NULL,next_attempt_at=0 FROM recommendation_snapshot AS s
            WHERE r.item_id=s.item_id AND r.title_hash=s.title_hash AND s.version=? AND
            EXISTS (SELECT 1 FROM items i WHERE i.id=r.item_id AND i.title=r.title)
            AND NOT EXISTS (SELECT 1 FROM item_state t WHERE t.item_id=r.item_id AND t.read_at IS NOT NULL)""",
            (now, version),
        )
        online.enqueue(conn)
    online.invalidate(conn, "base_changed", clear_previous=True)
    reject(conn, data, reason, now, rollback=True)


def run(service):
    now = service.clock()
    with closing(service.connect()) as conn, conn:
        row = conn.execute(
            """SELECT c.* FROM recommendation_calibration c
            JOIN recommendation_pinned p ON c.singleton=p.singleton JOIN recommendation_learning_schedule s ON s.singleton=c.singleton
            WHERE c.singleton=1 AND p.enabled=1 AND s.paused=0 AND (c.candidate_json IS NOT NULL OR c.previous_json IS NOT NULL)
            AND c.next_check IS NOT NULL AND (c.next_check<=? OR c.activity<>c.checked)""",
            (now,),
        ).fetchone()
        if not row or not service.decisions:
            return False
        monitoring = not row["candidate_json"]
        data = json.loads(row["previous_json"] if monitoring else row["candidate_json"])
        if data["identity"] != identity(conn):
            return False
        if now < data.get("lease", 0) or now < data.get("defer", 0):
            return False
        if online.has_work(conn, now):
            return False
        data["lease"] = now + LEASE
        column = "previous_json" if monitoring else "candidate_json"
        if not conn.execute(
            f"""UPDATE recommendation_calibration SET revision=revision+1,{column}=?,
                next_check=? WHERE singleton=1 AND revision=?""",
            (encode(data), now + LEASE, row["revision"]),
        ).rowcount:
            return False
    session = Calibration(service, data, row["revision"] + 1, row["activity"], monitoring)
    try:
        try:
            session.step()
        except (ValueError, OSError) as exc:
            reason = str(exc) if isinstance(exc, ValueError) else "validation_failed"
            if monitoring and reason in ("core_lost", "fixed_conflict", "evidence_changed"):
                session.restore(reason)
            else:
                with closing(service.connect()) as conn, conn:
                    conn.execute("BEGIN IMMEDIATE")
                    if (
                        record(conn)["revision"] != session.revision
                        or data["identity"] != identity(conn)
                        or service.clock() >= session.until
                    ):
                        raise Stale
                    if monitoring:
                        data.update(pending=None, lease=0)
                        next_check = min(data["monitor_until"], now + WINDOW)
                        if now >= data["monitor_until"]:
                            settle(data)
                            next_check = None
                        conn.execute(
                            """UPDATE recommendation_calibration SET checked=activity,next_check=?,previous_json=?,
                            revision=revision+1,latest_json=? WHERE singleton=1""",
                            (next_check, encode(data), encode(summary(data, "monitor_paused", now))),
                        )
                    else:
                        reject(conn, data, reason, now)
    except Stale:
        return False
    return True
