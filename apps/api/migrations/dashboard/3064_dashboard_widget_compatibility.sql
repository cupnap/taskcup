ALTER TABLE dashboards ADD COLUMN widget_extensions jsonb NOT NULL DEFAULT '{}';

-- The previous server needs a widget kind it can execute, even for an
-- individual gadget request. A key is mandatory, so this table returns no rows.
CREATE FUNCTION dashboard_legacy_widget(widget jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT CASE WHEN widget->>'kind' IN ('results', 'distribution', 'createdResolved', 'matrix', 'assigned', 'activity', 'externalPage')
    THEN widget ELSE jsonb_build_object('id', widget->'id', 'column', widget->'column', 'kind', 'results',
      'fields', jsonb_build_array('key'), 'source', jsonb_build_object('kind', 'tql', 'q', 'key IS EMPTY'))
  END
$$;

CREATE FUNCTION dashboard_read_widgets(layout jsonb, extensions jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT CASE WHEN extensions = '{}' THEN layout ELSE (
    SELECT coalesce(jsonb_agg(
      CASE WHEN item = dashboard_legacy_widget(definition) THEN definition ELSE item END ORDER BY position
    ), '[]')
    FROM jsonb_array_elements(layout) WITH ORDINALITY AS widget(item, position)
    CROSS JOIN LATERAL (VALUES ((extensions->(item->>'id')) || jsonb_build_object('column', item->'column'))) source(definition)
  ) END
$$;

CREATE FUNCTION dashboard_save_widgets() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- The old server writes only the legacy layout. Keep the extension when its
  -- placeholder still exists and use the position in the submitted layout.
  WITH definitions AS (
    SELECT widget, position, dashboard_legacy_widget(widget) AS legacy
    FROM jsonb_array_elements(dashboard_read_widgets(NEW.widgets, NEW.widget_extensions)) WITH ORDINALITY AS layout(widget, position)
  )
  SELECT coalesce(jsonb_agg(legacy ORDER BY position), '[]'),
    coalesce(jsonb_object_agg(widget->>'id', widget) FILTER (WHERE legacy <> widget), '{}')
    INTO NEW.widgets, NEW.widget_extensions FROM definitions;
  RETURN NEW;
END
$$;

CREATE TRIGGER dashboard_widget_compatibility BEFORE INSERT OR UPDATE OF widgets ON dashboards
  FOR EACH ROW EXECUTE FUNCTION dashboard_save_widgets();

-- Normalize layouts from installations that already ran the original 3050.
UPDATE dashboards d SET widgets = d.widgets WHERE EXISTS (
  SELECT FROM jsonb_array_elements(d.widgets) item WHERE dashboard_legacy_widget(item) <> item
);

-- Initialize the system gadget on fresh installations. An administrator's
-- explicitly cleared layout has a higher version and stays empty.
UPDATE dashboards SET widgets = '[{"id":"449dc88a-1521-447d-b04c-66fd635f86da","kind":"introduction","column":0}]'
WHERE id = 'd54833de-11c5-4016-a02e-ff7424ebd266' AND version = 1 AND widgets = '[]';
