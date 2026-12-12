"""Evaluate a reading/search filter once, then hydrate only the requested page."""
import json

import news_classification
from feed_sources import visible_news_sql


DATE_SQL = "COALESCE(NULLIF(items.date, ''), substr(items.published_at, 1, 10))"

def filter_joins(collection, *, search=False):
    # An inner join lets SQLite start with the small, indexed saved collection.
    state_join = "JOIN" if collection in {"favorites", "important", "read_later"} else "LEFT JOIN"
    joins = f"{state_join} item_state st ON st.item_id=items.id"
    if search:
        joins += " LEFT JOIN news_item_details ad ON ad.item_id=items.id"
        joins += " LEFT JOIN news_item_ai aa ON aa.item_id=items.id LEFT JOIN article_notes an ON an.url=items.url"
    return joins


def select_page(conn, joins, where, args, *, category="all", categories=False,
                dates=True, count_only=False, ascending=False, cursor=None,
                limit=30, offset=0, recommended=False, recommendation_version=None):
    """Totals, facets and page IDs share one materialized, lightweight scope.

    `where` already contains legacy category constraints. `category` is used
    by combined-facet requests, whose primary total spans all categories.
    Detail/AI job views and large body fields never enter the page sort.
    """
    if count_only and not dates and not categories and category == "all" and not recommended:
        total = conn.execute(f"SELECT COUNT(*) FROM items {joins} {where}", args).fetchone()[0]
        return {"total": total, "filter_total": total, "ids": []}

    join_args = []
    category_sql = "NULL"
    if categories or category != "all":
        joins += f""" LEFT JOIN item_classifications c ON c.item_id=items.id
            AND c.title=items.title AND {news_classification.COMPLETED_RESULT_SQL}"""
        join_args.extend(news_classification.RETAINED_RULE_VERSIONS)
        category_sql = "c.category"
    recommended_sql = "0"
    if recommendation_version and (categories or recommended):
        joins += """ LEFT JOIN item_recommendations r ON r.item_id=items.id AND r.title=items.title
            AND r.rule_version=? AND r.status='done' AND r.recommended=1 AND st.read_at IS NULL"""
        join_args.append(recommendation_version)
        recommended_sql = "r.item_id IS NOT NULL"
    args = [*join_args, *args]
    filters = []
    if category != "all":
        filters.append("category=?")
        args.append(category)
    if recommended:
        filters.append("recommended=1")
    scope = "scoped" if filters else "filtered"
    scoped_cte = ", scoped AS MATERIALIZED (SELECT * FROM filtered WHERE " + " AND ".join(filters) + ")" if filters else ""
    page_where = ""
    if cursor:
        op = ">" if ascending else "<"
        page_where = f"WHERE (date_key,published_at,id) {op} (?,?,?)"
        args.extend([cursor["date_key"], cursor["published_at"], cursor["id"]])
    direction = "ASC" if ascending else "DESC"
    args.extend([0 if count_only else limit, offset])
    row = conn.execute(f"""
        WITH filtered AS MATERIALIZED (
            SELECT items.id, {DATE_SQL} AS date_key, items.published_at,
                   {category_sql} AS category, {recommended_sql} AS recommended
            FROM items {joins} {where}
        ){scoped_cte},
        page AS (
            SELECT id FROM {scope} {page_where}
            ORDER BY date_key {direction}, published_at {direction}, id {direction}
            LIMIT ? OFFSET ?
        )
        SELECT (SELECT COUNT(*) FROM {scope}) AS total,
               {"(SELECT COUNT(*) FROM filtered)" if scoped_cte else "NULL"} AS filter_total,
               {"(SELECT COUNT(*) FROM filtered WHERE recommended=1)" if categories and recommendation_version else "0"} AS recommended_count,
               (SELECT json_group_array(id) FROM page) AS ids,
               {f"(SELECT json_group_object(date_key,total) FROM (SELECT COALESCE(NULLIF(date_key,''),'unknown') AS date_key, COUNT(*) AS total FROM {scope} GROUP BY 1))" if dates else "'{}'"} AS date_counts,
               {"(SELECT json_group_object(category,total) FROM (SELECT category, COUNT(*) AS total FROM filtered WHERE category IS NOT NULL GROUP BY category))" if categories else "'{}'"} AS category_counts
        """, args).fetchone()
    result = {"total": row["total"], "filter_total": row["filter_total"] if scoped_cte else row["total"],
              "ids": json.loads(row["ids"])}
    if dates:
        result["date_counts"] = json.loads(row["date_counts"])
    if categories:
        counts = dict.fromkeys(news_classification.CATEGORIES, 0)
        counts.update({key: value for key, value in json.loads(row["category_counts"]).items() if key in counts})
        result["category_counts"] = counts
        result["recommended_count"] = row["recommended_count"]
    return result


