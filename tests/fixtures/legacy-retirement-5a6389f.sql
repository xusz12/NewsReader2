CREATE TABLE items (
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

CREATE TABLE item_state (
  item_id TEXT PRIMARY KEY,
  bookmarked INTEGER DEFAULT 0,
  skipped INTEGER DEFAULT 0,
  read_at TEXT,
  important_at TEXT,
  read_later_at TEXT,
  read_later_done_at TEXT,
  favorite_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE article_notes (
  url TEXT PRIMARY KEY,
  note TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE article_note_entries (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    note TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE article_note_metadata (
    note_id TEXT PRIMARY KEY,
    author TEXT NOT NULL DEFAULT 'user',
    quote_text TEXT NOT NULL DEFAULT '',
    quote_source TEXT NOT NULL DEFAULT '',
    quote_paragraph INTEGER,
    archive_summary TEXT NOT NULL DEFAULT '',
    source_session_id TEXT NOT NULL DEFAULT ''
);

CREATE TABLE article_market_tags (
  url TEXT NOT NULL,
  tag TEXT NOT NULL,
  direction TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (url, tag)
);

CREATE TABLE market_tag_definitions (
  key TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE market_tag_deleted_keys (
  key TEXT PRIMARY KEY,
  deleted_at TEXT NOT NULL
);

CREATE TABLE market_trend_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date_key TEXT NOT NULL,
  tag TEXT NOT NULL,
  direction TEXT NOT NULL,
  note TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE market_tag_summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tag_key TEXT NOT NULL,
  range_days INTEGER NOT NULL,
  source_hash TEXT NOT NULL DEFAULT '',
  summary_text TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'success',
  error TEXT,
  model TEXT,
  raw_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tag_key, range_days)
);

CREATE TABLE market_pinned_notes (
  scope TEXT NOT NULL,
  tag_key TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  collapsed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope, tag_key)
);

CREATE TABLE news_reminders (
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
, review_chain_id INTEGER DEFAULT NULL);

CREATE TABLE tracked_topics (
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

CREATE TABLE tracked_topic_items (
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

CREATE TABLE tracked_topic_daily_summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  topic_id INTEGER NOT NULL,
  date TEXT NOT NULL,
  item_ids_hash TEXT NOT NULL DEFAULT '',
  summary_text TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'success',
  error TEXT,
  model TEXT,
  raw_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(topic_id, date)
);

CREATE TABLE review_chains (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_chain_id INTEGER DEFAULT NULL REFERENCES review_chains(id),
  source_type TEXT NOT NULL,
  source_key TEXT NOT NULL,
  source_note TEXT NOT NULL,
  source_created_at TEXT NOT NULL,
  source_tag_key TEXT DEFAULT '',
  source_tag_label TEXT DEFAULT '',
  source_snapshot_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active',
  current_version INTEGER NOT NULL DEFAULT 1,
  plan_review_date TEXT NOT NULL,
  result TEXT DEFAULT '',
  actual_text TEXT DEFAULT '',
  bias_text TEXT DEFAULT '',
  experience TEXT DEFAULT '',
  completed_at TEXT DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE review_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chain_id INTEGER NOT NULL REFERENCES review_chains(id) ON DELETE CASCADE,
  version_no INTEGER NOT NULL,
  judgment TEXT NOT NULL,
  criteria TEXT NOT NULL,
  revision_reason TEXT DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(chain_id, version_no)
);

CREATE TABLE review_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chain_id INTEGER NOT NULL REFERENCES review_chains(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  event_text TEXT DEFAULT '',
  event_date TEXT NOT NULL,
  version_id INTEGER DEFAULT NULL REFERENCES review_versions(id),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE review_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chain_id INTEGER NOT NULL REFERENCES review_chains(id) ON DELETE CASCADE,
  event_id INTEGER DEFAULT NULL REFERENCES review_events(id) ON DELETE CASCADE,
  news_title TEXT NOT NULL,
  news_summary TEXT DEFAULT '',
  news_url TEXT NOT NULL,
  added_at TEXT NOT NULL
);

CREATE INDEX idx_market_tag_summaries_tag_range
ON market_tag_summaries(tag_key, range_days);

CREATE INDEX idx_review_versions_chain
ON review_versions(chain_id, version_no);

CREATE INDEX idx_tracked_topic_daily_summaries_topic_date
ON tracked_topic_daily_summaries(topic_id, date DESC);

INSERT INTO items(id,source_file,item_order,published_at,date,title,url,created_at,updated_at)
    VALUES ('article','history',1,'2020-01-01 11:00:00','2020-01-01','旧新闻','https://example.com/old','2019-12-31','2020-01-02');
INSERT INTO item_state(item_id,read_at,important_at,favorite_at,updated_at) VALUES ('article','2020-01-02','2020-02-01','2020-03-01','2020-03-02');
INSERT INTO article_notes VALUES ('https://example.com/old','旧想法','2020-01-01','2020-02-02');
INSERT INTO article_note_entries VALUES ('entry','https://example.com/old','旧想法','2020-01-01','2020-02-02');
INSERT INTO article_note_metadata(note_id,quote_text,quote_source) VALUES ('entry','旧引文','original');
INSERT INTO market_tag_definitions VALUES ('energy','能源',1,3,'2019-01-01','2020-01-02');
INSERT INTO article_market_tags VALUES ('https://example.com/old','energy','bearish','2020-01-01','2020-01-02');
INSERT INTO market_tag_deleted_keys VALUES ('archived','2019-12-31');
INSERT INTO market_trend_notes VALUES (42,'2020-01-01','energy','bearish','库存仍高','2020-01-01','2020-02-02');
INSERT INTO market_tag_summaries(id,tag_key,range_days,summary_text,created_at,updated_at)
    VALUES (7,'energy',30,'旧板块摘要','2020-01-01','2020-02-02');
INSERT INTO market_pinned_notes VALUES ('tag','energy','旧置顶',1,'2020-01-01','2020-02-02');
INSERT INTO tracked_topics(id,title,keywords_json,created_at,updated_at) VALUES (91,'旧追踪','["库存"]','2020-01-01','2020-02-02');
INSERT INTO tracked_topic_items(id,topic_id,item_id,item_url,created_at,updated_at)
    VALUES (23,91,'article','https://example.com/old','2020-01-01','2020-02-02');
INSERT INTO tracked_topic_daily_summaries(id,topic_id,date,summary_text,created_at,updated_at)
    VALUES (9,91,'2020-01-01','主题日摘要','2020-01-01','2020-02-02');
INSERT INTO review_chains(id,source_type,source_key,source_note,source_created_at,plan_review_date,created_at,updated_at)
    VALUES (8,'market_trend_note','42','库存仍高','2020-01-01','2020-03-01','2020-01-01','2020-02-02');
INSERT INTO review_versions(id,chain_id,version_no,judgment,criteria,created_at) VALUES (31,8,1,'判断','条件','2020-01-01');
INSERT INTO review_events(id,chain_id,event_type,event_text,event_date,version_id,created_at)
    VALUES (32,8,'progress','进展','2020-01-03',31,'2020-01-03');
INSERT INTO review_evidence(id,chain_id,event_id,news_title,news_url,added_at) VALUES (33,8,32,'旧新闻','https://example.com/old','2020-01-03');
INSERT INTO news_reminders(id,item_id,item_title_snapshot,item_url_snapshot,event_title,event_date,remind_at,created_at,updated_at,review_chain_id)
    VALUES (34,'article','旧新闻','https://example.com/old','查库存','2020-03-01','2020-03-01 09:00:00','2020-01-01','2020-02-02',8);
