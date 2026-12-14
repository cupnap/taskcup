CREATE TABLE permission_extension_actions (
  action text PRIMARY KEY,
  default_principals text[] NOT NULL
);

CREATE TABLE permission_extension_rules (
  scheme_id uuid NOT NULL REFERENCES permission_schemes ON DELETE CASCADE,
  action text NOT NULL REFERENCES permission_extension_actions,
  principals text[] NOT NULL,
  PRIMARY KEY (scheme_id,action)
);

CREATE VIEW project_permission_rules AS
SELECT scheme_id,action,principals FROM permission_rules
UNION ALL
SELECT scheme_id,action,principals FROM permission_extension_rules;

CREATE FUNCTION seed_permission_extension_rules() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO permission_extension_rules(scheme_id,action,principals)
  SELECT NEW.id,action,default_principals FROM permission_extension_actions;
  RETURN NEW;
END;
$$;

-- Old replicas still create schemes directly while both versions share the database.
CREATE TRIGGER seed_permission_extension_rules AFTER INSERT ON permission_schemes
FOR EACH ROW EXECUTE FUNCTION seed_permission_extension_rules();

CREATE FUNCTION remove_permission_extension_principal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE principal text := TG_ARGV[0] || ':' || OLD.id;
BEGIN
  WITH changed AS (
    UPDATE permission_extension_rules SET principals=array_remove(principals,principal)
    WHERE principal=ANY(principals) RETURNING scheme_id
  )
  UPDATE permission_schemes SET version=version+1 WHERE id IN (SELECT scheme_id FROM changed);
  RETURN OLD;
END;
$$;

CREATE TRIGGER remove_group_permission_extension AFTER DELETE ON permission_groups
FOR EACH ROW EXECUTE FUNCTION remove_permission_extension_principal('group');
CREATE TRIGGER remove_role_permission_extension AFTER DELETE ON permission_roles
FOR EACH ROW EXECUTE FUNCTION remove_permission_extension_principal('role');
