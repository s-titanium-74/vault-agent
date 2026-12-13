CREATE TABLE pcloud_scan_nodes (
 job TEXT NOT NULL REFERENCES ingestion_jobs(id) ON DELETE CASCADE,
 pass TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('folder','note')),
 provider_id TEXT NOT NULL,
 path TEXT NOT NULL,
 parent_id TEXT,
 done INTEGER NOT NULL,
 PRIMARY KEY(job,pass,kind,provider_id),
 UNIQUE(job,pass,path)
);
CREATE INDEX pcloud_scan_pending ON pcloud_scan_nodes(job,pass,path)
 WHERE kind='folder' AND done=0;
