CREATE TABLE admin_site_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  onboarding_version integer NOT NULL DEFAULT 0,
  settings jsonb NOT NULL
);

INSERT INTO admin_site_settings(settings) VALUES ('{
  "name":"Taskcup",
  "baseUrl":null,
  "language":"ru",
  "timeZone":"UTC",
  "banner":null,
  "appearance":{"accent":null,"logo":null,"favicon":null},
  "features":{"voting":true,"watching":true,"unassigned":true,"subtasks":true,"links":true,"attachments":true},
  "defaults":{"emailFormat":"html","notifyOwnChanges":false,"shareByDefault":false},
  "advanced":{"projectKeyFormat":"letters-and-digits","projectKeyMaxLength":10,"attachmentMaxMiB":null},
  "onboarding":null
}');

CREATE FUNCTION admin_site_setting(text) RETURNS jsonb
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT settings->$1 FROM admin_site_settings WHERE singleton
$$;

CREATE FUNCTION admin_site_setting_text(text) RETURNS text
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT settings->>$1 FROM admin_site_settings WHERE singleton
$$;

ALTER TABLE users ALTER COLUMN language SET DEFAULT admin_site_setting_text('language');
ALTER TABLE users ADD COLUMN site_onboarding_seen integer CHECK (site_onboarding_seen >= 0);
ALTER TABLE users ALTER COLUMN site_onboarding_seen SET DEFAULT 0;
