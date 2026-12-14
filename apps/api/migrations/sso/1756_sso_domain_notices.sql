-- Each domain has at most one current membership change and one current DNS warning.
-- Replacing a revision invalidates pending mail from the previous change.
CREATE TABLE sso_domain_notices (
  domain text NOT NULL,
  lane text NOT NULL CHECK (lane IN ('ownership','verification')),
  kind text NOT NULL CHECK (kind IN ('claimed','released','grace')),
  domain_id uuid NOT NULL,
  revision uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  changed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expires_at timestamptz,
  after_user uuid,
  pending boolean NOT NULL DEFAULT true,
  PRIMARY KEY(domain,lane)
);
CREATE INDEX sso_domain_notices_pending ON sso_domain_notices(domain_id) WHERE pending;
CREATE INDEX sso_notice_recipients ON users(split_part(email,'@',2),id) WHERE active AND NOT service_account;

CREATE FUNCTION sso_domain_notice_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  was_managed boolean := TG_OP<>'INSERT' AND OLD.claimed AND OLD.verified_at IS NOT NULL;
  managed boolean := TG_OP<>'DELETE' AND NEW.claimed AND NEW.verified_at IS NOT NULL;
  label text := coalesce(NEW.name,OLD.name);
  subject uuid := coalesce(NEW.id,OLD.id);
BEGIN
  IF was_managed IS DISTINCT FROM managed THEN
    INSERT INTO sso_domain_notices(domain,lane,domain_id,kind)
    VALUES(label,'ownership',subject,CASE WHEN managed THEN 'claimed' ELSE 'released' END)
    ON CONFLICT(domain,lane) DO UPDATE SET revision=excluded.revision,kind=excluded.kind,domain_id=excluded.domain_id,
      changed_at=excluded.changed_at,pending=true,after_user=NULL;
  END IF;
  IF TG_OP='DELETE' OR NEW.verification_expires_at IS NULL THEN
    IF OLD.verification_expires_at IS NOT NULL THEN
      DELETE FROM sso_domain_notices WHERE domain=label AND lane='verification';
    END IF;
  ELSIF TG_OP='INSERT' OR OLD.verification_expires_at IS DISTINCT FROM NEW.verification_expires_at THEN
    INSERT INTO sso_domain_notices(domain,lane,domain_id,kind,expires_at)
    VALUES(label,'verification',subject,'grace',NEW.verification_expires_at)
    ON CONFLICT(domain,lane) DO UPDATE SET revision=excluded.revision,domain_id=excluded.domain_id,
      changed_at=excluded.changed_at,expires_at=excluded.expires_at,pending=true,after_user=NULL;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER sso_domain_notice_changed AFTER INSERT OR UPDATE OF claimed,verified_at,verification_expires_at OR DELETE
  ON sso_domains FOR EACH ROW EXECUTE FUNCTION sso_domain_notice_changed();

ALTER TABLE mail_delivery ADD COLUMN sso_notice_id uuid,
  DROP CONSTRAINT mail_delivery_security_kind_check,
  ADD CONSTRAINT mail_delivery_security_kind_check CHECK (security_kind IN (
    'password-reset','token-verification','new-device','password-changed','token-created','factor-changed','factor-reset',
    'sso-claimed','sso-released','sso-grace'
  )) NOT VALID,
  ADD CONSTRAINT sso_mail_shape CHECK ((sso_notice_id IS NOT NULL)=coalesce(security_kind LIKE 'sso-%',false)) NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name) VALUES
  ('schema.mail_delivery.security_kind','mail_delivery','mail_delivery_security_kind_check'),
  ('schema.mail_delivery.sso_shape','mail_delivery','sso_mail_shape');
