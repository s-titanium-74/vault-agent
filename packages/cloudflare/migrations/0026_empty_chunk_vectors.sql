-- Chunks without text have no vector (#150). Unused vectors are then retired by
-- the scheduled sweep, which starts again after this change.
DELETE FROM vector_members WHERE EXISTS(
 SELECT 1 FROM chunks c WHERE c.revision=vector_members.revision
 AND c.chunk_id=vector_members.chunk_id AND trim(json_extract(c.data,'$.content'))=''
);
UPDATE vector_sweep SET scope='',cursor=NULL WHERE id=1;
