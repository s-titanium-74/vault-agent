-- Locate a previously observed pCloud file without writing a second work row.
CREATE INDEX pcloud_ingestion_file_id
 ON ingestion_entries(job,json_extract(object_version,'$[0]'))
 WHERE kind='note' AND etag=object_version AND json_valid(object_version);
