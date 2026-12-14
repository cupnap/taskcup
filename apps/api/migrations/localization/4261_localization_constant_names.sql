-- Resolve aliases against the reference catalogue, independently of the reader's locale.
CREATE FUNCTION localization_constant_aliases(constant_kind text, original text, translations jsonb)
RETURNS text[] LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT ARRAY(
    SELECT original
    UNION SELECT label->>'name' FROM jsonb_each(translations) AS localized(locale,label)
    UNION SELECT label->>'name' FROM localization_stock_constants stock
      CROSS JOIN LATERAL jsonb_each(stock.translations) AS localized(locale,label)
      WHERE stock.kind=constant_kind AND stock.canonical_name=original
  )
$$;

CREATE FUNCTION localization_constant_matches(constant_kind text, original text, translations jsonb, requested text)
RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT lower(original)=lower(requested) OR EXISTS (
    SELECT FROM unnest(localization_constant_aliases(constant_kind,original,translations)) AS names(name)
    WHERE lower(name)=lower(requested)
  )
$$;

-- A rename removes inherited names while retaining explicit localized overrides and descriptions.
CREATE FUNCTION localization_rename_names(translations jsonb, stock jsonb, replacement text)
RETURNS jsonb LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT coalesce(jsonb_object_agg(locale, CASE WHEN stock->locale->>'name'=label->>'name'
    THEN jsonb_set(label,'{name}',to_jsonb(replacement)) ELSE label END)
    FILTER (WHERE stock->locale->>'name' IS DISTINCT FROM label->>'name' OR label ? 'description'), '{}'::jsonb)
  FROM jsonb_each(translations) AS localized(locale,label)
$$;
