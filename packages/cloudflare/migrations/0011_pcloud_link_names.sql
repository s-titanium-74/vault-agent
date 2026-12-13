CREATE TABLE pcloud_link_names (
 job TEXT NOT NULL REFERENCES ingestion_jobs(id) ON DELETE CASCADE,
 name TEXT NOT NULL,
 note_id TEXT NOT NULL,
 PRIMARY KEY(job,name,note_id)
);
