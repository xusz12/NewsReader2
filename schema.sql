PRAGMA foreign_keys = ON;

-- Preserve only the identities actually deleted, not a source-wide exclusion.
-- A single compact B-tree avoids storing the primary key in a second index.
CREATE TABLE IF NOT EXISTS deleted_news_items (
  fingerprint BLOB PRIMARY KEY CHECK(typeof(fingerprint)='blob' AND length(fingerprint)=32)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS source_files (
  path TEXT PRIMARY KEY,
  mtime REAL NOT NULL,
  size INTEGER NOT NULL,
  last_scanned_at TEXT NOT NULL,
  item_count INTEGER DEFAULT 0,
  ingest_mode TEXT,
  ingest_warning TEXT
);

CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  source_file TEXT NOT NULL,
  item_order INTEGER NOT NULL,
  published_at TEXT NOT NULL,
  date TEXT NOT NULL,
  time TEXT,
  source TEXT,
  source_type TEXT,
  source_name TEXT,
  title TEXT NOT NULL,
  summary TEXT,
  url TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_items_published_at ON items(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_source ON items(source);
CREATE INDEX IF NOT EXISTS idx_items_url_id ON items(url, id);
CREATE INDEX IF NOT EXISTS idx_items_source_type ON items(source_type);

CREATE TABLE IF NOT EXISTS item_feed_keys (
  item_id TEXT PRIMARY KEY NOT NULL,
  is_video INTEGER,
  source_subkey TEXT,
  source_key TEXT
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_feed_keys_video ON item_feed_keys(is_video,source_subkey);
CREATE INDEX IF NOT EXISTS idx_feed_keys_source ON item_feed_keys(source_subkey);

CREATE TRIGGER IF NOT EXISTS item_feed_keys_insert AFTER INSERT ON items WHEN NEW.id IS NOT NULL BEGIN
  INSERT OR REPLACE INTO item_feed_keys(item_id) VALUES(NEW.id);
END;
CREATE TRIGGER IF NOT EXISTS item_feed_keys_update AFTER UPDATE OF id,url,source_type,source,source_name ON items
WHEN OLD.id IS NOT NEW.id OR OLD.url IS NOT NEW.url OR OLD.source_type IS NOT NEW.source_type
  OR OLD.source IS NOT NEW.source OR OLD.source_name IS NOT NEW.source_name BEGIN
  DELETE FROM item_feed_keys WHERE item_id=OLD.id;
  INSERT OR REPLACE INTO item_feed_keys(item_id) SELECT NEW.id WHERE NEW.id IS NOT NULL;
END;
CREATE TRIGGER IF NOT EXISTS item_feed_keys_delete AFTER DELETE ON items BEGIN
  DELETE FROM item_feed_keys WHERE item_id=OLD.id;
END;

CREATE VIEW IF NOT EXISTS feed_video_flags AS
  SELECT item_id,is_video FROM item_feed_keys WHERE is_video IS NOT NULL
  UNION ALL
  SELECT k.item_id,is_bloomberg_video_url(i.url)
  FROM item_feed_keys k JOIN items i ON i.id=k.item_id WHERE k.is_video IS NULL;

CREATE VIEW IF NOT EXISTS feed_source_keys AS
  SELECT item_id, is_video, source_subkey FROM item_feed_keys WHERE is_video IS NOT NULL
  UNION ALL
  SELECT k.item_id, is_bloomberg_video_url(i.url), feed_source_subkey(i.url,i.source_type,i.source,i.source_name)
  FROM item_feed_keys k JOIN items i ON i.id=k.item_id WHERE k.is_video IS NULL;

CREATE TABLE IF NOT EXISTS item_state (
  item_id TEXT PRIMARY KEY,
  bookmarked INTEGER DEFAULT 0,
  skipped INTEGER DEFAULT 0,
  read_at TEXT,
  important_at TEXT,
  read_later_at TEXT,
  read_later_done_at TEXT,
  favorite_at TEXT,
  updated_at TEXT NOT NULL,
  read_source TEXT,
  read_surface TEXT,
  first_opened_at TEXT,
  read_later_joined_at TEXT,
  read_later_completion TEXT,
  last_withdrawn_at TEXT
);

CREATE TRIGGER IF NOT EXISTS item_state_read_later_insert
BEFORE INSERT ON item_state
WHEN NEW.read_later_at IS NOT NULL AND NEW.read_later_done_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'conflicting_read_later_state');
END;

CREATE TRIGGER IF NOT EXISTS item_state_read_later_update
BEFORE UPDATE OF read_later_at, read_later_done_at ON item_state
WHEN NEW.read_later_at IS NOT NULL AND NEW.read_later_done_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'conflicting_read_later_state');
END;

CREATE TABLE IF NOT EXISTS detail_jobs (
  url TEXT PRIMARY KEY,
  item_id TEXT,
  source TEXT,
  status TEXT NOT NULL,
  attempts INTEGER DEFAULT 0,
  last_error TEXT,
  queued_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  next_attempt_at TEXT,
  worker_pid INTEGER,
  worker_start TEXT,
  claim_id TEXT,
  auto_translate INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_detail_jobs_status ON detail_jobs(status);

CREATE TABLE IF NOT EXISTS article_details (
  url TEXT PRIMARY KEY,
  source TEXT,
  title TEXT,
  author TEXT,
  published_at TEXT,
  content TEXT,
  content_length INTEGER,
  raw_json TEXT,
  fetched_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_jobs (
  url TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  attempts INTEGER DEFAULT 0,
  last_error TEXT,
  queued_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  worker_pid INTEGER,
  worker_start TEXT,
  claim_id TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ai_jobs_status ON ai_jobs(status);

CREATE TABLE IF NOT EXISTS article_ai (
  url TEXT PRIMARY KEY,
  model TEXT,
  key_points_zh TEXT,
  conclusion_zh TEXT,
  body_zh TEXT,
  raw_json TEXT,
  generated_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS article_highlights (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL,
  body_kind TEXT NOT NULL DEFAULT 'ai_zh' CHECK (body_kind IN ('ai_zh', 'ai_points_zh', 'ai_conclusion_zh', 'twitter_detail', 'original')),
  content_hash TEXT NOT NULL,
  start_offset INTEGER NOT NULL CHECK (start_offset >= 0),
  end_offset INTEGER NOT NULL CHECK (end_offset > start_offset),
  selected_text TEXT NOT NULL CHECK (length(selected_text) > 0),
  color TEXT NOT NULL DEFAULT 'yellow' CHECK (color IN ('yellow', 'red', 'green', 'blue', 'pink')),
  annotation_text TEXT NOT NULL DEFAULT '' CHECK (length(annotation_text) <= 2000),
  prefix TEXT NOT NULL DEFAULT '',
  suffix TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (url, body_kind, content_hash, start_offset, end_offset)
);

CREATE INDEX IF NOT EXISTS idx_article_highlights_url
ON article_highlights(url, body_kind, created_at, id);

CREATE INDEX IF NOT EXISTS idx_article_highlights_content_hash
ON article_highlights(url, body_kind, content_hash);

CREATE TABLE IF NOT EXISTS reading_checkpoints (
  scope TEXT PRIMARY KEY,
  item_id TEXT,
  url TEXT,
  title TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS article_notes (
  url TEXT PRIMARY KEY,
  note TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS article_market_tags (
  url TEXT NOT NULL,
  tag TEXT NOT NULL,
  direction TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (url, tag)
);

CREATE TABLE IF NOT EXISTS market_tag_definitions (
  key TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS market_trend_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date_key TEXT NOT NULL,
  tag TEXT NOT NULL,
  direction TEXT NOT NULL,
  note TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS news_reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id TEXT,
  item_title_snapshot TEXT NOT NULL,
  item_url_snapshot TEXT NOT NULL,
  event_title TEXT NOT NULL,
  event_date TEXT NOT NULL,
  remind_at TEXT NOT NULL,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_news_reminders_status_remind_at
ON news_reminders(status, remind_at);

CREATE INDEX IF NOT EXISTS idx_news_reminders_item_id
ON news_reminders(item_id);

CREATE TABLE IF NOT EXISTS tracked_topics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  keywords_json TEXT NOT NULL DEFAULT '[]',
  exclude_keywords_json TEXT NOT NULL DEFAULT '[]',
  rules_json TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT 'important',
  active INTEGER NOT NULL DEFAULT 1,
  last_incremental_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tracked_topics_active_updated_at
ON tracked_topics(active, updated_at DESC);

CREATE TABLE IF NOT EXISTS tracked_topic_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  topic_id INTEGER NOT NULL,
  item_id TEXT NOT NULL,
  item_url TEXT,
  match_method TEXT NOT NULL DEFAULT 'keyword',
  score INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '',
  hidden_at TEXT,
  manual_added_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(topic_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_tracked_topic_items_topic_hidden
ON tracked_topic_items(topic_id, hidden_at, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_tracked_topic_items_item_id
ON tracked_topic_items(item_id);


CREATE TABLE IF NOT EXISTS media_cache (
  url TEXT PRIMARY KEY,
  cache_key TEXT NOT NULL UNIQUE,
  relative_path TEXT NOT NULL,
  mime_type TEXT,
  size_bytes INTEGER DEFAULT 0,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_error TEXT
);

CREATE INDEX IF NOT EXISTS idx_media_cache_created_at ON media_cache(created_at);
CREATE INDEX IF NOT EXISTS idx_media_cache_status ON media_cache(status);

CREATE TABLE IF NOT EXISTS library_edits (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  identity TEXT NOT NULL,
  tags_revision INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO library_edits(singleton,identity) VALUES(1,lower(hex(randomblob(16))));

CREATE TABLE IF NOT EXISTS deleted_idea_requests (
  request_id TEXT PRIMARY KEY NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS standalone_ideas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  request_id TEXT,
  revision INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS standalone_idea_tags (
  idea_id INTEGER NOT NULL,
  tag TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (idea_id, tag)
);

CREATE INDEX IF NOT EXISTS idx_standalone_idea_tags_tag ON standalone_idea_tags(tag, idea_id);

CREATE TRIGGER IF NOT EXISTS idea_tag_added AFTER INSERT ON standalone_idea_tags
BEGIN
  UPDATE library_edits SET tags_revision=tags_revision+1 WHERE singleton=1;
END;
CREATE TRIGGER IF NOT EXISTS idea_tag_removed AFTER DELETE ON standalone_idea_tags
BEGIN
  UPDATE library_edits SET tags_revision=tags_revision+1 WHERE singleton=1;
END;

CREATE TRIGGER IF NOT EXISTS standalone_ideas_delete_tags AFTER DELETE ON standalone_ideas
BEGIN
  DELETE FROM standalone_idea_tags WHERE idea_id = OLD.id;
END;

-- ── 复盘功能 (v2.1.0) ──

CREATE TABLE IF NOT EXISTS review_chains (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_chain_id INTEGER DEFAULT NULL REFERENCES review_chains(id),
  source_type TEXT NOT NULL,             -- 'article_note' | 'market_trend_note' | 'standalone_idea'
  source_key TEXT NOT NULL,              -- article_note: url; others: str(id)
  source_note TEXT NOT NULL,             -- 原想法正文快照
  source_created_at TEXT NOT NULL,
  source_tag_key TEXT DEFAULT '',
  source_tag_label TEXT DEFAULT '',
  source_snapshot_json TEXT NOT NULL DEFAULT '{}',  -- 完整来源快照（关联新闻等）
  status TEXT NOT NULL DEFAULT 'active', -- 'active' | 'done'
  current_version INTEGER NOT NULL DEFAULT 1,
  plan_review_date TEXT NOT NULL,
  result TEXT DEFAULT '',                -- 'confirmed' | 'refuted' | 'inconclusive'
  actual_text TEXT DEFAULT '',
  bias_text TEXT DEFAULT '',
  experience TEXT DEFAULT '',
  completed_at TEXT DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_review_chains_status_date
ON review_chains(status, plan_review_date);

CREATE INDEX IF NOT EXISTS idx_review_chains_source
ON review_chains(source_type, source_key);

CREATE TABLE IF NOT EXISTS review_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chain_id INTEGER NOT NULL REFERENCES review_chains(id) ON DELETE CASCADE,
  version_no INTEGER NOT NULL,
  judgment TEXT NOT NULL,
  criteria TEXT NOT NULL,
  revision_reason TEXT DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(chain_id, version_no)
);

CREATE TABLE IF NOT EXISTS review_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chain_id INTEGER NOT NULL REFERENCES review_chains(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,              -- 'progress' | 'revision' | 'review_completed' | 'continue_observing' | 'retracked'
  event_text TEXT DEFAULT '',
  event_date TEXT NOT NULL,
  version_id INTEGER DEFAULT NULL REFERENCES review_versions(id),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_review_events_chain
ON review_events(chain_id, created_at);

CREATE TABLE IF NOT EXISTS review_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chain_id INTEGER NOT NULL REFERENCES review_chains(id) ON DELETE CASCADE,
  event_id INTEGER DEFAULT NULL REFERENCES review_events(id) ON DELETE CASCADE,
  news_title TEXT NOT NULL,
  news_summary TEXT DEFAULT '',
  news_url TEXT NOT NULL,
  added_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_review_evidence_chain
ON review_evidence(chain_id);

CREATE TABLE IF NOT EXISTS article_note_entries (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    note TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_learning_note_time ON article_notes(created_at);
CREATE INDEX IF NOT EXISTS idx_learning_entry_time ON article_note_entries(created_at);
CREATE INDEX IF NOT EXISTS idx_article_note_entries_url ON article_note_entries(url);

-- Keep the original five-column entries table compatible with older clients.
CREATE TABLE IF NOT EXISTS article_note_metadata (
    note_id TEXT PRIMARY KEY,
    author TEXT NOT NULL DEFAULT 'user',
    quote_text TEXT NOT NULL DEFAULT '',
    quote_source TEXT NOT NULL DEFAULT '',
    quote_paragraph INTEGER,
    archive_summary TEXT NOT NULL DEFAULT '',
    source_session_id TEXT NOT NULL DEFAULT '',
    origin_item_id TEXT
);
CREATE TRIGGER IF NOT EXISTS article_note_metadata_cleanup
AFTER DELETE ON article_note_entries
BEGIN
    DELETE FROM article_note_metadata WHERE note_id = OLD.id;
END;
-- Independent of item_state and investment tags. No cascade: full reindex can
-- reuse an unchanged title's classification without spending another API call.
CREATE TABLE IF NOT EXISTS item_classifications (
  item_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  title_hash TEXT NOT NULL,
  rule_version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','done','failed')),
  abandoned INTEGER NOT NULL DEFAULT 0,
  category TEXT CHECK(category IN ('china','ai','politics','economy','business','science','other')),
  topic TEXT,
  china_probability REAL,
  provider TEXT NOT NULL DEFAULT 'jev',
  probabilities_json TEXT,
  confidence REAL,
  needs_review INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  usage_json TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at REAL NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until REAL NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_classification_queue ON item_classifications(status,next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_classification_category ON item_classifications(category,status);
CREATE INDEX IF NOT EXISTS idx_classification_status_revision
  ON item_classifications(status,updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_classification_revision ON item_classifications(updated_at);

-- Only the current classification batch is retained; successful library history
-- stays in item_classifications and is not part of the next batch's progress.
CREATE TABLE IF NOT EXISTS classification_progress_batch (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  id TEXT NOT NULL,
  unread_only INTEGER NOT NULL,
  started_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS classification_progress_items (
  item_id TEXT PRIMARY KEY,
  title_hash TEXT NOT NULL,
  rule_version TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS application_update_checks (
  repository TEXT PRIMARY KEY,
  attempt_day TEXT NOT NULL,
  checked_at REAL,
  latest_version TEXT,
  seen_version TEXT
);

CREATE TABLE IF NOT EXISTS recommendation_pinned (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  interests_json TEXT NOT NULL DEFAULT '[]',
  exclusions_json TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  rule_version TEXT,
  result_revision INTEGER NOT NULL DEFAULT 0,
  pinned_revision INTEGER NOT NULL DEFAULT 0,
  updated_at REAL NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO recommendation_pinned(singleton) VALUES(1);

CREATE TABLE IF NOT EXISTS recommendation_rule_versions (
  version TEXT PRIMARY KEY NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('draft','active','archived','discarded')),
  base_version TEXT,
  period_key TEXT NOT NULL,
  learned_json TEXT NOT NULL,
  changes_json TEXT NOT NULL DEFAULT '[]',
  stats_json TEXT NOT NULL DEFAULT '{}',
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  model_label TEXT NOT NULL,
  trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('scheduled','manual')),
  created_at TEXT NOT NULL,
  activated_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_recommendation_current_rules ON recommendation_rule_versions(status)
  WHERE status IN ('active','draft');

CREATE TABLE IF NOT EXISTS recommendation_learning_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  period_key TEXT NOT NULL,
  trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('scheduled','manual')),
  status TEXT NOT NULL CHECK(status IN ('pending','running','done','skipped','failed')),
  base_version TEXT,
  result_version TEXT,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  model_label TEXT NOT NULL,
  config_json TEXT NOT NULL,
  stats_json TEXT NOT NULL DEFAULT '{}',
  skip_reason TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at REAL NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  started_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_recommendation_scheduled_period ON recommendation_learning_jobs(period_key)
  WHERE trigger_kind='scheduled';
CREATE UNIQUE INDEX IF NOT EXISTS idx_recommendation_learning_busy ON recommendation_learning_jobs((1))
  WHERE status IN ('pending','running');
CREATE INDEX IF NOT EXISTS idx_recommendation_learning_latest ON recommendation_learning_jobs(created_at DESC);

CREATE TABLE IF NOT EXISTS recommendation_learning_schedule (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  activated_at REAL,
  scheduled_through REAL,
  paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
  paused_at REAL,
  learning_interval_months INTEGER NOT NULL DEFAULT 2 CHECK(learning_interval_months IN (1,2,3))
);
INSERT OR IGNORE INTO recommendation_learning_schedule(singleton) VALUES(1);

CREATE TABLE IF NOT EXISTS item_recommendations (
  item_id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  title_hash TEXT NOT NULL,
  rule_version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','done','failed')),
  recommended INTEGER CHECK(recommended IN (0,1)),
  probability REAL,
  provider TEXT,
  model TEXT,
  usage_json TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at REAL NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until REAL NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recommendation_queue ON item_recommendations(status,next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_recommended_items ON item_recommendations(recommended,status,rule_version,item_id);
CREATE TRIGGER IF NOT EXISTS item_recommendations_delete AFTER DELETE ON items BEGIN
  DELETE FROM item_recommendations WHERE item_id=OLD.id;
END;

CREATE TABLE IF NOT EXISTS recommendation_due (
  item_id TEXT PRIMARY KEY,
  rule_version TEXT NOT NULL,
  published_at TEXT NOT NULL,
  due REAL NOT NULL,
  running INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_due_priority ON recommendation_due(rule_version, published_at DESC, item_id DESC);
CREATE INDEX IF NOT EXISTS idx_due_time ON recommendation_due(rule_version, running, due);
CREATE TRIGGER IF NOT EXISTS recommendation_add_due AFTER INSERT ON item_recommendations
WHEN NEW.status IN ('pending','running') BEGIN
  INSERT OR REPLACE INTO recommendation_due SELECT NEW.item_id,NEW.rule_version,published_at,
    CASE NEW.status WHEN 'running' THEN NEW.lease_until ELSE NEW.next_attempt_at END,NEW.status='running'
    FROM items WHERE id=NEW.item_id AND title=NEW.title
    AND NOT EXISTS(SELECT 1 FROM item_state WHERE item_id=NEW.item_id AND read_at IS NOT NULL);
END;
CREATE TRIGGER IF NOT EXISTS recommendation_update_due
AFTER UPDATE OF status,lease_until,next_attempt_at,title,rule_version ON item_recommendations BEGIN
  DELETE FROM recommendation_due WHERE item_id=OLD.item_id;
  INSERT INTO recommendation_due SELECT NEW.item_id,NEW.rule_version,published_at,
    CASE NEW.status WHEN 'running' THEN NEW.lease_until ELSE NEW.next_attempt_at END,NEW.status='running'
    FROM items WHERE id=NEW.item_id AND title=NEW.title AND NEW.status IN ('pending','running')
    AND NOT EXISTS(SELECT 1 FROM item_state WHERE item_id=NEW.item_id AND read_at IS NOT NULL);
END;
CREATE TRIGGER IF NOT EXISTS recommendation_forget_due AFTER DELETE ON item_recommendations BEGIN
  DELETE FROM recommendation_due WHERE item_id=OLD.item_id;
END;
CREATE TRIGGER IF NOT EXISTS recommendation_retime_due AFTER UPDATE OF published_at,title ON items
WHEN NEW.published_at IS NOT OLD.published_at OR NEW.title IS NOT OLD.title BEGIN
  UPDATE recommendation_due SET published_at=NEW.published_at WHERE item_id=NEW.id;
  DELETE FROM recommendation_due WHERE item_id=NEW.id AND NEW.title IS NOT OLD.title;
END;
CREATE TRIGGER IF NOT EXISTS recommendation_read_due AFTER INSERT ON item_state WHEN NEW.read_at IS NOT NULL BEGIN
  DELETE FROM recommendation_due WHERE item_id=NEW.item_id;
END;
CREATE TRIGGER IF NOT EXISTS recommendation_finish_due AFTER UPDATE OF read_at ON item_state
WHEN NEW.read_at IS NOT NULL AND OLD.read_at IS NULL BEGIN
  DELETE FROM recommendation_due WHERE item_id=NEW.item_id;
END;
CREATE TRIGGER IF NOT EXISTS recommendation_unread_due AFTER DELETE ON item_state WHEN OLD.read_at IS NOT NULL BEGIN
  INSERT OR REPLACE INTO recommendation_due SELECT r.item_id,r.rule_version,i.published_at,
    CASE r.status WHEN 'running' THEN r.lease_until ELSE r.next_attempt_at END,r.status='running'
    FROM item_recommendations r JOIN items i ON i.id=r.item_id AND i.title=r.title
    WHERE r.item_id=OLD.item_id AND r.status IN ('pending','running');
END;
CREATE INDEX IF NOT EXISTS idx_recommendation_new_results ON item_recommendations(rule_version,updated_at,item_id) WHERE status='done';
CREATE INDEX IF NOT EXISTS idx_recommendation_reuse ON item_recommendations(title_hash,rule_version,provider,model,updated_at DESC) WHERE status='done';
CREATE TABLE IF NOT EXISTS recommendation_calibration (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  revision INTEGER NOT NULL DEFAULT 0,
  activity INTEGER NOT NULL DEFAULT 0,
  checked INTEGER NOT NULL DEFAULT 0,
  next_check REAL DEFAULT NULL,
  candidate_json TEXT,
  previous_json TEXT,
  latest_json TEXT,
  cooldown_json TEXT,
  queue_initialized INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO recommendation_calibration(singleton) VALUES(1);
CREATE TABLE IF NOT EXISTS recommendation_snapshot (
  item_id TEXT PRIMARY KEY,
  title_hash TEXT NOT NULL,
  version TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  probability REAL NOT NULL,
  recommended INTEGER NOT NULL,
  assessed REAL NOT NULL
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS recommendation_snapshot_read AFTER INSERT ON item_state WHEN NEW.read_at IS NOT NULL BEGIN
  DELETE FROM recommendation_snapshot WHERE item_id=NEW.item_id;
END;
CREATE TRIGGER IF NOT EXISTS recommendation_snapshot_consumed AFTER UPDATE OF read_at ON item_state
WHEN NEW.read_at IS NOT NULL AND OLD.read_at IS NULL BEGIN
  DELETE FROM recommendation_snapshot WHERE item_id=NEW.item_id;
END;
CREATE TRIGGER IF NOT EXISTS recommendation_snapshot_removed AFTER DELETE ON items BEGIN
  DELETE FROM recommendation_snapshot WHERE item_id=OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS recommendation_feedback_titles AFTER UPDATE OF title ON items WHEN OLD.title IS NOT NEW.title BEGIN
  UPDATE recommendation_calibration SET activity=activity+1 WHERE singleton=1 AND next_check IS NOT NULL;
  DELETE FROM recommendation_snapshot WHERE item_id=NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS recommendation_feedback_delete AFTER DELETE ON items BEGIN
  UPDATE recommendation_calibration SET activity=activity+1 WHERE singleton=1 AND next_check IS NOT NULL;
END;
CREATE TRIGGER IF NOT EXISTS recommendation_observe_cold AFTER INSERT ON items BEGIN
  UPDATE recommendation_calibration SET activity=activity+1 WHERE singleton=1 AND candidate_json IS NOT NULL
    AND EXISTS(SELECT 1 FROM recommendation_pinned WHERE singleton=1 AND enabled=1 AND rule_version IS NULL);
END;
CREATE TRIGGER IF NOT EXISTS recommendation_feedback_insert AFTER INSERT ON item_state BEGIN
  UPDATE recommendation_calibration SET activity=activity+1
    WHERE singleton=1 AND next_check IS NOT NULL;
END;
CREATE TRIGGER IF NOT EXISTS recommendation_feedback_change AFTER UPDATE ON item_state BEGIN
  UPDATE recommendation_calibration SET activity=activity+1
    WHERE singleton=1 AND next_check IS NOT NULL;
END;
CREATE TRIGGER IF NOT EXISTS recommendation_feedback_note AFTER INSERT ON article_note_metadata WHEN NEW.author='user' BEGIN
  UPDATE recommendation_calibration SET activity=activity+1
    WHERE singleton=1 AND next_check IS NOT NULL;
END;
CREATE TRIGGER IF NOT EXISTS recommendation_feedback_removed AFTER DELETE ON article_note_metadata WHEN OLD.author='user' BEGIN
  UPDATE recommendation_calibration SET activity=activity+1
    WHERE singleton=1 AND next_check IS NOT NULL;
END;
CREATE TRIGGER IF NOT EXISTS recommendation_feedback_decision AFTER UPDATE OF status ON item_recommendations
WHEN NEW.status='done' BEGIN
  UPDATE recommendation_calibration SET activity=activity+1
    WHERE singleton=1 AND next_check IS NOT NULL;
END;
