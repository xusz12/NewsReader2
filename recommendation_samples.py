import hashlib
import json
import math
import re
import unicodedata
from collections import Counter, defaultdict, deque
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import news_classification
from feed_sources import derive_source_key


MARKS = ("important_at", "favorite_at", "read_later_at", "read_later_done_at")
WINDOW = 72 * 3600
TITLE_SIMILARITY = 0.45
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


def note_owners(conn, lower, upper, start, end):
    notes = conn.execute("""SELECT e.url,e.created_at,m.origin_item_id FROM article_note_entries e
        LEFT JOIN article_note_metadata m ON e.id=m.note_id WHERE e.created_at>=? AND e.created_at<?
        UNION ALL SELECT n.url,n.created_at,NULL FROM article_notes n WHERE n.created_at>=? AND n.created_at<?
        AND NOT EXISTS (SELECT 1 FROM article_note_entries e WHERE e.url=n.url)""", (lower, upper, lower, upper))
    owners = set()
    candidates = {}
    for url, marked, origin in notes:
        at = timestamp(marked)
        if not url or at is None or not start <= at < end:
            continue
        if origin:
            owners.add(origin)
            continue
        if url not in candidates:
            candidates[url] = [(key, timestamp(when)) for key, when in conn.execute("""
                SELECT i.id,s.read_at FROM items i JOIN item_state s ON s.item_id=i.id
                WHERE i.url=? AND s.read_at IS NOT NULL""", (url,))]
        eligible = [key for key, read in candidates[url] if read is not None and read <= at]
        if len(eligible) == 1:
            owners.add(eligible[0])
    return owners


def read_second(value):
    moment = timestamp(value)
    return int(moment) if moment is not None else None


def read_samples(conn, period_start, period_end, historical):
    start, end = timestamp(period_start), timestamp(period_end)
    lower = (datetime.fromtimestamp(start, BEIJING) - timedelta(days=1)).date().isoformat()
    upper = (datetime.fromtimestamp(end, BEIJING) + timedelta(days=2)).date().isoformat()
    owners = note_owners(conn, lower, upper, start, end)
    batch_seconds = set()
    if historical:
        conn.create_function("learning_read_second", 1, read_second, deterministic=True)
        batch_seconds = {row[0] for row in conn.execute("""SELECT learning_read_second(read_at)
            FROM item_state WHERE read_at>=? AND read_at<? GROUP BY 1 HAVING count(*)>=10""", (lower, upper))}
    fields = ("read_at", *MARKS)
    candidates = " UNION ".join(f"SELECT item_id FROM item_state WHERE {key}>=? AND {key}<?" for key in fields)
    rows = conn.execute(f"""WITH candidates(id) AS ({candidates} UNION SELECT value FROM json_each(?))
        SELECT i.id,i.url,i.title,i.source_type,i.source,i.published_at,s.read_at,s.read_source,
            {','.join('s.' + key for key in MARKS)},c.category,
            CASE WHEN r.status='done' AND r.title=i.title THEN r.recommended END AS matched,r.rule_version,r.updated_at AS assessed_at,
            EXISTS(SELECT 1 FROM article_notes n WHERE n.url=i.url) AS has_note
        FROM candidates k JOIN items i ON i.id=k.id JOIN item_state s ON s.item_id=k.id
        LEFT JOIN item_recommendations r ON r.item_id=k.id
        LEFT JOIN item_classifications c ON c.item_id=k.id AND c.title=i.title AND {news_classification.COMPLETED_RESULT_SQL}
        WHERE s.read_at IS NOT NULL AND i.title<>''""",
        [*[lower, upper] * len(fields), json.dumps(sorted(owners)), *news_classification.RETAINED_RULE_VERSIONS])
    result = []
    for row in rows:
        read = timestamp(row['read_at'])
        if read is None or read >= end:
            continue
        marks = [timestamp(row[key]) for key in MARKS]
        in_window = [t is not None and start <= t < end for t in marks]
        if row['id'] in owners or any(in_window[:2]):
            signal = "confirmed_value"
        elif any(in_window[2:]):
            signal = "title_interest"
        elif any(row[key] for key in MARKS) or row['has_note'] or read < start:
            continue
        elif row['read_source'] == 'feed_scroll':
            signal = "unmarked"
        elif historical and row['read_source'] is None and int(read) not in batch_seconds:
            signal = "historical_unmarked"
        else:
            continue
        positive = signal in ("confirmed_value", "title_interest")
        match = row['matched'] if row['assessed_at'] is not None and int(row['assessed_at']) <= int(read) else None
        quadrant = ("TP" if positive else "FP") if match == 1 else ("FN" if positive else "TN") if match == 0 else "unknown"
        result.append(dict(item_id=row['id'], title=row['title'], url=row['url'], read=read,
                           published=timestamp(row['published_at']) or read, signal=signal, positive=positive,
                           quadrant=quadrant, version=row['rule_version'] if match is not None else None,
                           category=row['category'] if row['category'] in news_classification.CATEGORIES else '未分类',
                           source=derive_source_key(row['url'], row['source_type'], row['source'])))
    return result


