CREATE FUNCTION notify_site_export_maintenance() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('taskcup_site_maintenance', CASE WHEN NEW.enabled THEN '1' ELSE '0' END);
  RETURN NEW;
END
$$;

CREATE TRIGGER site_export_maintenance_notify
AFTER UPDATE OF enabled ON site_export_maintenance
FOR EACH ROW WHEN (OLD.enabled IS DISTINCT FROM NEW.enabled)
EXECUTE FUNCTION notify_site_export_maintenance();
