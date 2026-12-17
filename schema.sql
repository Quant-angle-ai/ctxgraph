-- ctxgraph schema v1 (FIXED contract; do not alter columns)
CREATE TABLE IF NOT EXISTS node(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, project TEXT, title TEXT, body TEXT,
  meta TEXT, source TEXT, hash TEXT, created_at TEXT, updated_at TEXT);
CREATE INDEX IF NOT EXISTS node_project ON node(project);
CREATE INDEX IF NOT EXISTS node_kind ON node(kind);
CREATE TABLE IF NOT EXISTS edge(
  src TEXT NOT NULL, dst TEXT NOT NULL, rel TEXT NOT NULL, weight REAL DEFAULT 1.0,
  meta TEXT, created_at TEXT, PRIMARY KEY(src,dst,rel));
CREATE INDEX IF NOT EXISTS edge_dst ON edge(dst);
CREATE VIRTUAL TABLE IF NOT EXISTS node_fts USING fts5(
  title, body, content='node', content_rowid='rowid', tokenize='porter unicode61');
CREATE TRIGGER IF NOT EXISTS node_ai AFTER INSERT ON node BEGIN
  INSERT INTO node_fts(rowid,title,body) VALUES(new.rowid,new.title,new.body); END;
CREATE TRIGGER IF NOT EXISTS node_ad AFTER DELETE ON node BEGIN
  INSERT INTO node_fts(node_fts,rowid,title,body) VALUES('delete',old.rowid,old.title,old.body); END;
CREATE TRIGGER IF NOT EXISTS node_au AFTER UPDATE ON node BEGIN
  INSERT INTO node_fts(node_fts,rowid,title,body) VALUES('delete',old.rowid,old.title,old.body);
  INSERT INTO node_fts(rowid,title,body) VALUES(new.rowid,new.title,new.body); END;
CREATE TABLE IF NOT EXISTS embedding(
  node_id TEXT NOT NULL, model TEXT NOT NULL, vec BLOB NOT NULL, PRIMARY KEY(node_id,model));
-- Harness / tool-protocol noise and signature-less failures: counted by named class, never stored as `error` nodes.
-- One row per occurrence (key = hash of its transcript pointer) so re-ingest is idempotent.
CREATE TABLE IF NOT EXISTS ingest_noise(
  key TEXT PRIMARY KEY, class TEXT NOT NULL, project TEXT, sample TEXT, source TEXT, first_at TEXT, legacy_node TEXT, legacy_meta TEXT);
CREATE INDEX IF NOT EXISTS ingest_noise_class ON ingest_noise(class);
