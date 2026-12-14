CREATE FUNCTION taskcup_audit_area(action text, route text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN action ~ '^(audit|security-detect|auth|mfa|policies|sso)\.' OR route LIKE '/auth/%'
      OR route LIKE '/admin/security/%' THEN 'security'
    WHEN action ~ '^(permissions|permission-directory|permission-levels)\.' OR action='project.members.manage' THEN 'permissions'
    WHEN action ~ '^(account|identity|directory-sync)\.' OR action='admin.users.manage' THEN 'users'
    WHEN action ~ '^(oauth|plugins?|tokens?|service-accounts?|webhooks?|mail|vcs|chat|mcp)\.' THEN 'apps'
    WHEN action ~ '^(customfields|screens|issue-config|components|releases)\.' THEN 'fields'
    WHEN action ~ '^(workflow|automation)\.' THEN 'workflows'
    WHEN action ~ '^(issue|issue-ops|comment|worklog|board|sprint|query)\.' THEN 'content'
    ELSE 'system'
  END
$$;

CREATE TABLE audit_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  coverage jsonb NOT NULL DEFAULT '{"security":"advanced","users":"advanced","permissions":"advanced","apps":"advanced","fields":"advanced","workflows":"advanced","content":"advanced","system":"advanced"}',
  stream_enabled boolean NOT NULL DEFAULT false
);
INSERT INTO audit_settings DEFAULT VALUES;

ALTER TABLE audit_entries
  DROP CONSTRAINT audit_entries_outcome_check,
  ADD CONSTRAINT audit_entries_outcome_check CHECK (outcome IN ('success','failure')) NOT VALID,
  ADD COLUMN coverage_level text NOT NULL DEFAULT 'base',
  ADD CONSTRAINT audit_entries_coverage_level_check CHECK (coverage_level IN ('base','advanced','full')) NOT VALID;

CREATE FUNCTION taskcup_audit_covered() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  levels constant text[] := ARRAY['off','base','advanced','full'];
  configured text;
  stream boolean;
  area text := taskcup_audit_area(NEW.action,NEW.route);
BEGIN
  SELECT coverage->>area,stream_enabled INTO configured,stream FROM audit_settings WHERE singleton;
  IF array_position(levels,coalesce(configured,'advanced')) < array_position(levels,NEW.coverage_level)
      AND NEW.action <> 'audit.manage' THEN
    RETURN NULL;
  END IF;
  IF stream THEN
    INSERT INTO outbox_events(type,payload) VALUES('audit.entry.recorded',
      jsonb_build_object('id',NEW.id,'area',area,'action',NEW.action,'outcome',NEW.outcome));
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER audit_coverage BEFORE INSERT ON audit_entries
FOR EACH ROW EXECUTE FUNCTION taskcup_audit_covered();
