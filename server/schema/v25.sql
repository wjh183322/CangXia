-- Used only for source counts and literal-text candidates. Keep the
-- original string ID, tag order and JSON types. No media or profile blobs.
CREATE INDEX catalogue_text_fields ON works(
  id,coalesce(json_extract(body,'$.readHidden'),0),json_extract(body,'$.type'),
  title,json_extract(body,'$.title'),json_extract(body,'$.description'),body->'$.tags'
);
