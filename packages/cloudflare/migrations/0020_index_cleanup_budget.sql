CREATE TABLE index_cleanup_budget (
  id INTEGER PRIMARY KEY CHECK (id=1),
  day TEXT NOT NULL,
  spent INTEGER NOT NULL CONSTRAINT index_cleanup_fence CHECK (spent>=0),
  token TEXT NOT NULL,
  lease_until INTEGER NOT NULL
);
INSERT INTO index_cleanup_budget VALUES (1, '', 0, '', 0);
