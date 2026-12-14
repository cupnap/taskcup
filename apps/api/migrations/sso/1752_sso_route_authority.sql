ALTER TABLE sso_providers ADD COLUMN domain_only boolean NOT NULL DEFAULT false;
UPDATE sso_providers p SET domain_only=true WHERE EXISTS (SELECT FROM sso_domains d WHERE d.provider_id=p.id);

CREATE FUNCTION sso_route_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP<>'DELETE' AND NEW.provider_id IS NOT NULL THEN
    UPDATE sso_providers SET domain_only=true WHERE id=NEW.provider_id AND NOT domain_only;
  END IF;
  IF TG_OP<>'INSERT' AND OLD.provider_id IS NOT NULL AND
    (TG_OP='DELETE' OR NEW.provider_id IS DISTINCT FROM OLD.provider_id) THEN
    DELETE FROM sessions s USING users u WHERE s.user_id=u.id AND s.sso_provider_id=OLD.provider_id AND split_part(u.email,'@',2)=OLD.name;
    DELETE FROM mfa_factor_challenges c USING users u WHERE c.user_id=u.id AND c.sso_provider_id=OLD.provider_id AND split_part(u.email,'@',2)=OLD.name;
    DELETE FROM sso_identities i USING users u WHERE i.user_id=u.id AND i.provider_id=OLD.provider_id AND split_part(u.email,'@',2)=OLD.name;
    DELETE FROM permission_group_members m USING sso_synced_members s, users u
      WHERE m.user_id=s.user_id AND m.group_id=s.group_id AND u.id=s.user_id AND s.provider_id=OLD.provider_id AND split_part(u.email,'@',2)=OLD.name;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER sso_route_change AFTER INSERT OR UPDATE OF provider_id OR DELETE ON sso_domains
  FOR EACH ROW EXECUTE FUNCTION sso_route_changed();

CREATE FUNCTION sso_provider_allowed(provider uuid,address text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT FROM sso_providers p LEFT JOIN sso_domains d
      ON d.name=split_part(address,'@',2) AND d.verified_at IS NOT NULL
    WHERE p.id=provider AND p.enabled
      AND (d.provider_id=p.id OR (NOT p.domain_only AND d.provider_id IS NULL))
  )
$$;
