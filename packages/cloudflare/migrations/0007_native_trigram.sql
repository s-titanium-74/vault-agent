-- Quiesce old HTTP/scheduled readers and writers before deploying schema 4.
-- Published schema-3 stores remain readable until rebuilt and safely retired.
UPDATE ingestion_jobs SET state='failed',error='INGESTION_UPGRADE_REQUIRED',lease=NULL,lease_until=0
 WHERE kind='scan' AND state NOT IN ('complete','failed');
ALTER TABLE ingestion_jobs ADD COLUMN lexical_contract INTEGER NOT NULL DEFAULT 1
 CHECK(kind<>'scan' OR state IN ('failed','complete') OR coalesce(json_extract(data,'$.lexical'),0)=1);
