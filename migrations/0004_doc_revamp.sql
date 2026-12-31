-- 协作文档改版 v1.3.0：编辑/只读分享、有效期、历史快照、光标位置。旧数据保留。
ALTER TABLE doc_shares ADD COLUMN mode TEXT NOT NULL DEFAULT 'edit';
ALTER TABLE doc_shares ADD COLUMN expires_at INTEGER;
ALTER TABLE doc_edits ADD COLUMN title TEXT;
ALTER TABLE doc_edits ADD COLUMN body TEXT;
ALTER TABLE doc_presence ADD COLUMN cursor INTEGER;
