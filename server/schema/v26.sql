-- A long description can otherwise occupy an overflow page for every work.
-- These limits apply only to cached expressions. Queries fall back to the
-- full original fields whenever an entry is too large.
DROP INDEX IF EXISTS catalogue_text_fields;
CREATE INDEX catalogue_text_fields ON works(
  id,coalesce(json_extract(body,'$.readHidden'),0),json_extract(body,'$.type'),
  CASE WHEN octet_length(concat_ws(' ',title,json_extract(body,'$.title'),json_extract(body,'$.description')))<=640
    THEN concat_ws(' ',title,json_extract(body,'$.title'),json_extract(body,'$.description')) END,
  CASE WHEN octet_length(coalesce(body->'$.tags','[]'))<=192 THEN coalesce(body->'$.tags','[]') END
);
