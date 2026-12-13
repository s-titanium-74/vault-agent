CREATE TABLE pcloud_diff_baseline (
 id INTEGER PRIMARY KEY CHECK(id=1),
 cursor TEXT NOT NULL,
 scope TEXT NOT NULL,
 captured_at INTEGER NOT NULL
);
