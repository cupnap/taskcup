-- One procedural pass: the normalized text is computed once and the line-joined and
-- base64 variants run only when their markers are present. Bulk issue writes stay cheap.
CREATE OR REPLACE FUNCTION taskcup_dlp_classify(content text) RETURNS text[]
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE
  value text := taskcup_dlp_normalize(content);
  found text[] := taskcup_dlp_secret_labels(value) || taskcup_dlp_personal_labels(value);
  decoded text;
BEGIN
  IF strpos(value,E'\n')>0 AND (strpos(value,'-')>0 OR strpos(value,'_')>0 OR strpos(value,':')>0 OR strpos(value,'=')>0
      OR strpos(value,'AKIA')>0 OR strpos(value,'ASIA')>0) THEN
    found := found || taskcup_dlp_secret_labels(regexp_replace(value,'[[:blank:]]*[\r\n]+[[:blank:]]*','','g'));
  END IF;
  IF value ~ '[A-Za-z0-9+/_-]{20}' THEN
    decoded := taskcup_dlp_decoded(value);
    IF decoded IS NOT NULL THEN found := found || taskcup_dlp_secret_labels(decoded); END IF;
  END IF;
  IF cardinality(found)=0 THEN RETURN found; END IF;
  RETURN ARRAY(SELECT label FROM unnest(ARRAY['privateKey','accessToken','embeddedCredential','emailAddress','paymentCard','nationalId'])
    WITH ORDINALITY known(label,position) WHERE label=ANY(found) ORDER BY position);
END
$$;
