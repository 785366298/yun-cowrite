-- UTC Unix 秒。旧文件的摘要在首次读取详情或申请下载时按实际内容补齐。
CREATE TABLE muse_tokens (
  id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER
);
CREATE UNIQUE INDEX muse_active ON muse_tokens((1)) WHERE revoked_at IS NULL;
CREATE TABLE muse_audit (
  id TEXT PRIMARY KEY, request_id TEXT NOT NULL, action TEXT NOT NULL,
  file_id TEXT, result TEXT NOT NULL, created_at INTEGER NOT NULL, deleted_at INTEGER
);
CREATE INDEX audit_recent ON muse_audit(created_at DESC);
CREATE INDEX audit_cleanup ON muse_audit(action,result,created_at);

ALTER TABLE folders ADD COLUMN updated_at INTEGER;
ALTER TABLE folders ADD COLUMN deleted_at INTEGER;
ALTER TABLE folders ADD COLUMN deleted_by TEXT;
ALTER TABLE folders ADD COLUMN trash_id TEXT;
ALTER TABLE folders ADD COLUMN original_path TEXT;
ALTER TABLE folders ADD COLUMN original_parent TEXT;
DROP INDEX folder_names;
CREATE UNIQUE INDEX folder_names ON folders(IFNULL(parent_id,''),name) WHERE deleted_at IS NULL;
CREATE INDEX folder_trash ON folders(trash_id);
CREATE INDEX folder_expiry ON folders(deleted_at);

ALTER TABLE files ADD COLUMN updated_at INTEGER;
ALTER TABLE files ADD COLUMN sha256 TEXT;
-- 大目录清到一半遇到故障时，保留计量但无需重复处理已清完的对象。
ALTER TABLE files ADD COLUMN purged_at INTEGER;
ALTER TABLE files ADD COLUMN deleted_by TEXT;
ALTER TABLE files ADD COLUMN trash_id TEXT;
ALTER TABLE files ADD COLUMN original_path TEXT;
ALTER TABLE files ADD COLUMN original_parent TEXT;
CREATE INDEX file_trash ON files(trash_id);
-- 旧版同目录可有多个同名文件，保留全部记录。Muse 写入时在同一条 SQL 中检查两种名称。
CREATE INDEX file_names ON files(folder_id,name) WHERE deleted_at IS NULL;

CREATE VIEW drive_entries AS
  SELECT id,parent_id,name,'folder' AS type,0 AS size,NULL AS mime,NULL AS sha256,
    created_at,COALESCE(updated_at,created_at) AS updated_at,deleted_at,deleted_by,
    trash_id,original_parent,original_path FROM folders
  UNION ALL
  SELECT id,folder_id,name,'file',size,mime,sha256,created_at,COALESCE(updated_at,created_at),
    deleted_at,deleted_by,trash_id,original_parent,original_path FROM files;
CREATE VIEW folder_paths AS
  WITH RECURSIVE paths(id,path) AS (
    SELECT id,'/'||name FROM folders WHERE parent_id IS NULL AND deleted_at IS NULL
    UNION ALL
    SELECT f.id,p.path||'/'||f.name FROM folders f JOIN paths p ON f.parent_id=p.id
      WHERE f.deleted_at IS NULL
  ) SELECT id,path FROM paths;

UPDATE files SET deleted_by='admin',trash_id=id,original_parent=folder_id,
  original_path=COALESCE((SELECT path FROM folder_paths WHERE id=files.folder_id),'')||'/'||name,
  folder_id=NULL WHERE deleted_at IS NOT NULL;
-- 已开始物理删除的批次即使中断也不能恢复，过期租约可被下次清理接管。
CREATE TABLE trash_locks (id TEXT PRIMARY KEY, owner TEXT NOT NULL, lease_until INTEGER NOT NULL);

-- 与网页共用分片任务。sha256 非空标识 Muse 专有任务，网页接口不可操作。
ALTER TABLE uploads ADD COLUMN sha256 TEXT;
ALTER TABLE uploads ADD COLUMN lease_until INTEGER;
ALTER TABLE uploads ADD COLUMN owner TEXT;
ALTER TABLE uploads ADD COLUMN stage_key TEXT;
CREATE INDEX upload_expiry ON uploads(created_at);
CREATE TABLE upload_receipts (
  upload_id TEXT PRIMARY KEY, key_hash TEXT NOT NULL UNIQUE,
  file_id TEXT NOT NULL UNIQUE REFERENCES files(id) ON DELETE CASCADE
);
-- PUT 可在期限内重放。只签临时键，过期后再清一遍所有版本。
CREATE TABLE staged_puts (
  object_key TEXT PRIMARY KEY, file_id TEXT NOT NULL UNIQUE, reap_at INTEGER NOT NULL
);
-- storage_usage 仍汇总全部 files（含回收站）和 attachments。

-- 在提交时再次校验目标目录，防止校验和写入之间目录已被移入回收站。
CREATE TRIGGER live_file_parent BEFORE INSERT ON files WHEN NEW.folder_id IS NOT NULL
 AND NOT EXISTS (SELECT 1 FROM folders WHERE id=NEW.folder_id AND deleted_at IS NULL)
 BEGIN SELECT RAISE(ABORT,'inactive parent'); END;
CREATE TRIGGER live_upload_parent BEFORE INSERT ON uploads WHEN NEW.folder_id IS NOT NULL
 AND NOT EXISTS (SELECT 1 FROM folders WHERE id=NEW.folder_id AND deleted_at IS NULL)
 BEGIN SELECT RAISE(ABORT,'inactive parent'); END;
CREATE TRIGGER live_folder_parent BEFORE INSERT ON folders WHEN NEW.parent_id IS NOT NULL
 AND NOT EXISTS (SELECT 1 FROM folders WHERE id=NEW.parent_id AND deleted_at IS NULL)
 BEGIN SELECT RAISE(ABORT,'inactive parent'); END;
CREATE TRIGGER move_file_parent BEFORE UPDATE OF folder_id ON files WHEN NEW.folder_id IS NOT NULL
 AND NOT EXISTS (SELECT 1 FROM folders WHERE id=NEW.folder_id AND deleted_at IS NULL)
 BEGIN SELECT RAISE(ABORT,'inactive parent'); END;
CREATE TRIGGER move_folder_parent BEFORE UPDATE OF parent_id ON folders WHEN NEW.parent_id IS NOT NULL
 BEGIN
  SELECT RAISE(ABORT,'inactive parent') WHERE NOT EXISTS
    (SELECT 1 FROM folders WHERE id=NEW.parent_id AND deleted_at IS NULL);
  SELECT RAISE(ABORT,'cyclic move') WHERE EXISTS (
    WITH RECURSIVE ancestry(id) AS (
      SELECT NEW.parent_id UNION ALL SELECT f.parent_id FROM folders f JOIN ancestry a ON f.id=a.id
    ) SELECT 1 FROM ancestry WHERE id=NEW.id);
 END;
