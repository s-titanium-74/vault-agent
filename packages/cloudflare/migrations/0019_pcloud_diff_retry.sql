CREATE TABLE pcloud_diff_retry (
 id INTEGER PRIMARY KEY CHECK(id=1),
 scope TEXT NOT NULL,
 reason TEXT NOT NULL CHECK(reason IN ('permission_denied','temporary_failure')),
 attempts INTEGER NOT NULL CHECK(attempts BETWEEN 1 AND 5),
 retry_at INTEGER NOT NULL
);
