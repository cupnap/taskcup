-- Preserve an administrator's custom origin list, including an explicitly trusted localhost.
ALTER TABLE mcp_settings ALTER COLUMN registration_origins SET DEFAULT ARRAY[
  'https://claude.ai','https://claude.com','https://chatgpt.com','https://cursor.com','https://www.cursor.com',
  'cursor://anysphere.cursor-mcp','cursor://cursor.mcp','https://vscode.dev','https://code.visualstudio.com',
  'vscode://vscode.microsoft-authentication','vscode-insiders://vscode.microsoft-authentication',
  'http://127.0.0.1:*','http://[::1]:*'
];

WITH upgraded AS (
  UPDATE mcp_settings SET registration_origins=DEFAULT
  WHERE registration_origins=ARRAY[
  'https://claude.ai','https://claude.com','https://chatgpt.com','https://cursor.com','https://www.cursor.com',
  'cursor://anysphere.cursor-mcp','cursor://cursor.mcp','https://vscode.dev','https://code.visualstudio.com',
  'vscode://vscode.microsoft-authentication','vscode-insiders://vscode.microsoft-authentication',
  'http://127.0.0.1:*','http://localhost:*'
] RETURNING singleton
)
UPDATE oauth_grants g SET revoked_at=statement_timestamp() FROM oauth_clients c
WHERE EXISTS (SELECT FROM upgraded) AND g.client_id=c.id AND g.revoked_at IS NULL
  AND c.owner_id IS NULL AND NOT c.approved AND 'localhost'=ANY(c.domains);
