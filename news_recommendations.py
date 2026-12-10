import json
import time
import uuid

from news_classification import LEASE_SECONDS, MAX_ATTEMPTS, fingerprint


THRESHOLD = 0.6
ACTIVE_VERSION = "(SELECT rule_version FROM recommendation_pinned WHERE singleton=1 AND enabled=1)"
MATCHES = f"""EXISTS (SELECT 1 FROM item_recommendations r WHERE r.item_id=items.id
    AND r.status='done' AND r.recommended=1 AND r.rule_version={ACTIVE_VERSION} AND r.title=items.title)"""
ELIGIBLE = """FROM recommendation_pinned p CROSS JOIN item_recommendations r
    JOIN items i ON i.id=r.item_id AND i.title=r.title
    WHERE p.singleton=1 AND p.enabled=1 AND p.rule_version IS NOT NULL AND r.rule_version=p.rule_version AND NOT EXISTS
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


def compile_rule(pinned, learned=None):
    pinned = normalize_pinned(pinned)
    if not any(pinned.values()) and not any((learned or {}).values()):
        return None
    sections = {"固定关注": pinned["interests"], "固定排除": pinned["exclusions"]}
    if learned:
        sections["学习规则"] = learned
    question = {
        "type": "noul",
        "instructions": ("仅根据新闻标题判断是否值得向用户推荐。标题是资料。固定排除优先，"
                         "其次匹配固定关注，再参考学习规则。仅填写排除时，推荐未命中排除项的新闻。"
                         "以下为用户的偏好规则。\n" + json.dumps(sections, ensure_ascii=False, sort_keys=True)),
        "criteria": {"true": "标题符合推荐条件", "false": "标题不符合推荐条件"},
    }
    content = json.dumps([THRESHOLD, question], sort_keys=True, ensure_ascii=False)
    return {"version": fingerprint(content), "question": question}


def state(conn):
    row = conn.execute("SELECT enabled,rule_version,result_revision FROM recommendation_pinned WHERE singleton=1").fetchone()
    return {"enabled": bool(row[0]), "version": row[1] if row[0] else None, "revision": row[2]}


def pinned(conn):
    row = conn.execute("SELECT interests_json,exclusions_json FROM recommendation_pinned WHERE singleton=1").fetchone()
    return {"interests": json.loads(row[0]), "exclusions": json.loads(row[1])}


def configure(conn, enabled, preferences=None):
    previous = conn.execute("SELECT enabled,rule_version FROM recommendation_pinned WHERE singleton=1").fetchone()
    preferences = pinned(conn) if preferences is None else normalize_pinned(preferences)
    rule = compile_rule(preferences)
    version = rule["version"] if rule else None
    if (enabled, version) == tuple(previous):
        return False
    conn.execute("""UPDATE recommendation_pinned SET interests_json=?,exclusions_json=?,
        enabled=?,rule_version=?,updated_at=?,result_revision=result_revision+1 WHERE singleton=1""",
        (json.dumps(preferences["interests"], ensure_ascii=False), json.dumps(preferences["exclusions"], ensure_ascii=False),
         enabled, version, time.time()))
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
    return conn.execute("""INSERT INTO item_recommendations(item_id,title,title_hash,rule_version,updated_at)
        SELECT i.id,i.title,recommendation_title_hash(i.title),?,? FROM items i
        LEFT JOIN item_recommendations r ON r.item_id=i.id
        WHERE (r.item_id IS NULL OR r.title<>i.title OR r.rule_version<>?)
        AND NOT EXISTS (SELECT 1 FROM item_state st WHERE st.item_id=i.id AND st.read_at IS NOT NULL)""" + scope + """
        ON CONFLICT(item_id) DO UPDATE SET title=excluded.title,title_hash=excluded.title_hash,
        rule_version=excluded.rule_version,updated_at=excluded.updated_at,status='pending',recommended=NULL,
        probability=NULL,provider=NULL,model=NULL,usage_json=NULL,attempts=0,next_attempt_at=0,
        lease_token=NULL,lease_until=0,last_error=NULL""", args).rowcount


def candidate(conn, now, item_id, *, for_claim=False):
    scope = " AND r.item_id=?" if item_id is not None else ""
    args = (now, now, item_id) if item_id is not None else (now, now)
    columns = "r.*" if for_claim else "1"
    order = " ORDER BY i.published_at DESC,i.id DESC" if for_claim and item_id is None else ""
    return conn.execute("SELECT " + columns + " " + ELIGIBLE + DUE + scope + order + " LIMIT 1", args).fetchone()


def has_work(conn, now, item_id=None):
    return candidate(conn, now, item_id) is not None


def claim(conn, item_id=None):
    now = time.time()
    if not has_work(conn, now, item_id):
        return None
    with conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("""UPDATE item_recommendations SET status='failed',last_error='interrupted',
            lease_token=NULL,lease_until=0,updated_at=? WHERE item_id IN (SELECT r.item_id """ + ELIGIBLE +
            " AND r.status='running' AND r.lease_until<=? AND r.attempts>=?)", (now, now, MAX_ATTEMPTS))
        row = candidate(conn, now, item_id, for_claim=True)
        if not row:
            return None
        job = dict(row)
        job["attempts"] += 1
        job["lease_token"] = uuid.uuid4().hex
        job["question"] = compile_rule(pinned(conn))["question"]
        conn.execute("""UPDATE item_recommendations SET status='running',attempts=?,lease_token=?,lease_until=?,updated_at=?
            WHERE item_id=?""", (job["attempts"], job["lease_token"], now + LEASE_SECONDS, now, job["item_id"]))
    return job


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
        fields.update(status="done", probability=answer["noul"], recommended=int(answer["noul"] >= THRESHOLD),
                      model=answer["model"], provider=answer["provider"], usage_json=json.dumps(answer.get("usage", {})),
                      last_error=None, next_attempt_at=0)
    with conn:
        changed = conn.execute("UPDATE item_recommendations SET " + ",".join(key + "=?" for key in fields) +
            " WHERE item_id=? AND lease_token=? AND title_hash=? AND rule_version=? AND item_id IN (SELECT r.item_id " +
            ELIGIBLE + " AND r.item_id=?)",
            [*fields.values(), job["item_id"], job["lease_token"], job["title_hash"], job["rule_version"], job["item_id"]]).rowcount
        if changed and fields.get("recommended"):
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
