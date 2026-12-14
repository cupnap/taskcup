-- Retired projects continue to confine their guests to the old identity. A
-- permanent deletion must not promote a guest to an unrestricted site user.
ALTER TABLE policy_guests DROP CONSTRAINT policy_guests_project_id_fkey;
CREATE FUNCTION validate_guest_project() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM id FROM projects WHERE id=NEW.project_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE foreign_key_violation USING CONSTRAINT='policy_guests_project_id_fkey';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER policy_guests_project_reference BEFORE INSERT OR UPDATE OF project_id ON policy_guests
  FOR EACH ROW EXECUTE FUNCTION validate_guest_project();

CREATE OR REPLACE FUNCTION permission_subjects(person uuid, project uuid, system_admin boolean) RETURNS text[]
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN p.trashed_at IS NOT NULL THEN '{}'::text[]
    WHEN p.management='team' THEN array_remove(array_remove(base.tokens,'authenticated'),'anyone') ||
      CASE WHEN p.access_mode<>'private'
        AND 'authenticated'=ANY(base.tokens)
        AND NOT EXISTS (SELECT FROM unnest(base.tokens) subject WHERE subject LIKE 'role:%')
        AND EXISTS (SELECT FROM users u WHERE u.id=person AND NOT u.service_account)
      THEN ARRAY[CASE p.access_mode WHEN 'open' THEN 'role:member' ELSE 'role:viewer' END]
      ELSE '{}'::text[] END
    ELSE base.tokens END
    FROM (SELECT base_project_permission_subjects(person,project,system_admin) AS tokens OFFSET 0) base
    LEFT JOIN projects p ON p.id=project
$$;
