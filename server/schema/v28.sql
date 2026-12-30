-- Read the short credits without loading work descriptions or media URLs.
-- Preserve the original order. NULL means the full value must be read.
CREATE INDEX catalogue_credits ON works(
  id,coalesce(json_extract(body,'$.readHidden'),0),
  CASE WHEN octet_length(json_extract(body,'$.author'))<=512
    THEN json_extract(body,'$.author') END,
  CASE WHEN octet_length(coalesce(json_extract(body,'$.coAuthors'),'[]'))<=320
    THEN coalesce(json_extract(body,'$.coAuthors'),'[]') END
);
