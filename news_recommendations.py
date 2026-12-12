import json
import time
import uuid

import edit_versions
from feed_sources import is_bloomberg_video_url, visible_news_sql
from news_classification import LEASE_SECONDS, MAX_ATTEMPTS, fingerprint


THRESHOLD = 0.6
ACTIVE_VERSION = "(SELECT rule_version FROM recommendation_pinned WHERE singleton=1 AND enabled=1)"
MATCHES = f"""EXISTS (SELECT 1 FROM item_recommendations r WHERE r.item_id=items.id
    AND r.status='done' AND r.recommended=1 AND r.rule_version={ACTIVE_VERSION} AND r.title=items.title)"""
READABLE = f"TRIM(i.title)<>'' AND {visible_news_sql('i', by_id=True)}"
ELIGIBLE = f"""FROM recommendation_pinned p CROSS JOIN item_recommendations r
    JOIN items i ON i.id=r.item_id AND i.title=r.title
    WHERE p.singleton=1 AND p.enabled=1 AND p.rule_version IS NOT NULL AND r.rule_version=p.rule_version AND {READABLE} AND NOT EXISTS
    (SELECT 1 FROM item_state st WHERE st.item_id=r.item_id AND st.read_at IS NOT NULL)"""
DUE = " AND ((r.status='pending' AND r.next_attempt_at<=?) OR (r.status='running' AND r.lease_until<=?))"


def parse_filter(value):
    if type(value) in (str, int) and str(value) in ("0", "1"):
        return str(value) == "1"
    raise ValueError("invalid_recommended")


def normalize_pinned(value):
    if not isinstance(value, dict) or set(value) != {"interests", "exclusions"}:
        raise ValueError("invalid_recommendation_pinned")
    result = {}
    for key in ("interests", "exclusions"):
        lines = value[key]
        if not isinstance(lines, list) or not all(isinstance(line, str) for line in lines):
            raise ValueError("invalid_recommendation_pinned")
        result[key] = list(dict.fromkeys(line.strip() for line in lines if line.strip()))
    return result


def active_learned(conn):
    row = conn.execute("SELECT learned_json FROM recommendation_rule_versions WHERE status='active'").fetchone()
    return json.loads(row[0]) if row else None


def compile_rule(pinned, learned=None):
    pinned = normalize_pinned(pinned)
    learned = learned or {}
    blocks = {}
    for group, label in (("interests", "关注"), ("exclusions", "排除")):
        lines = []
        if pinned[group]:
            lines.append("固定" + label)
            lines.extend("• " + rule for rule in pinned[group])
        weighted = sorted(learned.get(group, []), key=lambda rule: (-rule["weight"], rule["rule"]))
        if weighted:
            lines.append("学习" + label)
            lines.extend(f"• 权重 {float(rule['weight'])}　{rule['rule']}" for rule in weighted)
        blocks[group] = "\n".join(lines)
    if not any(blocks.values()):
        return None
    if blocks["interests"]:
        instructions = ("这条标题主要更新的事，是否正是用户某项关注想了解的？"
                        "将关注条件按意思匹配：标题说清相关对象正在发生的具体变化，或者该事项带来的直接影响，即可命中。"
                        "“或”列出的情形可分别命中，“等”允许同类对象，同义说法也有效。"
                        "尊重条件明确限定的对象范围和必要关系。消息处于研究、计划、决策或实施阶段，按该条关注自身的要求判断。")
        if pinned["exclusions"]:
            instructions += "固定排除最优先，命中即排除。"
        if pinned["interests"]:
            instructions += "通过固定排除后，命中固定关注即推荐。" if pinned["exclusions"] else "命中固定关注即推荐。"
        if learned.get("interests") or learned.get("exclusions"):
            instructions += "固定条件未决定的标题，取实际命中的最高权重学习条件，同权重排除优先。学习权重仅排序，不是标题得分。"
        yes = ("新闻的核心事实是下列任一关注所跟踪的对象与变化的一则具体消息。"
               "可以报道新动作、新证据、预期的具体变化，也可以报道它已经造成的直接后果。"
               "所命中的关注在优先级上胜出，即推荐。\n" + blocks["interests"])
        no = ("标题的核心事件在所有关注条件之外，默认不推荐。只借用了相关名字或行业背景，"
              "对规则关心的事项没有给出具体消息，也属于这一项。")
        if blocks["exclusions"]:
            no += "\n实际命中的排除条件按优先级胜出时排除。\n" + blocks["exclusions"]
    else:
        instructions = "这是一份仅填写了排除条件的新闻筛选规则。仅根据标题的核心事件逐项检查排除条件。"
        yes = "标题未命中下列任何排除条件时推荐。"
        no = "标题的核心事件命中以下任一排除条件时排除。\n" + blocks["exclusions"]
    policy = learned.get("policy", {})
    threshold = policy.get("threshold", THRESHOLD)
    if policy.get("impact") and blocks["interests"]:
        instructions = ("仅依据这个标题，结合阅读偏好、具体变化及直接影响，判断现在是否值得读。"
                        "固定排除优先于固定关注，之后按最高权重的命中条件判断，同权重排除优先。"
                        "个人关注和重大变化满足其中一项即可。排除条件胜出时仍须落选。不得猜测标题以外的事实。")
        yes = ("明确命中关注的实质变化，或即使不在已知兴趣内，也有明确广泛或直接影响的政策生效、项目中止、"
               "关键技术约束改变、重大证据反转。\n" + blocks["interests"])
        no = ("优先级更高的排除条件已命中，或既无相关具体变化也未明确重要影响。"
              "只有公司名、热门词、例行转述或空泛宣称重大均不足以入选。\n" + blocks["exclusions"])
    question = {"type": "noul", "instructions": "新闻标题是供判断的资料。" + instructions,
                "criteria": {"true": yes, "false": no}}
    content = json.dumps([threshold, question], sort_keys=True, ensure_ascii=False)
    return {"version": fingerprint(content), "question": question, "threshold":threshold,
            "score_key":fingerprint(json.dumps(question,sort_keys=True,ensure_ascii=False))}


