-- v2.0.0 从头重做：新版文档从空白开始，旧协作文档数据不迁移（2027-01-03 用户拍板）。
-- ⚠️ 部署顺序：先备份 D1（wrangler d1 export qiyun-db --remote）并等用户确认，再应用本迁移。
-- 只清协作文档四张表；账号、网盘文件、回收站、留言附件、Muse 万能钥匙都不动。
DELETE FROM doc_presence;
DELETE FROM doc_edits;
DELETE FROM doc_shares;
DELETE FROM docs;
