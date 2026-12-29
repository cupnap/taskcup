-- A client that may administer projects can hold a consent narrowed to single project features.
CREATE OR REPLACE VIEW oauth_live_grants AS
  SELECT g.id,g.client_id,g.user_id,g.scopes,u.service_account,u.sysadmin,u.language,
    EXISTS(SELECT FROM policy_guests guest WHERE guest.user_id=u.id) AS guest
  FROM oauth_grants g JOIN oauth_clients c ON c.id=g.client_id JOIN users u ON u.id=g.user_id CROSS JOIN oauth_policy p
  WHERE g.revoked_at IS NULL AND oauth_client_allowed(c,p) AND u.active AND NOT u.anonymous_author
    AND u.deleted_at IS NULL AND directory_product_allowed(u)
    AND NOT EXISTS(SELECT FROM sso_signup_pending pending WHERE pending.user_id=u.id)
    AND CASE WHEN u.service_account THEN c.service_account_id=u.id AND NOT EXISTS(SELECT FROM plugin_installations i WHERE i.account_id=u.id)
      ELSE c.service_account_id IS NULL AND (c.distributed OR c.owner_id=u.id OR (c.owner_id IS NULL AND g.resource IS NOT NULL))
        AND sso_personal_tokens_allowed(u.id) END
    AND g.scopes <@ (c.scopes || CASE WHEN 'project:admin'=ANY(c.scopes) THEN ARRAY['project:releases','project:components',
      'project:boards','project:goals','project:forms','project:reports','project:fields'] ELSE '{}'::text[] END);
