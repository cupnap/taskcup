ALTER TABLE security_detect_settings ADD COLUMN changed_at timestamptz NOT NULL DEFAULT '-infinity';
ALTER TABLE security_detect_alerts RENAME COLUMN subject TO correlation_key;
ALTER TABLE security_detect_alerts ADD COLUMN field_id uuid;
CREATE TABLE security_detect_content (
  id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  writer xid8 NOT NULL DEFAULT pg_current_xact_id(),
  issue_id uuid NOT NULL,
  content_id uuid NOT NULL,
  target_kind text NOT NULL CHECK (target_kind IN ('issue','comment','field')),
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  classifications text[] NOT NULL CHECK (cardinality(classifications)>0),
  PRIMARY KEY(writer,issue_id,target_kind,content_id)
);
CREATE INDEX security_detect_content_retention ON security_detect_content(created_at,id);

CREATE FUNCTION taskcup_dlp_payment_card(content text) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
DECLARE
  candidate text;
  digits text;
  digit integer;
  checksum integer;
BEGIN
  FOR candidate IN SELECT matches[1] FROM regexp_matches(content,'(?:^|[^[:alnum:]])([0-9](?:[ -]?[0-9]){12,18})(?![[:alnum:]]|[ -][0-9])','g') matches LOOP
    digits := translate(candidate,' -','');
    IF digits = repeat(left(digits,1),length(digits))
        OR digits IN ('4111111111111111','4242424242424242','5555555555554444','378282246310005',
          '4000000000000002','4012888888881881','6011111111111117','3530111333300000') THEN
      CONTINUE;
    END IF;
    checksum := 0;
    FOR i IN 1..length(digits) LOOP
      digit := substr(digits,i,1)::integer;
      IF (length(digits)-i)%2=1 THEN
        digit := digit*2;
        IF digit > 9 THEN digit := digit-9; END IF;
      END IF;
      checksum := checksum+digit;
    END LOOP;
    IF checksum%10=0 THEN RETURN true; END IF;
  END LOOP;
  RETURN false;
END
$$;

CREATE FUNCTION taskcup_dlp_classify(content text) RETURNS text[]
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT array_remove(ARRAY[
    -- A cheap required marker keeps ordinary task writes away from the heavier patterns.
    CASE WHEN strpos(content,'-----BEGIN ')>0 THEN
      CASE WHEN content ~ '-----BEGIN ((RSA|DSA|EC|OPENSSH|PGP|ENCRYPTED) )?PRIVATE KEY( BLOCK)?-----'
        THEN 'privateKey' END
    END,
    CASE WHEN strpos(content,'_')>0 OR strpos(content,'-')>0 OR strpos(content,'AKIA')>0 OR strpos(content,'ASIA')>0 THEN
      CASE WHEN content ~ '(?:^|[^[:alnum:]_])(?:gh[pousr]_[[:alnum:]_]{30,255}|github_pat_[[:alnum:]_]{30,255}|glpat-[[:alnum:]_-]{20,255}|xox[baprs]-[[:alnum:]-]{10,255}|(?:AKIA|ASIA)[A-Z0-9]{16}|(?:trk|toa|tor|toc|tov|ocs|whsec)_[[:alnum:]_-]{43})(?![[:alnum:]_-])'
        THEN 'accessToken' END
    END,
    CASE WHEN strpos(content,':')>0 OR strpos(content,'=')>0 THEN
      CASE WHEN content ~* '(?:[[:alnum:]+.-]{2,24}://[^[:space:]@/:]+:[^[:space:]@/]+@|(?:^|[^[:alnum:]_])(?:password|passwd|secret|client[_ -]secret|api[_ -]?key|access[_ -]?token)[[:blank:]]*[:=][[:blank:]]*[''"]?[[:alnum:]!@#$%^&*._+/=-]{8,})'
        THEN 'embeddedCredential' END
    END,
    CASE WHEN position('@' in content)>0 AND content ~* '[[:alnum:]._%+-]+@[[:alnum:]-]+(?:\.[[:alnum:]-]+)*\.[[:alpha:]]{2,63}(?![[:alnum:]_-])'
      THEN 'emailAddress' END,
    CASE WHEN content ~ '[0-9](?:[ -]?[0-9]){3}' THEN
      CASE WHEN taskcup_dlp_payment_card(content) THEN 'paymentCard' END
    END,
    CASE WHEN (
      CASE WHEN strpos(content,'-')>0 THEN
        content ~ '(?:^|[^[:digit:]])(?!000|666|9[[:digit:]][[:digit:]])[[:digit:]]{3}-(?!00)[[:digit:]]{2}-(?!0000)[[:digit:]]{4}(?![[:digit:]])'
      ELSE false END
      OR CASE WHEN strpos(folded,'паспорт')>0 OR strpos(folded,'passport')>0 OR strpos(folded,'national')>0 THEN
        folded ~ '(?:паспорт|passport|national[[:blank:]]+id)[[:blank:]:#!№-]+[[:alnum:]]{2,4}[[:blank:]-]?[[:alnum:]]{5,10}(?![[:alnum:]])'
      ELSE false END)
      THEN 'nationalId' END
  ]::text[],NULL) FROM (SELECT lower(content) AS folded) normalized