def title_key(title):
    return ''.join(re.findall(r'[^\W_]+', unicodedata.normalize('NFKC', title[:512]).casefold()))


def trigrams(key):
    return {key[i:i+3] for i in range(max(1, len(key)-2))} if key else set()


class EventIndex:
    def __init__(self, rows):
        self.urls = set()
        self.spans = {}
        self.by_gram = defaultdict(list)
        self.by_anchor = defaultdict(list)
        self.grams = {key: trigrams(key) for key in {title_key(row['title']) for row in rows}}
        frequency = Counter(gram for grams in self.grams.values() for gram in grams)
        self.prefixes = {}
        for key, grams in self.grams.items():
            prefix_size = len(grams) - math.ceil(TITLE_SIMILARITY * len(grams)) + 1
            self.prefixes[key] = sorted(grams, key=lambda gram: (frequency[gram], gram))[:prefix_size]

    def matches(self, key, grams, axis, at):
        bucket = int(at // WINDOW)
        for adjacent in (bucket, bucket-1, bucket+1):
            group = (axis, adjacent)
            same = self.spans.get((*group, key))
            if same and same[0] - WINDOW <= at <= same[1] + WINDOW:
                return True
            candidates = {other for gram in self.prefixes[key] for other in self.by_gram.get((*group, gram), ())}
            if len(key) >= 8:
                candidates.update(other for gram in grams for other in self.by_anchor.get((*group, gram), ()))
            for other in candidates:
                first, last = self.spans[(*group, other)]
                if not first - WINDOW <= at <= last + WINDOW:
                    continue
                if min(len(key), len(other)) >= 8 and (key in other or other in key):
                    return True
                previous = self.grams[other]
                common = len(grams & previous)
                if common >= TITLE_SIMILARITY * (len(grams) + len(previous) - common):
                    return True
        return False

    def add(self, row):
        key = title_key(row['title'])
        grams = self.grams[key]
        times = (row['published'], row['read'])
        duplicate = bool(row['url'] and row['url'] in self.urls)
        if key and not duplicate:
            duplicate = any(self.matches(key, grams, axis, at) for axis, at in enumerate(times))
        if row['url']:
            self.urls.add(row['url'])
        if key and (not duplicate or row['positive']):
            for axis, at in enumerate(times):
                group = (axis, int(at // WINDOW))
                slot = (*group, key)
                if slot in self.spans:
                    first, last = self.spans[slot]
                    self.spans[slot] = min(first, at), max(last, at)
                else:
                    self.spans[slot] = at, at
                    for gram in grams:
                        self.by_gram[(*group, gram)].append(key)
                    if len(key) >= 8:
                        self.by_anchor[(*group, self.prefixes[key][0])].append(key)
        return not duplicate


def sample_order(row):
    return (not row['positive'], row['signal'] == 'historical_unmarked', row['signal'] == 'title_interest',
            row['quadrant'] not in ('FN', 'FP'), row['quadrant'] == 'unknown',
            hashlib.blake2s(row['item_id'].encode(), digest_size=8).digest())


def stratified(rows, limit):
    groups = defaultdict(deque)
    for row in rows:
        groups[row['category']].append(row)
    active = deque(groups.values())
    result = []
    while active and len(result) < limit:
        group = active.popleft()
        result.append(group.popleft())
        if group:
            active.append(group)
    return result


def collect(conn, start, end, historical):
    rows = read_samples(conn, start, end, historical)
    positive, negative = [], []
    index = EventIndex(rows)
    for row in sorted(rows, key=sample_order):
        if index.add(row):
            (positive if row['positive'] else negative).append(row)
    events = positive + negative
    stats = dict(positive=len(positive), negative=len(negative), raw=len(rows), duplicates=len(rows)-len(events),
                 quadrants=dict(Counter(row['quadrant'] for row in events)),
                 historical_negative=sum(row['signal'] == 'historical_unmarked' for row in negative),
                 signals=dict(Counter(row['signal'] for row in events)),
                 marked_rate=round(len(positive) / len(events), 4) if events else None)
    for facet in ('category', 'source'):
        counts = defaultdict(lambda: dict(positive=0, negative=0))
        for row in events:
            counts[row[facet]]['positive' if row['positive'] else 'negative'] += 1
        stats[facet] = {key: {**totals, 'marked_rate': round(totals['positive'] / sum(totals.values()), 3)}
                        for key, totals in counts.items()}
    others = stratified([row for row in negative if row['quadrant'] != 'FP'], 200)
    reference = others[:20]
    fps = stratified([row for row in negative if row['quadrant'] == 'FP'], 200-len(reference))
    contrasts = reference + fps + others[len(reference):200-len(fps)]
    samples = {f'S{i}': {key: row[key] for key in ('item_id','title','signal','quadrant','category','source','version')}
               for i, row in enumerate(positive[:150] + contrasts, 1)}
    return stats, samples