def state(conn):
    row = conn.execute("SELECT enabled,rule_version,result_revision FROM recommendation_pinned WHERE singleton=1").fetchone()
    return {"enabled": bool(row[0]), "version": row[1] if row[0] else None, "revision": row[2]}


def pinned(conn):
    row = conn.execute("SELECT interests_json,exclusions_json FROM recommendation_pinned WHERE singleton=1").fetchone()
    return {"interests": json.loads(row[0]), "exclusions": json.loads(row[1])}


def pinned_snapshot(conn):
    values = pinned(conn)
    revision = conn.execute("SELECT pinned_revision FROM recommendation_pinned WHERE singleton=1").fetchone()[0]
    return values, edit_versions.snapshot(edit_versions.library(conn), revision, values)


def merge_pinned(conn, patch, base):
    if not isinstance(patch, dict) or not patch or not set(patch) <= {"interests", "exclusions"}:
        raise ValueError("invalid_recommendation_pinned")
    current, state = pinned_snapshot(conn)
    values = normalize_pinned({**current, **patch})
    if base is None and state["revision"] == 0 and not any(current.values()):
        return values
    fields = base.get("fields") if isinstance(base, dict) else None
    changes = {key: values[key] for key in patch
               if not isinstance(fields, dict) or fields.get(key) != edit_versions.digest(values[key])}
    edit_versions.verify(conn, base, state["revision"], current, changes)
    return {**current, **changes}


def invalidate(conn, reason, *, clear_previous=False):
    conn.execute("""UPDATE recommendation_calibration SET revision=revision+1,candidate_json=NULL,
        previous_json=CASE WHEN ? THEN NULL ELSE previous_json END,next_check=NULL,
        latest_json=CASE WHEN candidate_json IS NOT NULL THEN json_object('status',?,'at',strftime('%Y-%m-%dT%H:%M:%SZ','now'))
                         ELSE latest_json END WHERE singleton=1""", (clear_previous, reason))
    if clear_previous:
        conn.execute("DELETE FROM recommendation_snapshot")
    conn.execute("""UPDATE recommendation_learning_jobs SET status='skipped',skip_reason=?,
        lease_until=0,lease_token=NULL,updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now')
        WHERE trigger_kind='scheduled' AND status IN ('running','pending')""", (reason,))


def configure(conn, enabled, preferences=None, *, learning_interval_months=None, now=None):
    previous = conn.execute("SELECT enabled,rule_version FROM recommendation_pinned WHERE singleton=1").fetchone()
    saved = pinned(conn)
    preferences = saved if preferences is None else normalize_pinned(preferences)
    if enabled or learning_interval_months is not None:
        conn.execute("""UPDATE recommendation_learning_schedule SET
            learning_interval_months=COALESCE(:interval,learning_interval_months),
            activated_at=CASE WHEN :enabled THEN COALESCE(activated_at,:now) ELSE activated_at END,
            scheduled_through=CASE WHEN :enabled THEN :now ELSE scheduled_through END
            WHERE singleton=1 AND (learning_interval_months<>:interval OR
                (:enabled AND (:was_disabled OR activated_at IS NULL)))""",
            dict(interval=learning_interval_months, enabled=enabled, was_disabled=not previous[0],
                 now=time.time() if now is None else now))
    rule = compile_rule(preferences, active_learned(conn))
    version = rule["version"] if rule else None
    if (enabled, version) == tuple(previous) and saved == preferences:
        return False
    conn.execute("""UPDATE recommendation_pinned SET interests_json=?,exclusions_json=?,
        enabled=?,rule_version=?,updated_at=?,pinned_revision=pinned_revision+?,result_revision=result_revision+1 WHERE singleton=1""",
        (json.dumps(preferences["interests"], ensure_ascii=False), json.dumps(preferences["exclusions"], ensure_ascii=False),
         enabled, version, time.time(), int(saved != preferences)))
    if previous[0] and not enabled or saved != preferences:
        invalidate(conn, 'disabled' if not enabled else 'base_changed', clear_previous=saved != preferences)
    if enabled and not previous[0]:
        conn.execute("""UPDATE recommendation_calibration SET next_check=? WHERE json_extract(previous_json,'$.phase')='monitoring'""",
                     (time.time() if now is None else now,))
    if enabled and version:
        enqueue(conn)
    elif previous[0] and previous[1]:
        conn.execute("""UPDATE item_recommendations SET status='pending',lease_token=NULL,lease_until=0,
            attempts=MAX(0,attempts-1),next_attempt_at=0,updated_at=? WHERE status='running' AND NOT EXISTS
            (SELECT 1 FROM item_state st WHERE st.item_id=item_recommendations.item_id AND st.read_at IS NOT NULL)""",
            (time.time(),))
    return True


