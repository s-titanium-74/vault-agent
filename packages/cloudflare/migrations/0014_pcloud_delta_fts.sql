CREATE TABLE pcloud_fts_rows (
 revision TEXT NOT NULL REFERENCES snapshots(revision) ON DELETE CASCADE,
 chunk_id TEXT NOT NULL,
 fts_rowid INTEGER NOT NULL,
 PRIMARY KEY(revision,chunk_id),
 UNIQUE(revision,fts_rowid)
);
ALTER TABLE pcloud_snapshot_sizes ADD COLUMN fts_lookup INTEGER NOT NULL DEFAULT 0 CHECK(fts_lookup IN (0,1));
CREATE INDEX grams_chunk ON grams(revision,chunk_id);