def select_idea_page(conn, idea_type, *, reading_only=False, query="", tag="", ascending=False,
                     cursor=None, limit=30, offset=0):
    parts, args = [], []
    if idea_type in {"all", "article"} and not tag:
        parts.append(f"""SELECT 'article:' || items.id AS idea_id, an.updated_at,
            items.title, an.note, NULL AS standalone_id FROM article_notes an JOIN items ON items.url=an.url
            WHERE {visible_news_sql(by_id=True)}""")
    if idea_type in {"all", "standalone", "unlinked"}:
        scope = ""
        if tag:
            scope = """WHERE id IN (SELECT idea_id FROM standalone_idea_tags WHERE tag IN (
                SELECT tag FROM (SELECT DISTINCT tag FROM standalone_idea_tags) WHERE nr_lower(tag)=?))"""
            args.append(tag.lower())
        parts.append(f"SELECT 'standalone:' || id AS idea_id, updated_at, title, note, id AS standalone_id FROM standalone_ideas {scope}")
    if idea_type in {"all", "trend", "unlinked"} and not reading_only and not tag:
        parts.append("""SELECT 'trend:' || mtn.id AS idea_id, mtn.updated_at,
            COALESCE(NULLIF(mtd.display_name,''),mtn.tag) || ' · ' || CASE WHEN mtn.direction='bullish' THEN '看多' ELSE '看空' END AS title,
            mtn.note, NULL AS standalone_id FROM market_trend_notes mtn LEFT JOIN market_tag_definitions mtd ON mtd.key=mtn.tag""")
    if not parts:
        return {"total": 0, "ids": [], "date_counts": {}}
    direction = "ASC" if ascending else "DESC"
    page_where = search = ""
    if query:
        search = """WHERE instr(nr_lower(COALESCE(title,'') || ' ' || COALESCE(note,'')),?)>0 OR EXISTS
            (SELECT 1 FROM standalone_idea_tags t WHERE t.idea_id=base.standalone_id AND instr(nr_lower(t.tag),?)>0)"""
        args.extend([query.lower(), query.lower()])
    if cursor:
        page_where = f"WHERE (updated_at,idea_id) {'>' if ascending else '<'} (?,?)"
        args.extend([cursor["updated_at"], cursor["idea_id"]])
    args.extend([limit, offset])
    row = conn.execute(f"""WITH base AS ({' UNION ALL '.join(parts)}),
        matched AS MATERIALIZED (
            SELECT idea_id,updated_at FROM base {search}
        ), page AS (
            SELECT idea_id FROM matched {page_where}
            ORDER BY updated_at {direction},idea_id {direction} LIMIT ? OFFSET ?
        )
        SELECT (SELECT COUNT(*) FROM matched) AS total,
          (SELECT json_group_array(idea_id) FROM page) AS ids,
          (SELECT json_group_object(date_key,total) FROM (
            SELECT COALESCE(NULLIF(substr(updated_at,1,10),''),'unknown') AS date_key,COUNT(*) AS total
            FROM matched GROUP BY 1)) AS date_counts
        """, args).fetchone()
    return {"total": row["total"], "ids": json.loads(row["ids"]), "date_counts": json.loads(row["date_counts"])}
