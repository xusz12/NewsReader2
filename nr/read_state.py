from __future__ import annotations

import json
import time
import uuid
from contextlib import closing
from datetime import datetime

from flask import jsonify, request

import edit_versions
import news_classification
import news_recommendations
import news_collection
import news_versions
from feed_sources import is_bloomberg_video_url, visible_news_sql
from nr import database, reading


def mark_news_read(conn, encoded_ids, source, *, unread_only=False, surface=None):
    ts = database.now_ts()
    return conn.execute("""
        INSERT INTO item_state(item_id, read_at, read_source, read_surface, updated_at)
        SELECT id, ?, ?, ?, ? FROM items WHERE id IN (SELECT value FROM json_each(?))
        ON CONFLICT(item_id) DO UPDATE SET
          read_source=CASE WHEN item_state.read_at IS NULL THEN excluded.read_source ELSE item_state.read_source END,
          read_surface=CASE WHEN item_state.read_at IS NULL THEN excluded.read_surface ELSE item_state.read_surface END,
          read_at=COALESCE(item_state.read_at, excluded.read_at),
          updated_at=excluded.updated_at
        WHERE NOT ? OR item_state.read_at IS NULL
    """, (ts, source, surface, ts, encoded_ids, unread_only)).rowcount


def bulk_read_scope(body, *, later, collection):
    read_filter = (body.get("read_filter") or "all").strip().lower()
    search = bool((body.get("q") or "").strip())
    if search:
        joins, where, args = reading.search_query_parts(
            body, collection=collection, read_filter=read_filter, category=body.get("category") or "all",
        )
        if later:
            where += " AND " + ("0=1" if read_filter == "read" else reading.READ_LATER_PENDING_SQL)
    else:
        joins = ("JOIN" if later else "LEFT JOIN") + " item_state st ON st.item_id=items.id"
        terms, args = [visible_news_sql()], []
        if later:
            terms.append("0=1" if read_filter == "read" else reading.READ_LATER_PENDING_SQL)
            if collection == "notes":
                terms.append("EXISTS (SELECT 1 FROM article_notes n WHERE n.url=items.url)")
        else:
            if read_filter in {"read", "unread"}:
                terms.append("st.read_at IS NOT NULL" if read_filter == "read" else "st.read_at IS NULL")
            if collection == "read_later":
                terms.append(reading.READ_LATER_PENDING_SQL)
            if collection == "favorites":
                terms.append("st.favorite_at IS NOT NULL")
            if str(body.get("has_note")) == "1":
                terms.append("EXISTS (SELECT 1 FROM article_notes n WHERE n.url=items.url)")
            for clause, values in (news_classification.filter_sql(body.get("category", "all")),
                                   reading.build_feed_source_hidden_clause(collection)):
                if clause:
                    terms.append(clause)
                    args.extend(values)
        if collection == "important":
            terms.append("st.important_at IS NOT NULL")
        source, values = reading.build_source_filter_clause(body.get("source_filter") or "all")
        if source:
            terms.append(source)
            args.extend(values)
        where = "WHERE " + " AND ".join(terms)
    if news_recommendations.parse_filter(body.get("recommended", 0)):
        where += " AND st.read_at IS NULL AND " + news_recommendations.MATCHES
    if "batch" in body and (search or not later):
        batch, values = news_collection.batch_clause(body["batch"], item_lookup=collection in {"favorites", "important", "read_later"})
        where += batch
        args.extend(values)
    return f"FROM items {joins} {where}", args


def finish_read_later(conn, scope, args):
    count, ids, urls = conn.execute(f"""SELECT COUNT(*),json_group_array(items.id),
        json_group_array(items.url) FILTER (WHERE NOT EXISTS (
            SELECT 1 FROM news_version_snapshots v WHERE v.item_id=items.id)) {scope}""", args).fetchone()
    if count:
        ts = database.now_ts()
        conn.execute("""UPDATE item_state SET read_later_joined_at=COALESCE(read_later_joined_at,read_later_at),
            read_later_at=NULL,read_later_done_at=?,read_later_completion='bulk',updated_at=?
            WHERE item_id IN (SELECT value FROM json_each(?))""", (ts, ts, ids))
        for table in ("detail_jobs", "ai_jobs"):
            conn.execute(f"""UPDATE {table} SET status='canceled',updated_at=? WHERE status='pending'
                AND url IN (SELECT value FROM json_each(?) WHERE value<>'')""", (ts, urls))
    return jsonify(ok=True, cleared=count)


