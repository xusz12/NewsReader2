import hashlib
import json
from collections import Counter, defaultdict, deque
from datetime import datetime
from zoneinfo import ZoneInfo

import news_classification
from feed_sources import derive_source_key
from recommendation_events import EventIndex, WINDOW, terms


WAIT = 7 * 86400
POSITIVE = ("confirmed_value", "title_interest")
BEIJING = ZoneInfo("Asia/Shanghai")


def timestamp(value):
    if not isinstance(value, str) or not value:
        return None
    if value.endswith("Z"):
        value = value[:-1] + "+00:00"
    try:
        moment = datetime.fromisoformat(value)
        if moment.tzinfo is None:
            moment = moment.replace(tzinfo=BEIJING)
        return moment.timestamp()
    except (TypeError, ValueError, OverflowError):
        return None


def bounds(seconds):
    return datetime.fromtimestamp(seconds, BEIJING).date().isoformat()


def article_rows(conn, start, end, historical, extra=(), *, include_legacy_later=False):
    fields = (
        "read_at",
        "important_at",
        "favorite_at",
        "read_later_joined_at",
        "read_later_done_at",
        "read_later_at",
    )
    lower, upper = bounds(start - WAIT - 86400), bounds(end + 2 * 86400)
    candidates = " UNION ".join(
        f"SELECT item_id FROM item_state WHERE {key}>=? AND {key}<?" for key in fields
    )
    ids = set(extra)
    if not extra:
        ids.update(
            r[0]
            for r in conn.execute(
                f"""{candidates} UNION
        SELECT m.origin_item_id FROM article_note_entries e JOIN article_note_metadata m ON m.note_id=e.id
        WHERE e.created_at>=? AND e.created_at<? AND m.author='user' AND m.origin_item_id IS NOT NULL""",
                [lower, upper] * (len(fields) + 1),
            )
        )
    if not ids:
        return

    def batch_times(name):
        counts = Counter(
            int(t)
            for row in conn.execute(
                f"SELECT {name} FROM item_state WHERE {name}>=? AND {name}<?", (lower, upper)
            )
            if (t := timestamp(row[0])) is not None
        )
        return {t for t, n in counts.items() if n >= 10}

    batches = batch_times("read_at") if historical else set()
    completed_batches = batch_times("read_later_done_at") if include_legacy_later else set()
    days = sorted(
        {
            int(t // 86400)
            for row in conn.execute(
                """SELECT published_at FROM items
        WHERE id IN (SELECT value FROM json_each(?))""",
                (json.dumps(sorted(ids)),),
            )
            if (t := timestamp(row[0])) is not None
        }
    )
    spans = []
    for day in days:
        if spans and day - spans[-1][1] <= 8:
            spans[-1][1] = day
        else:
            spans.append([day, day])
    for first, last in spans:
        ids.update(
            r[0]
            for r in conn.execute(
                "SELECT id FROM items WHERE published_at>=? AND published_at<?",
                (bounds(first * 86400 - WINDOW - 86400), bounds(last * 86400 + WINDOW + 172800)),
            )
        )
    rows = conn.execute(
        f"""SELECT i.id,i.url,i.title,i.source_type,i.source,i.published_at,i.created_at,s.read_at,
            s.read_source,s.read_surface,s.first_opened_at,s.important_at,s.favorite_at,s.read_later_at,
            s.read_later_done_at,s.read_later_joined_at,s.read_later_completion,s.last_withdrawn_at,c.category,
            r.rule_version,r.updated_at AS assessed_at,r.title AS assessed_title,r.title_hash,r.recommended,r.status,r.provider,r.model,r.probability,
            (SELECT MIN(e.created_at) FROM article_note_entries e JOIN article_note_metadata m ON e.id=m.note_id
             WHERE e.url=i.url AND m.origin_item_id=i.id AND m.author='user') AS note_at,
            EXISTS(SELECT 1 FROM article_notes n WHERE n.url=i.url) AS has_note
        FROM json_each(?) k CROSS JOIN items i ON i.id=k.value LEFT JOIN item_state s ON s.item_id=i.id
        LEFT JOIN item_recommendations r ON r.item_id=i.id
        LEFT JOIN item_classifications c ON c.item_id=i.id AND c.title=i.title AND {news_classification.COMPLETED_RESULT_SQL}
        WHERE i.title<>''""",
        [json.dumps(sorted(ids)), *news_classification.RETAINED_RULE_VERSIONS],
    )
    for row in rows:
        read = timestamp(row['read_at'])
        opened = timestamp(row['first_opened_at'])
        joined = timestamp(row['read_later_joined_at'] or row['read_later_at'])
        legacy = timestamp(row['read_later_done_at']) if joined is None else None
        bulk = row["read_later_completion"] == "bulk" or (
            legacy is not None and int(legacy) in completed_batches
        )
        inferred = (
            include_legacy_later and not bulk and not row["read_later_completion"] and legacy is not None
        )
        marks = {name: timestamp(row[name + '_at']) for name in ("important", "favorite", "note")}
        marks["later"] = joined
        signals = {k: t for k, t in marks.items() if t is not None and t < end}
        blocked = bool(row['last_withdrawn_at'] or row['has_note'] or opened or any(marks.values()) or legacy)
        observed = (
            read
            if row['read_source'] in ("feed_scroll", "action", "topic_view", "report_read", None)
            else None
        )
        discovered = min((t for t in (observed, opened, *signals.values()) if t is not None), default=None)
        signal, at, reason = None, None, ""
        if signals and any(start <= t for t in signals.values()):
            signal = "confirmed_value" if set(signals) - {"later"} else "title_interest"
            at = max(signals.values())
        elif inferred and start <= legacy < end:
            signal, at = "title_interest", legacy
            signals["later"] = legacy
        elif legacy and start <= legacy < end:
            reason = "legacy_batch" if bulk else "legacy_later"
        elif read is not None and read < end:
            if blocked:
                reason = "active_or_withdrawn"
            elif row['read_source'] == 'feed_scroll' and row['read_surface'] in (
                'feed',
                'recommended',
                'search',
            ):
                if start <= read + WAIT < end:
                    signal, at = "unmarked", read + WAIT
                elif read + WAIT >= end:
                    reason = "immature"
            elif (
                historical
                and row['read_source'] in (None, 'unknown', 'feed_scroll')
                and start <= read
                and int(read) not in batches
            ):
                signal, at = "historical_unmarked", read
            else:
                reason = row['read_source'] or "unknown_origin"
        valid = (
            row['status'] == "done"
            and row["rule_version"]
            and row["title"] == row["assessed_title"]
            and row["title_hash"] == news_classification.fingerprint(row["title"])
        )
        yield dict(
            item_id=row['id'],
            title=row['title'],
            url=row['url'],
            read=read,
            discovered=discovered,
            published=timestamp(row['published_at']),
            created=timestamp(row['created_at']),
            route=[row["provider"], row["model"]],
            probability=row["probability"] if valid else None,
            version=row['rule_version'],
            match=row['recommended'] if valid else None,
            assessed=row['assessed_at'],
            positive=signal in POSITIVE,
            signal=signal,
            legacy_later=bool(inferred and signal == "title_interest"),
            at=at,
            reason=reason,
            reason_at=legacy if reason in ("legacy_batch", "legacy_later") else read,
            marks=signals,
            blocked=blocked,
            surface=row['read_surface'],
            origin=row['read_source'],
            category=row['category'] if row['category'] in news_classification.CATEGORIES else '未分类',
            source=derive_source_key(row['url'], row['source_type'], row['source']),
        )


def sample_order(row):
    return (
        not row['positive'],
        row['signal'] == 'historical_unmarked',
        row['signal'] == 'title_interest',
        row.get('quadrant') not in ('FN', 'FP'),
        not (row.get('favorite') or row.get('note')),
        hashlib.blake2s(row['item_id'].encode(), digest_size=8).digest(),
    )


def summarize(group, related, reasons, include_unknown=False):
    active = [r for r in group if r['signal']]
    if not active and not include_unknown:
        return
    marks = {k for row in group for k in row['marks']}
    best = min(active or group, key=sample_order)
    positive = best['positive']
    uncertain = bool(related) and not positive
    if not positive and (uncertain or any(r["blocked"] for r in group)):
        if active:
            reasons["ambiguous" if uncertain else "related_action"] += 1
        if not include_unknown:
            return
        best = dict(best, signal=None)
    first = min((r["discovered"] for r in group if r["discovered"] is not None), default=None)
    available = [r for r in group if first and (r['created'] is None or r['created'] < first)]
    timely = [
        r
        for r in available
        if r["match"] is not None and r["assessed"] is not None and r["assessed"] < int(first)
    ]
    selected = [r for r in timely if r["match"]]
    opportunities = [
        r for r in group if r["surface"] == "recommended" and r in selected and r["origin"] == "feed_scroll"
    ]
    seen = [r for r in opportunities if r["signal"] == "unmarked"]
    quadrant = "unknown"
    possible_hit = (
        positive
        and first
        and any(
            r["match"]
            and r["assessed"] is not None
            and r["assessed"] < int(first)
            and (r["created"] is None or r["created"] < first)
            for r in related
        )
    )
    if not uncertain and not best["legacy_later"] and best['signal'] not in (None, 'historical_unmarked'):
        if selected:
            quadrant = "TP" if positive else "FP" if seen else "unknown"
        elif (
            not possible_hit
            and timely
            and len(timely) == len(available)
            and all(r in available for r in active if r['positive'])
        ):
            quadrant = "FN" if positive else "TN"
    if not positive and seen and not uncertain and not any(r["blocked"] for r in group):
        best = seen[0]
    if quadrant == "unknown" and active:
        reasons[
            (
                "uncertain_event"
                if uncertain
                else "not_timely" if len(timely) < len(available) else "unknown_delivery"
            )
        ] += 1
    members = sorted(r["item_id"] for r in group)
    event = hashlib.blake2s(json.dumps(members).encode(), digest_size=10).hexdigest()
    reliable = (
        not uncertain
        and best["signal"] == "unmarked"
        and best["published"] is not None
        and best["surface"] in ("recommended", "feed")
        and (best["surface"] != "recommended" or bool(seen))
        and not (best['version'] and not timely)
    )
    return {
        **best,
        'event': event,
        'members': members,
        'related': sorted(r["item_id"] for r in related) if positive else [],
        'first': first,
        'uncertain': uncertain,
        'signal': "confirmed_value" if positive and marks - {"later"} else best["signal"],
        'version': (selected or timely or [{}])[0].get("version"),
        'covered_by': [r["item_id"] for r in selected],
        'possible_hit': bool(possible_hit),
        'eligible_members': [
            r["item_id"] for r in group if not first or r["created"] is None or r["created"] <= first
        ],
        'opportunity': bool(opportunities),
        'quadrant': quadrant,
        'reliable': reliable,
        **{k: k in marks for k in ("important", "favorite", "note", "later")},
    }


def events(conn, period_start, period_end, historical=False, extra=(), *, include_legacy_later=False):
    start, end = timestamp(period_start), timestamp(period_end)
    required = set(extra)
    rows = list(article_rows(conn, start, end, historical, extra, include_legacy_later=include_legacy_later))
    raw = sum(bool(row['signal']) for row in rows)
    reasons = Counter(r['reason'] for r in rows if r['reason'] and (r['reason_at'] or 0) >= start - WAIT)
    index = EventIndex(rows)
    for row in sorted(rows, key=lambda r: (not r['signal'], r["published"] or 0, r["item_id"])):
        index.add(row)
    result, duplicates = [], 0
    for i, group in enumerate(index.groups):
        duplicates += max(0, sum(bool(r['signal']) for r in group) - 1)
        if extra and not any(row["item_id"] in required for row in group):
            continue
        related = [item for neighbor in index.related.get(i, ()) for item in index.groups[neighbor]]
        event = summarize(group, related, reasons, bool(extra))
        if event:
            result.append(event)
    return result, dict(raw=raw, duplicates=duplicates, excluded=dict(reasons))


def read_samples(conn, period_start, period_end, historical):
    return events(conn, period_start, period_end, historical)[0]


def stratified(rows, limit):
    groups = defaultdict(deque)
    for row in rows:
        groups[row['category'], row['source'], int(row['at'] // 86400)].append(row)
    active = deque(groups.values())
    result = []
    while active and len(result) < limit:
        group = active.popleft()
        result.append(group.popleft())
        if group:
            active.append(group)
    return result


def balanced(rows):
    pools = []
    for signal in POSITIVE:
        group = [row for row in rows if row["signal"] == signal]
        pools.append(
            deque(
                r
                for fn in (True, False)
                for r in stratified([row for row in group if (row["quadrant"] == 'FN') == fn], 150)
            )
        )
    while any(pools):
        for key in (0, 1, 0):
            if pools[key]:
                yield pools[key].popleft()


def contrasts(positives, negative):
    nearby, used = [], set()
    by_term = defaultdict(list)
    for row in negative:
        if row["reliable"]:
            for token in terms(row["title"]):
                by_term[token].append(row)
    for n, pos in enumerate(positives, 1):
        if pos["uncertain"]:
            continue
        candidates = {}
        for word in sorted(terms(pos["title"]), key=lambda word: (-len(word), word)):
            if len(word) < 3 and len(by_term.get(word, ())) > 25:
                continue
            for row in by_term.get(word, ())[:100]:
                if row["event"] in used or row["event"] in candidates:
                    continue
                score = (
                    row["quadrant"] == "FP",
                    len(word),
                    row['category'] == pos['category'],
                    row['source'] == pos['source'],
                    -abs(row["at"] - pos["at"]),
                )
                candidates[row["event"]] = score, word, row
        if candidates:
            _, word, chosen = max(candidates.values(), key=lambda entry: entry[0])
            used.add(chosen["event"])
            pos.update(pair=f"P{n}", shared=word)
            nearby.append(dict(chosen, pair=f"P{n}", shared=word))
    generic = [r for r in negative if r["event"] not in used]
    ordinary = stratified([r for r in generic if r['signal'] == "unmarked" and r['quadrant'] != "FP"], 200)
    priority = stratified([r for r in generic if r['quadrant'] == "FP"], 200)
    history = stratified([r for r in generic if r['signal'] == "historical_unmarked"], 200)
    return (nearby + ordinary[:20] + priority + ordinary[20:] + history)[:200]


def select(rows, stats):
    rows = sorted(rows, key=sample_order)
    positive = [r for r in rows if r["positive"]]
    negative = [r for r in rows if not r["positive"]]
    recent = [r for r in rows if r['signal'] != 'historical_unmarked']
    stats.update(
        positive=len(positive),
        negative=len(negative),
        quadrants=dict(Counter(row['quadrant'] for row in recent)),
        historical_negative=len(rows) - len(recent),
        recent_negative=len(recent) - len(positive),
        signals=dict(Counter(row['signal'] for row in rows)),
        rate_total=len(recent),
        marked_rate=round(len(positive) / len(recent), 4) if recent else None,
    )
    for facet in ('category', 'source'):
        counts = defaultdict(lambda: dict(positive=0, negative=0))
        for row in recent:
            counts[row[facet]]['positive' if row['positive'] else 'negative'] += 1
        stats[facet] = {
            key: {**totals, 'marked_rate': round(totals['positive'] / sum(totals.values()), 3)}
            for key, totals in counts.items()
        }
    reserve = list(balanced(positive))[:150]
    picks = reserve + contrasts(reserve, negative)
    stats["selected"] = dict(Counter(r["signal"] for r in picks))
    return stats, {f"S{i}": row for i, row in enumerate(picks, 1)}


def collect(conn, start, end, historical, *, include_legacy_later=False):
    rows, stats = events(conn, start, end, historical, include_legacy_later=include_legacy_later)
    return select(rows, stats)
