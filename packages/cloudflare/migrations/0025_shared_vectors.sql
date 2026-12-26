-- Vectors are shared by all index revisions that use the same embedding input.
-- An ID starts with its input key. Few indexes keep the rows written per chunk low.
CREATE TABLE shared_vectors (
 vector_id TEXT PRIMARY KEY,
 state TEXT NOT NULL CHECK(state IN ('pending','submitted','uploaded','ready','retired','deleting')),
 due INTEGER NOT NULL DEFAULT 0, error TEXT
) WITHOUT ROWID;
CREATE INDEX shared_vectors_queue ON shared_vectors(state,due)
 WHERE state NOT IN ('ready','uploaded');
CREATE TABLE vector_members (
 revision TEXT NOT NULL, input_key TEXT NOT NULL, chunk_id TEXT NOT NULL,
 PRIMARY KEY(revision,input_key,chunk_id)
) WITHOUT ROWID;
CREATE TABLE vector_sweep (
 id INTEGER PRIMARY KEY CHECK(id=1), scope TEXT NOT NULL, cursor TEXT
);
INSERT INTO vector_sweep VALUES(1,'',NULL);
-- 1: vector IDs include the revision. 2: shared vectors.
ALTER TABLE embedding_generations ADD COLUMN vector_layout INTEGER NOT NULL DEFAULT 1;
-- A build must not mix layouts. The next reconciliation starts a new scan.
UPDATE ingestion_jobs SET state='failed',error='INGESTION_UPGRADE_REQUIRED',lease=NULL,lease_until=0
 WHERE kind='scan' AND state NOT IN ('complete','failed') AND json_extract(data,'$.semantic')=1;
UPDATE ingestion_state SET signature=NULL
 WHERE EXISTS(SELECT 1 FROM deployment d JOIN embedding_generations g ON g.revision=d.revision);
