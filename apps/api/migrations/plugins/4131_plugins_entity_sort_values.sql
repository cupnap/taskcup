ALTER TABLE plugin_entity_indexes ADD COLUMN sort_values bytea[];

CREATE FUNCTION plugin_entity_index_ordering(app_id uuid, entity_key text, index_key text, vals text[])
RETURNS bytea[]
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  types text[];
  part bytea;
  output bytea[] := '{}';
  i integer;
  j integer;
BEGIN
  SELECT array_agg(e->'attributes'->>field.value ORDER BY field.position) INTO types
  FROM plugin_installations p
  CROSS JOIN LATERAL jsonb_array_elements(p.manifest->'entities') e
  CROSS JOIN LATERAL jsonb_array_elements(e->'indexes') idx
  CROSS JOIN LATERAL jsonb_array_elements_text(idx->'fields') WITH ORDINALITY AS field(value,position)
  WHERE p.id=app_id AND e->>'key'=entity_key AND idx->>'key'=index_key;
  IF cardinality(types) IS DISTINCT FROM cardinality(vals) THEN
    RETURN NULL;
  END IF;
  FOR i IN 1..cardinality(vals) LOOP
    CASE types[i]
      WHEN 'string' THEN part := convert_to(vals[i],'UTF8');
      WHEN 'boolean' THEN part := CASE WHEN vals[i]='true' THEN decode('01','hex') ELSE decode('00','hex') END;
      ELSE
        part := float8send(vals[i]::double precision);
        IF get_byte(part,0) >= 128 THEN
          FOR j IN 0..7 LOOP
            part := set_byte(part,j,get_byte(part,j) # 255);
          END LOOP;
        ELSE
          part := set_byte(part,0,get_byte(part,0) # 128);
        END IF;
    END CASE;
    output := array_append(output,part);
  END LOOP;
  RETURN output;
END;
$$;

-- Older application replicas only populate indexed_values.
CREATE FUNCTION plugin_entity_fill_sort_values() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.sort_values IS NULL THEN
    NEW.sort_values := plugin_entity_index_ordering(NEW.installation_id,NEW.entity,NEW.index_name,NEW.indexed_values);
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER plugin_entity_fill_sort_values BEFORE INSERT ON plugin_entity_indexes
FOR EACH ROW EXECUTE FUNCTION plugin_entity_fill_sort_values();
