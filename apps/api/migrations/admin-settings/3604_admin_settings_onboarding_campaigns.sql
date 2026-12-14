CREATE TABLE admin_onboarding_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  draft jsonb NOT NULL,
  published_revision integer
);
CREATE TABLE admin_onboarding_revisions (
  campaign_id uuid NOT NULL REFERENCES admin_onboarding_campaigns ON DELETE CASCADE,
  revision integer NOT NULL CHECK (revision > 0),
  content jsonb NOT NULL,
  PRIMARY KEY (campaign_id,revision)
);
ALTER TABLE admin_onboarding_campaigns ADD FOREIGN KEY (id,published_revision)
  REFERENCES admin_onboarding_revisions(campaign_id,revision) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE admin_onboarding_progress (
  user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  campaign_id uuid NOT NULL,
  revision integer NOT NULL,
  started_at timestamptz,
  completed_at timestamptz,
  skipped_at timestamptz,
  CHECK (num_nonnulls(completed_at,skipped_at)<=1),
  CHECK (started_at IS NOT NULL OR num_nonnulls(completed_at,skipped_at)=0),
  FOREIGN KEY (campaign_id,revision) REFERENCES admin_onboarding_revisions ON DELETE CASCADE
);
CREATE INDEX admin_onboarding_progress_campaign ON admin_onboarding_progress(campaign_id,revision);
CREATE INDEX admin_onboarding_campaigns_published ON admin_onboarding_campaigns(id) WHERE published_revision IS NOT NULL;

CREATE TABLE admin_onboarding_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES admin_onboarding_campaigns ON DELETE CASCADE,
  name text NOT NULL,
  content_type text NOT NULL CHECK (content_type IN ('image/png','image/jpeg','image/webp','video/mp4','video/webm')),
  bytes bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 16777216),
  size integer GENERATED ALWAYS AS (octet_length(bytes)) STORED
);
CREATE INDEX admin_onboarding_assets_campaign ON admin_onboarding_assets(campaign_id,id);

-- Use the same subject resolution as project grants, including roles
-- granted through groups and any guest restrictions.
CREATE FUNCTION admin_onboarding_matches(person uuid, audience jsonb) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT CASE audience->>'kind'
    WHEN 'everyone' THEN true
    WHEN 'group' THEN permission_subjects(person,NULL,false) && ARRAY(
      SELECT 'group:' || value FROM jsonb_array_elements_text(audience->'ids')
    )
    WHEN 'role' THEN EXISTS (
      SELECT FROM projects p WHERE NOT p.archived AND permission_subjects(person,p.id,false) && ARRAY(
        SELECT 'role:' || value FROM jsonb_array_elements_text(audience->'ids')
      )
    )
    ELSE false END
$$;

CREATE OR REPLACE FUNCTION admin_site_on_first_login() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.last_login_at IS NULL AND NEW.last_login_at IS NOT NULL AND NEW.site_onboarding_seen=0
    AND NEW.active AND NOT NEW.service_account AND NOT NEW.anonymous_author THEN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('admin-onboarding-publication',0));
    INSERT INTO admin_onboarding_progress(user_id,campaign_id,revision)
      SELECT NEW.id,c.id,r.revision
        FROM admin_onboarding_campaigns c
        JOIN admin_onboarding_revisions r ON r.campaign_id=c.id AND r.revision=c.published_revision
        WHERE admin_onboarding_matches(NEW.id,r.content->'audience')
        ORDER BY CASE r.content->'audience'->>'kind' WHEN 'group' THEN 1 WHEN 'role' THEN 2 ELSE 3 END,c.id
        LIMIT 1 FOR SHARE OF c
      ON CONFLICT (user_id) DO NOTHING;
    IF FOUND OR admin_site_setting('onboarding')='null'::jsonb THEN
      NEW.site_onboarding_seen := NULL;
    END IF;
  END IF;
  RETURN NEW;
END
$$;
