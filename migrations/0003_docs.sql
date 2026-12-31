-- 协作文档 v1.2.0。旧 posts/attachments 数据保留不删。
CREATE TABLE docs (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX docs_listing ON docs(deleted_at, updated_at DESC);
CREATE TABLE doc_shares (
  id TEXT PRIMARY KEY, doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX doc_shares_doc ON doc_shares(doc_id, revoked);
CREATE TABLE doc_edits (
  id TEXT PRIMARY KEY, doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
  version INTEGER NOT NULL, editor TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX doc_edits_doc ON doc_edits(doc_id, created_at DESC);
CREATE TABLE doc_presence (
  doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
  name TEXT NOT NULL, seen_at INTEGER NOT NULL,
  PRIMARY KEY (doc_id, name)
);