$$;

-- Capture only labels while the original version is under the writer's lock.
-- The durable domain event from this transaction associates the actor with this finding.
CREATE FUNCTION taskcup_dlp_capture() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  raw text;
  labels text[];
  issue uuid;
  target uuid;
  kind text;
BEGIN
  IF NOT (SELECT enabled AND dlp_enabled FROM security_detect_settings WHERE singleton) THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='issues' THEN
    kind := 'issue';
    issue := NEW.id;
    target := issue;
    IF TG_OP='INSERT' THEN
      raw := concat_ws(E'\n',NEW.title,NEW.description,NEW.environment,NEW.epic_name);
    ELSE
      raw := concat_ws(E'\n',CASE WHEN OLD.title IS DISTINCT FROM NEW.title THEN NEW.title END,
        CASE WHEN OLD.description IS DISTINCT FROM NEW.description THEN NEW.description END,
        CASE WHEN OLD.environment IS DISTINCT FROM NEW.environment THEN NEW.environment END,
        CASE WHEN OLD.epic_name IS DISTINCT FROM NEW.epic_name THEN NEW.epic_name END);
    END IF;
  ELSIF TG_TABLE_NAME='issue_comments' THEN
    kind := 'comment';
    issue := NEW.issue_id;
    target := NEW.id;
    IF TG_OP='UPDATE' AND NEW.body IS NOT DISTINCT FROM OLD.body THEN RETURN NEW; END IF;
    raw := NEW.body;
  ELSE
    kind := 'field';
    issue := NEW.issue_id;
    target := NEW.field_id;
    IF NEW.text_value IS NULL OR (TG_OP='UPDATE' AND NEW.text_value IS NOT DISTINCT FROM OLD.text_value) THEN RETURN NEW; END IF;
    IF NOT EXISTS (SELECT FROM customfield_definitions d WHERE d.id=target AND d.kind IN ('text','textarea','url')) THEN
      RETURN NEW;
    END IF;
    raw := NEW.text_value;
  END IF;
  IF raw IS NULL OR length(raw)<6 THEN RETURN NEW; END IF;
  labels := taskcup_dlp_classify(raw);
  IF cardinality(labels)>0 THEN
    INSERT INTO security_detect_content(issue_id,content_id,target_kind,classifications) VALUES(issue,target,kind,labels)
    ON CONFLICT(writer,issue_id,target_kind,content_id) DO UPDATE SET classifications=ARRAY(
      SELECT DISTINCT label FROM unnest(security_detect_content.classifications||excluded.classifications) label ORDER BY label);
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER taskcup_dlp_on_issue AFTER INSERT OR UPDATE OF title,description,environment,epic_name ON issues
FOR EACH ROW EXECUTE FUNCTION taskcup_dlp_capture();
CREATE TRIGGER taskcup_dlp_on_comment AFTER INSERT OR UPDATE OF body ON issue_comments
FOR EACH ROW EXECUTE FUNCTION taskcup_dlp_capture();
CREATE TRIGGER taskcup_dlp_on_customfield AFTER INSERT OR UPDATE OF text_value ON customfield_values
FOR EACH ROW EXECUTE FUNCTION taskcup_dlp_capture();