def enqueue(conn, item_ids=None):
    version = conn.execute(f"SELECT {ACTIVE_VERSION}").fetchone()[0]
    if not version or item_ids == []:
        return 0
    scope = " AND i.id IN (SELECT value FROM json_each(?))" if item_ids is not None else ""
    args = [version, time.time(), version]
    if item_ids is not None:
        args.append(json.dumps(item_ids))
    conn.create_function("recommendation_title_hash", 1, fingerprint, deterministic=True)
    conn.create_function("is_bloomberg_video_url", 1, is_bloomberg_video_url, deterministic=True)
    return conn.execute(f"""INSERT INTO item_recommendations(item_id,title,title_hash,rule_version,updated_at)
        SELECT i.id,i.title,recommendation_title_hash(i.title),?,? FROM items i
        LEFT JOIN item_recommendations r ON r.item_id=i.id
        WHERE (r.item_id IS NULL OR r.title<>i.title OR r.rule_version<>?) AND {READABLE}
        AND NOT EXISTS (SELECT 1 FROM item_state st WHERE st.item_id=i.id AND st.read_at IS NOT NULL)""" + scope + """
        ON CONFLICT(item_id) DO UPDATE SET title=excluded.title,title_hash=excluded.title_hash,
        rule_version=excluded.rule_version,updated_at=excluded.updated_at,status='pending',recommended=NULL,
        probability=NULL,provider=NULL,model=NULL,usage_json=NULL,attempts=0,next_attempt_at=0,
        lease_token=NULL,lease_until=0,last_error=NULL""", args).rowcount


def candidate(conn, now, item_id, *, for_claim=False):
    scope = " AND d.item_id=?" if item_id is not None else ""
    args = (now, item_id) if item_id is not None else (now,)
    if not for_claim:
        return conn.execute(f"""SELECT 1 FROM recommendation_due d WHERE d.rule_version={ACTIVE_VERSION}
            AND d.running IN (0,1) AND d.due<=?{scope} LIMIT 1""", args).fetchone()
    index = "INDEXED BY idx_due_priority" if item_id is None else ""
    return conn.execute(f"""SELECT r.* FROM recommendation_due d {index}
        CROSS JOIN item_recommendations r ON r.item_id=d.item_id WHERE d.rule_version={ACTIVE_VERSION}
        AND d.due<=?{scope} ORDER BY d.published_at DESC,d.item_id DESC LIMIT 1""", args).fetchone()


def has_work(conn, now, item_id=None):
    return candidate(conn, now, item_id) is not None


def claim(conn, item_id=None):
    now = time.time()
    if not has_work(conn, now, item_id):
        return None
    with conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(f"""UPDATE item_recommendations SET status='failed',last_error='interrupted',
            lease_token=NULL,lease_until=0,updated_at=? WHERE attempts>=? AND item_id IN (
                SELECT d.item_id FROM recommendation_due d WHERE d.rule_version={ACTIVE_VERSION}
                AND d.running=1 AND d.due<=?)""", (now, MAX_ATTEMPTS, now))
        row = candidate(conn, now, item_id, for_claim=True)
        if not row:
            return None
        job = dict(row)
        job["attempts"] += 1
        job["lease_token"] = uuid.uuid4().hex
        rule = compile_rule(pinned(conn), active_learned(conn))
        if not rule or rule["version"] != job["rule_version"]:
            return None
        job.update(question=rule["question"],threshold=rule["threshold"])
        conn.execute("""UPDATE item_recommendations SET status='running',attempts=?,lease_token=?,lease_until=?,updated_at=?
            WHERE item_id=?""", (job["attempts"], job["lease_token"], now + LEASE_SECONDS, now, job["item_id"]))
    return job


