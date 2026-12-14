ALTER TABLE mcp_settings ADD COLUMN registration_origins text[] NOT NULL DEFAULT ARRAY[
  'https://claude.ai','https://claude.com','https://chatgpt.com','https://cursor.com','https://www.cursor.com',
  'cursor://anysphere.cursor-mcp','cursor://cursor.mcp','https://vscode.dev','https://code.visualstudio.com',
  'vscode://vscode.microsoft-authentication','vscode-insiders://vscode.microsoft-authentication',
  'http://127.0.0.1:*','http://localhost:*'
];

-- An anonymously registered MCP client belongs to no account. The grant belongs to
-- the person who completes consent, and its audience is checked by the OAuth server.
ALTER TABLE oauth_clients ALTER COLUMN owner_id DROP NOT NULL,
  DROP CONSTRAINT oauth_dcr_distribution,
  ADD CONSTRAINT oauth_client_registration CHECK (
    CASE WHEN owner_id IS NULL THEN dynamic_registration AND NOT distributed AND service_account_id IS NULL
      ELSE NOT dynamic_registration OR approved=distributed END
  );
CREATE OR REPLACE VIEW oauth_live_grants AS
  SELECT g.id,g.client_id,g.user_id,g.scopes,u.service_account,u.sysadmin,u.language,
    EXISTS(SELECT FROM policy_guests guest WHERE guest.user_id=u.id) AS guest
  FROM oauth_grants g JOIN oauth_clients c ON c.id=g.client_id JOIN users u ON u.id=g.user_id CROSS JOIN oauth_policy p
  WHERE g.revoked_at IS NULL AND oauth_client_allowed(c,p) AND u.active AND NOT u.anonymous_author
    AND NOT EXISTS(SELECT FROM sso_signup_pending pending WHERE pending.user_id=u.id)
    AND CASE WHEN u.service_account THEN c.service_account_id=u.id AND NOT EXISTS(SELECT FROM plugin_installations i WHERE i.account_id=u.id)
      ELSE c.service_account_id IS NULL AND (c.distributed OR c.owner_id=u.id OR (c.owner_id IS NULL AND g.resource IS NOT NULL))
        AND sso_personal_tokens_allowed(u.id) END
    AND g.scopes <@ c.scopes;

CREATE INDEX mcp_sessions_credential_expiry ON mcp_sessions(owner_id,credential,expires_at,id);
