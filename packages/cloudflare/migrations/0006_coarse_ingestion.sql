-- Deploy only after old scheduled and HTTP writers are quiescent.
-- Derived scan work may be replayed; accepted upload intent must survive.
UPDATE ingestion_jobs SET state='failed',error='INGESTION_UPGRADE_REQUIRED',lease=NULL,lease_until=0
 WHERE kind='scan' AND state NOT IN ('complete','failed');
ALTER TABLE ingestion_jobs ADD COLUMN work_contract INTEGER NOT NULL DEFAULT 1
 CHECK(kind<>'scan' OR state IN ('failed','complete') OR coalesce(json_extract(data,'$.runner'),0)=1);