def bulk_read_response(db, *, later):
    body = request.get_json(silent=True)
    if body is None:
        body = {}
    if (not isinstance(body, dict) or ("preview_id" in body and not isinstance(body["preview_id"], str))
            or any(body.get(key) is not None and not isinstance(body[key], str)
                   for key in ("q", "range", "time", "source_filter", "read_filter", "collection"))):
        return jsonify(ok=False, error="invalid_payload"), 400
    try:
        recommended = news_recommendations.parse_filter(body.get("recommended", 0))
    except ValueError as exc:
        return jsonify(ok=False, error=str(exc)), 400
    collection = (body.get("collection") or ("read_later" if later else "feed")).strip().lower()
    if collection == "market_tags":
        return jsonify(ok=False, error="invalid_collection"), 400
    if (body.get("range") or "").strip().lower() == "market_tags":
        return jsonify(ok=False, error="invalid_range"), 400
    preview_id = body.get("preview_id")
    if preview_id is None:
        try:
            scope, args = bulk_read_scope(body, later=later, collection=collection)
        except ValueError as exc:
            return jsonify(ok=False, error=str(exc)), 400
        if not later and body.get("preview") is not True:
            return jsonify(ok=False, error="read_preview_required"), 400
    with closing(db.connect()) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("DELETE FROM news_read_previews WHERE created_at<?", (time.time()-1800,))
        if preview_id is not None:
            row = conn.execute("SELECT item_ids FROM news_read_previews WHERE id=?", (preview_id,)).fetchone()
            if row is None or preview_id.startswith("later-") != later:
                return jsonify(ok=False, error="read_preview_expired"), 409
            if not later:
                recommendation_preview = preview_id.startswith("recommended-")
                if "recommended" in body and recommended != recommendation_preview:
                    return jsonify(ok=False, error="read_preview_expired"), 409
                return jsonify(ok=True, marked=mark_news_read(conn, row["item_ids"], "bulk_read", unread_only=recommendation_preview))
            scope = """FROM items JOIN item_state st ON st.item_id=items.id
                WHERE st.read_later_at IS NOT NULL AND items.id IN (SELECT value FROM json_each(?))"""
            args = (row["item_ids"],)
        elif body.get("preview") is True:
            count, ids = conn.execute(f"SELECT COUNT(*), json_group_array(items.id) {scope}", args).fetchone()
            prefix = "later-" if later else "recommended-" if recommended else ""
            preview_id = prefix + uuid.uuid4().hex
            conn.execute("INSERT INTO news_read_previews(id,item_ids,created_at) VALUES (?,?,?)", (preview_id, ids, time.time()))
            return jsonify(ok=True, total=count, preview_id=preview_id)
        return finish_read_later(conn, scope, args)


