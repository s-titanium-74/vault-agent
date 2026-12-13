CREATE INDEX notes_search_fallback ON notes(revision, path)
 WHERE json_extract(data,'$.oversized') OR json_extract(data,'$.empty');
