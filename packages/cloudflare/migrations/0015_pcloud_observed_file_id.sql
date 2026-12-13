CREATE INDEX source_observations_pcloud_file ON source_observations(
 revision, CASE WHEN json_valid(object_version) THEN json_extract(object_version,'$[0]') END
);
