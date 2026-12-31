-- 时间统一为 Unix 秒，大小为字节。身份及资源主键由 Worker 生成 UUID。
CREATE TABLE users (
  id TEXT PRIMARY KEY, username TEXT COLLATE NOCASE NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK(role IN ('member','admin')),
  password_hash TEXT NOT NULL, salt TEXT NOT NULL, iterations INTEGER NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX only_admin ON users(role) WHERE role='admin';
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE INDEX sessions_expiry ON sessions(expires_at);
CREATE TABLE invites (
  id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
  used_by TEXT REFERENCES users(id)
);
CREATE TABLE folders (
  id TEXT PRIMARY KEY, parent_id TEXT REFERENCES folders(id) ON DELETE RESTRICT,
  name TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX folder_names ON folders(IFNULL(parent_id,''),name);
CREATE INDEX folder_parent ON folders(parent_id);
CREATE TABLE files (
  id TEXT PRIMARY KEY, folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
  name TEXT NOT NULL, original_name TEXT NOT NULL, object_key TEXT NOT NULL UNIQUE,
  size INTEGER NOT NULL CHECK(size>=0), mime TEXT NOT NULL,
  created_at INTEGER NOT NULL, deleted_at INTEGER
);
CREATE INDEX file_listing ON files(deleted_at,folder_id,created_at);
CREATE TABLE shares (
  id TEXT PRIMARY KEY, file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL, password_hash TEXT, salt TEXT, iterations INTEGER,
  expires_at INTEGER, max_downloads INTEGER CHECK(max_downloads>0),
  downloads INTEGER NOT NULL DEFAULT 0, revoked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX file_shares ON shares(file_id);
CREATE TABLE posts (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  parent_id TEXT REFERENCES posts(id) ON DELETE SET NULL, body TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE INDEX board_listing ON posts(pinned DESC,created_at DESC);
CREATE INDEX replies ON posts(parent_id);
CREATE TABLE attachments (
  id TEXT PRIMARY KEY, post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id), original_name TEXT NOT NULL,
  object_key TEXT NOT NULL UNIQUE, size INTEGER NOT NULL CHECK(size>=0),
  mime TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX attachment_post ON attachments(post_id);
CREATE INDEX attachment_owner ON attachments(user_id);
CREATE VIEW storage_usage AS SELECT
  COALESCE((SELECT SUM(size) FROM files),0) AS drive,
  COALESCE((SELECT SUM(size) FROM attachments),0) AS board;
CREATE TABLE uploads (
  id TEXT PRIMARY KEY, folder_id TEXT REFERENCES folders(id) ON DELETE RESTRICT,
  object_key TEXT NOT NULL UNIQUE, provider_id TEXT NOT NULL, name TEXT NOT NULL,
  size INTEGER NOT NULL, claimed_type TEXT NOT NULL,
  finishing INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE INDEX uploads_folder ON uploads(folder_id);
CREATE TABLE parts (
  id TEXT PRIMARY KEY, upload_id TEXT NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
  part_number INTEGER NOT NULL, etag TEXT NOT NULL, size INTEGER NOT NULL,
  UNIQUE(upload_id,part_number)
);
CREATE TABLE rate_limits (
  id TEXT PRIMARY KEY, scope_hash TEXT NOT NULL UNIQUE,
  hits INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE INDEX rate_expiry ON rate_limits(expires_at);
-- 元数据删除与待清理对象同一事务提交，存储服务临时失败可重试。
CREATE TABLE garbage (
  id TEXT PRIMARY KEY, object_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL
);
