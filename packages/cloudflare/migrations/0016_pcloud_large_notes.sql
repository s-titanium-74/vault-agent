-- Keep existing note keys (and their chunk foreign keys) in place.
CREATE TABLE pcloud_large_note_data (
  revision TEXT NOT NULL,
  note_id TEXT NOT NULL,
  data TEXT NOT NULL CHECK(length(CAST(data AS BLOB)) <= 1048576),
  PRIMARY KEY(revision,note_id),
  FOREIGN KEY(revision,note_id) REFERENCES notes(revision,note_id) ON DELETE CASCADE
);
CREATE VIEW indexed_notes AS
  SELECT n.revision,n.note_id,n.path,coalesce(l.data,n.data) AS data
  FROM notes n LEFT JOIN pcloud_large_note_data l USING(revision,note_id);
