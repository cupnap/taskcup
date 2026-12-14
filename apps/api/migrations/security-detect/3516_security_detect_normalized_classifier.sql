-- Fold the spellings people use to slip a value past a pattern: compatibility forms,
-- invisible separators and controls. Line breaks stay for the personal-data patterns.
CREATE FUNCTION taskcup_dlp_normalize(content text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT regexp_replace(
    normalize(regexp_replace(content,'[­͏᠎​-‏‪-‮⁠-⁤⁦-⁩﻿]','','g'),NFKC),
    '[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]','','g')
$$;

CREATE FUNCTION taskcup_dlp_secret_labels(content text) RETURNS text[]
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT array_remove(ARRAY[
    -- A cheap required marker keeps ordinary task writes away from the heavier patterns.
    CASE WHEN strpos(content,'-----BEGIN')>0 THEN
      CASE WHEN content ~ '-----BEGIN[[:space:]]+((RSA|DSA|EC|OPENSSH|PGP|ENCRYPTED)[[:space:]]+)?PRIVATE[[:space:]]+KEY([[:space:]]+BLOCK)?-----'
        THEN 'privateKey' END
    END,
    CASE WHEN strpos(content,'_')>0 OR strpos(content,'-')>0 OR strpos(content,'AKIA')>0 OR strpos(content,'ASIA')>0 THEN
      CASE WHEN content ~ '(?:^|[^[:alnum:]_])(?:gh[pousr]_[[:alnum:]_]{30,255}|github_pat_[[:alnum:]_]{30,255}|glpat-[[:alnum:]_-]{20,255}|xox[baprs]-[[:alnum:]-]{10,255}|(?:AKIA|ASIA)[A-Z0-9]{16}|(?:trk|toa|tor|toc|tov|ocs|whsec)_[[:alnum:]_-]{43})(?![[:alnum:]_-])'
        THEN 'accessToken' END
    END,
    CASE WHEN strpos(content,':')>0 OR strpos(content,'=')>0 THEN
      CASE WHEN content ~* '(?:[[:alnum:]+.-]{2,24}://[^[:space:]@/:]+:[^[:space:]@/]+@|(?:^|[^[:alnum:]_])(?:password|passwd|secret|client[_ -]secret|api[_ -]?key|access[_ -]?token)[[:blank:]]*[:=][[:blank:]]*[''"]?[[:alnum:]!@#$%^&*._+/=-]{8,})'
        THEN 'embeddedCredential' END
    END
  ]::text[],NULL)
$$;

CREATE FUNCTION taskcup_dlp_personal_labels(content text) RETURNS text[]
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT array_remove(ARRAY[
    CASE WHEN position('@' in content)>0 THEN
      CASE WHEN content ~* '[[:alnum:]._%+-]+@[[:alnum:]-]+(?:\.[[:alnum:]-]+)*\.[[:alpha:]]{2,63}(?![[:alnum:]_-])' THEN 'emailAddress' END
    END,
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
  ]::text[],NULL) FROM (SELECT lower(content) AS folded) lowered
$$;

-- Decode a bounded number of base64 fragments once. Escaped output keeps ASCII markers intact.
CREATE FUNCTION taskcup_dlp_decoded(content text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT string_agg(encode(decode(CASE WHEN length(f)%4=1 THEN left(f,length(f)-1)
    ELSE f||repeat('=',(4-length(f)%4)%4) END,'base64'),'escape'),E'\n')
  FROM (
    SELECT translate(left(rtrim(m[1],'='),16384),'-_','+/') AS f
    FROM regexp_matches(content,'([A-Za-z0-9+/_-]{20,}={0,2})','g') m LIMIT 32
  ) fragments
$$;

CREATE OR REPLACE FUNCTION taskcup_dlp_classify(content text) RETURNS text[]
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT ARRAY(
    SELECT label FROM unnest(
      taskcup_dlp_secret_labels(n.value) || taskcup_dlp_personal_labels(n.value)
      || CASE WHEN strpos(n.value,E'\n')>0
        THEN taskcup_dlp_secret_labels(regexp_replace(n.value,'[[:blank:]]*[\r\n]+[[:blank:]]*','','g')) ELSE '{}'::text[] END
      || coalesce(taskcup_dlp_secret_labels(taskcup_dlp_decoded(n.value)),'{}'::text[])
    ) label GROUP BY label
    ORDER BY array_position(ARRAY['privateKey','accessToken','embeddedCredential','emailAddress','paymentCard','nationalId'],label)
  ) FROM (SELECT taskcup_dlp_normalize(content) AS value) n
$$;
