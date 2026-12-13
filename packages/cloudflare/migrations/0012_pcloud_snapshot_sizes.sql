CREATE TABLE pcloud_snapshot_sizes (
 revision TEXT PRIMARY KEY REFERENCES snapshots(revision) ON DELETE CASCADE,
 note_count INTEGER NOT NULL CHECK(note_count>=0),
 chunk_count INTEGER NOT NULL CHECK(chunk_count>=0),
 entry_count INTEGER NOT NULL CHECK(entry_count>=0),
 indexed_bytes INTEGER NOT NULL CHECK(indexed_bytes>=0)
);
CREATE INDEX ingestion_entries_pending ON ingestion_entries(job,path) WHERE processed=0;