def reusable(conn, job, provider, model):
    row = conn.execute("""SELECT probability FROM item_recommendations WHERE status='done' AND title_hash=?
        AND rule_version=? AND provider=? AND model=? AND title=? AND probability BETWEEN 0 AND 1
        ORDER BY updated_at DESC LIMIT 1""", (job["title_hash"], job["rule_version"], provider, model, job["title"])).fetchone()
    if row:
        return dict(noul=row[0], provider=provider, model=model, usage=dict(reused=True))


def finish(conn, job, answer, error):
    now = time.time()
    attempts = job["attempts"]
    fields = {"lease_token": None, "lease_until": 0, "updated_at": now}
    if error or not answer:
        exempt = bool(error and (error.block_config or error.rate_limited))
        retry = exempt or (error and error.retryable and attempts < MAX_ATTEMPTS)
        fields.update(status="pending" if retry else "failed", attempts=attempts - int(exempt),
                      next_attempt_at=now + error.retry_after if retry else 0,
                      last_error=error.code if error else "invalid_response")
    else:
        fields.update(status="done", probability=answer["noul"], recommended=int(answer["noul"] >= job.get("threshold",THRESHOLD)),
                      model=answer["model"], provider=answer["provider"], usage_json=json.dumps(answer.get("usage", {})),
                      last_error=None, next_attempt_at=0)
    with conn:
        changed = conn.execute("UPDATE item_recommendations SET " + ",".join(key + "=?" for key in fields) +
            " WHERE item_id=? AND lease_token=? AND title_hash=? AND rule_version=? AND item_id IN (SELECT r.item_id " +
            ELIGIBLE + " AND r.item_id=?)",
            [*fields.values(), job["item_id"], job["lease_token"], job["title_hash"], job["rule_version"], job["item_id"]]).rowcount
        if changed and (fields["status"] != "pending" or error and (error.rate_limited or error.block_config)):
            conn.execute("UPDATE recommendation_pinned SET result_revision=result_revision+1 WHERE singleton=1")
        return changed


def progress(conn):
    result = dict.fromkeys(("pending", "running", "failed", "done"), 0)
    result.update(conn.execute("SELECT r.status,COUNT(*) " + ELIGIBLE + " GROUP BY r.status"))
    return result


def retry_failed(conn, blocked_error=None):
    return conn.execute("""UPDATE item_recommendations SET status='pending',
        attempts=CASE WHEN status='failed' THEN 0 ELSE attempts END,last_error=NULL,next_attempt_at=0,
        updated_at=? WHERE item_id IN (SELECT r.item_id """ + ELIGIBLE + """
        AND (r.status='failed' OR (r.status='pending' AND r.last_error=?)))""",
        (time.time(), blocked_error)).rowcount


def scope_progress(conn,joins,where,args,state):
    counts = dict.fromkeys(("pending","running","failed","done"),0)
    if state["version"]:
        totals = conn.execute(f"""SELECT COALESCE(rec.status,'pending'),COUNT(*) FROM items {joins}
            LEFT JOIN item_recommendations rec ON rec.item_id=items.id AND rec.title=items.title AND rec.rule_version=?
            {where} AND st.read_at IS NULL AND TRIM(items.title)<>'' GROUP BY 1""", [state["version"],*args])
        counts.update(totals)
    return counts


def notice(state, counts, service, *, filtered=False):
    if not state["enabled"]:
        return None
    def message(code,text,section=None):
        return dict(code=code,text=text,section=section)
    if not state["version"]:
        return message("no_rules","尚无推荐规则。可填写固定喜好，或继续阅读，等待 NR 从标记中学习。","recommendations")
    pending = counts["pending"] + counts["running"]
    if pending:
        text = f"{pending} 条未读新闻等待判断。"
        if not service["configured"]:
            return message("missing",text+"缺少可用的判断服务，请检查服务密钥和备用设置。","classification")
        if service["throttle"]["cooldown_seconds"] or service["throttle"]["rate_limited"]:
            return message("limited",text+"判断服务暂时限流，稍后自动重试。")
        if service["error"] or service["waiting_for_service"]:
            return message("blocked",text+"判断服务暂不可用，请检查配置或恢复评估。","recommendations")
    if counts["failed"]:
        return message("partial",f"{counts['failed']} 条未读新闻判断失败，可重试失败项。","recommendations")
    if pending:
        return message("pending",text+"完成后将自动更新。")
    if not sum(counts.values()):
        return message("empty","此范围没有未读新闻。" if filtered else "未读新闻已读完，有新消息时会自动判断。")
    return message("unmatched","当前筛选范围没有匹配的推荐，可切换来源或清除搜索。" if filtered else "目前没有符合推荐条件的未读新闻。")