def register(app, db, enqueue_detail_job):
    @app.get("/api/reading-checkpoint")
    def api_get_reading_checkpoint():
        scope = (request.args.get("scope") or "feed").strip().lower()
        if scope != "feed":
            return jsonify({"ok": False, "error": "unsupported_scope"}), 400

        conn = db.connect()
        try:
            row = conn.execute(
                f"""
                SELECT rc.scope, rc.item_id, rc.url, rc.title, rc.updated_at
                FROM reading_checkpoints rc
                JOIN items ON items.url = rc.url
                WHERE rc.scope = ?
                  AND {visible_news_sql(by_id=True)}
                """,
                (scope,),
            ).fetchone()
        finally:
            conn.close()

        if not row:
            return jsonify({"ok": True, "checkpoint": None})
        return jsonify({"ok": True, "checkpoint": dict(row)})

    @app.put("/api/reading-checkpoint")
    def api_put_reading_checkpoint():
        body = request.get_json(silent=True) or {}
        scope = (body.get("scope") or "feed").strip().lower()
        if scope != "feed":
            return jsonify({"ok": False, "error": "unsupported_scope"}), 400

        url = (body.get("url") or "").strip()
        if not url:
            return jsonify({"ok": False, "error": "missing_url"}), 400
        if is_bloomberg_video_url(url):
            return jsonify({"ok": False, "error": "item_not_found"}), 404
        item_id = (body.get("item_id") or "").strip() or None
        title = (body.get("title") or "").strip() or None
        ts = database.now_ts()

        conn = db.connect()
        try:
            if body.get("opened_by_user") is True:
                conn.execute("BEGIN IMMEDIATE")
                edit_versions.check_library(conn, body.get("library"))
                if not conn.execute("SELECT 1 FROM items WHERE id=? AND url=? AND TRIM(title)=?", (item_id, url, title)).fetchone():
                    return jsonify(ok=False, error="item_changed"), 409
                conn.execute("""INSERT INTO item_state(item_id,first_opened_at,updated_at) VALUES(?,?,?)
                    ON CONFLICT(item_id) DO UPDATE SET first_opened_at=excluded.first_opened_at,updated_at=excluded.updated_at
                    WHERE item_state.first_opened_at IS NULL""", (item_id, ts, ts))
            conn.execute(
                """
            INSERT INTO reading_checkpoints(scope, item_id, url, title, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(scope) DO UPDATE SET
              item_id=excluded.item_id,
              url=excluded.url,
              title=excluded.title,
              updated_at=excluded.updated_at
            """,
                (scope, item_id, url, title, ts),
            )
            conn.commit()
        finally:
            conn.close()
        return jsonify({"ok": True})

    @app.patch("/api/news/<item_id>/state")
    def api_update_item_state(item_id: str):
        body = request.get_json(silent=True) or {}
        allowed = ("read", "important", "read_later", "favorite")
        provided = [k for k in allowed if k in body]
        if not provided:
            return jsonify({"ok": False, "error": "missing_state_flags"}), 400
        for k in provided:
            if not isinstance(body[k], bool):
                return jsonify({"ok": False, "error": f"invalid_{k}_flag"}), 400

        if body.get("read") is False:
            return jsonify({"ok": False, "error": "read_state_irreversible"}), 400

        if "read_later_done" in body:
            if not isinstance(body["read_later_done"], bool) or body.get("read_later") is not False:
                return jsonify({"ok": False, "error": "invalid_read_later_done_flag"}), 400

        job_states = {}
        conn = db.connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            item_row = conn.execute("SELECT id, url, source FROM items WHERE id=?", (item_id,)).fetchone()
            if not item_row:
                return jsonify({"ok": False, "error": "item_not_found"}), 404
            old_state = conn.execute(
                "SELECT * FROM item_state WHERE item_id=?",
                (item_id,),
            ).fetchone()
            if (body.get("read_later") is True and news_versions.archived(conn, item_id)
                    and not conn.execute("SELECT 1 FROM news_item_details WHERE item_id=?", (item_id,)).fetchone()):
                return jsonify({"ok": False, "error": "news_version_archived"}), 409
            ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            read_at = old_state["read_at"] if old_state else None
            important_at = old_state["important_at"] if old_state else None
            read_later_at = old_state["read_later_at"] if old_state else None
            read_later_done_at = old_state["read_later_done_at"] if old_state else None
            favorite_at = old_state["favorite_at"] if old_state else None
            if "read" in body:
                read_at = read_at or ts
            if any(body.get(flag) is True for flag in ("important", "read_later", "favorite")):
                read_at = read_at or ts
            if "important" in body:
                important_at = (important_at or ts) if body["important"] else None
            if "read_later" in body:
                read_later_at = (read_later_at or ts) if body["read_later"] else None
                read_later_done_at = (read_later_done_at or ts) if not body["read_later"] and body.get("read_later_done") else None
                job = conn.execute("SELECT status FROM news_item_detail_jobs WHERE item_id=?", (item_id,)).fetchone()
                # A cancel racing with the worker's claim cannot remove running work.
                if not body["read_later"] and not body.get("read_later_done") and old_state and old_state["read_later_at"] and job and job["status"] == "running":
                    read_later_at = (old_state["read_later_at"] if old_state else None) or ts
                job_states["detail_ready"] = conn.execute("SELECT 1 FROM news_item_details WHERE item_id=?", (item_id,)).fetchone() is not None
            if "favorite" in body:
                favorite_at = (favorite_at or ts) if body["favorite"] else None
            joined = (old_state["read_later_joined_at"] or old_state["read_later_at"]) if old_state else None
            completion = old_state["read_later_completion"] if old_state else None
            withdrawn = old_state["last_withdrawn_at"] if old_state else None
            if old_state and ((old_state["important_at"] and not important_at) or
                              (old_state["favorite_at"] and not favorite_at) or
                              ((old_state["read_later_at"] or old_state["read_later_done_at"]) and
                               not (read_later_at or read_later_done_at))):
                withdrawn = ts
            if "read_later" in body:
                if read_later_at and not (old_state and old_state["read_later_at"]):
                    joined = ts
                if not (read_later_at or read_later_done_at):
                    joined = None
                completion = (completion or "single") if read_later_done_at else None
            with conn:
                conn.execute(
                    """
                INSERT INTO item_state(item_id, read_at, read_source, important_at, read_later_at, read_later_done_at,
                    favorite_at, updated_at, read_later_joined_at, read_later_completion, last_withdrawn_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(item_id) DO UPDATE SET
                  read_source=CASE WHEN item_state.read_at IS NULL THEN excluded.read_source ELSE item_state.read_source END,
                  read_at=COALESCE(item_state.read_at,excluded.read_at),
                  important_at=excluded.important_at,
                  read_later_at=excluded.read_later_at,
                  read_later_done_at=excluded.read_later_done_at,
                  favorite_at=excluded.favorite_at,
                  read_later_joined_at=excluded.read_later_joined_at,
                  read_later_completion=excluded.read_later_completion,
                  last_withdrawn_at=excluded.last_withdrawn_at,
                  updated_at=excluded.updated_at
                """,
                    (item_id, read_at, 'action' if read_at else None, important_at, read_later_at, read_later_done_at, favorite_at, ts, joined, completion, withdrawn),
                )
                if "read_later" in body:
                    if item_row["url"]:
                        if body["read_later"]:
                            enqueue_detail_job(conn, item_row["id"], item_row["url"], item_row["source"] or "")
                        elif not news_versions.archived(conn, item_id):
                            # Removing a queue entry is separate from reading it. Only
                            # queued work can be canceled; an active CLI call continues.
                            conn.execute(
                                """
                            UPDATE detail_jobs
                            SET status='canceled', updated_at=?
                            WHERE url=? AND status='pending'
                            """,
                                (ts, item_row["url"]),
                            )
                            conn.execute(
                                """
                            UPDATE ai_jobs
                            SET status='canceled', updated_at=?
                            WHERE url=? AND status='pending'
                            """,
                                (ts, item_row["url"]),
                            )
                        job_states.update(conn.execute("""
                            SELECT COALESCE((SELECT status FROM news_item_detail_jobs WHERE item_id=:id),'missing') AS detail_status,
                                   COALESCE((SELECT status FROM news_item_ai_jobs WHERE item_id=:id),'missing') AS ai_status,
                                   (SELECT conclusion_zh FROM news_item_ai WHERE item_id=:id) AS ai_conclusion_zh
                            """, {"id": item_id}).fetchone())
        finally:
            conn.close()
        return jsonify(
            {
                "ok": True,
                "item_id": item_id,
                "read_at": read_at,
                "important_at": important_at,
                "read_later_at": read_later_at,
                "read_later_done_at": read_later_done_at,
                "favorite_at": favorite_at,
                **job_states,
            }
        )

    @app.post("/api/news/mark-all-read")
    def api_mark_all_read():
        return bulk_read_response(db, later=False)

    @app.post("/api/news/clear-favorites")
    def api_clear_favorites():
        conn = db.connect()
        try:
            with conn:
                result = conn.execute(
                    "UPDATE item_state SET favorite_at=NULL, last_withdrawn_at=?1, updated_at=?1 WHERE favorite_at IS NOT NULL",
                    (database.now_ts(),),
                )
            return jsonify({"ok": True, "updated": result.rowcount})
        finally:
            conn.close()

    @app.post("/api/news/mark-read-by-ids")
    def api_mark_read_by_ids():
        body = request.get_json(silent=True) or {}
        if not isinstance(body, dict) or body.get("source", "unknown") not in ("feed_scroll", "feed_end", "topic_view", "report_read", "unknown"):
            return jsonify(ok=False, error="invalid_read_source"), 400
        surface = body.get("surface")
        if surface is not None and (surface not in ("feed", "recommended", "search") or body.get("source") not in ("feed_scroll", "feed_end")):
            return jsonify(ok=False, error="invalid_read_source"), 400
        raw_item_ids = body.get("item_ids")
        if not isinstance(raw_item_ids, list):
            return jsonify({"ok": False, "error": "invalid_item_ids"}), 400

        item_ids = [str(x).strip() for x in raw_item_ids if str(x).strip()]
        if not item_ids:
            return jsonify({"ok": True, "marked": 0})

        conn = db.connect()
        try:
            with conn:
                if "library" in body:
                    edit_versions.check_library(conn, body["library"])
                marked = mark_news_read(conn, json.dumps(item_ids), body.get("source", "unknown"), surface=surface)
        finally:
            conn.close()
        return jsonify({"ok": True, "marked": marked})

    @app.post("/api/news/clear-read-later")
    def api_clear_read_later():
        return bulk_read_response(db, later=True)
