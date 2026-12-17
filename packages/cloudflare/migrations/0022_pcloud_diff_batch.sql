CREATE TABLE pcloud_diff_pending (
 id INTEGER PRIMARY KEY CHECK(id=1),
 scope TEXT NOT NULL,
 cursor TEXT NOT NULL,
 captured_at INTEGER NOT NULL,
 started_at INTEGER NOT NULL
);
CREATE INDEX source_observations_pcloud_parent ON source_observations(
 revision, CASE WHEN json_valid(object_version) THEN json_extract(object_version,'$[4]') END
);
