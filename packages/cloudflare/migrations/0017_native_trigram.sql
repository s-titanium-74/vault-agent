-- Keep published snapshots and staged uploads while invalidating legacy scans.
UPDATE ingestion_jobs
   SET state='failed',error='INGESTION_UPGRADE_REQUIRED',lease=NULL,lease_until=0
 WHERE kind='scan' AND state NOT IN ('complete','failed');
UPDATE ingestion_state SET signature=NULL;
ALTER TABLE ingestion_jobs ADD COLUMN trigram_contract INTEGER NOT NULL DEFAULT 1
 CHECK(kind<>'scan' OR state IN ('failed','complete') OR coalesce(json_extract(data,'$.manifest.schemaVersion'),0)>=4);
