-- VS Code registers its stable and Insiders redirect pages together, and Claude Code returns to localhost.
-- Preserve an administrator's custom list.
ALTER TABLE mcp_settings ALTER COLUMN registration_origins SET DEFAULT ARRAY[
  'https://claude.ai','https://claude.com','https://chatgpt.com','https://cursor.com','https://www.cursor.com',
  'cursor://anysphere.cursor-mcp','cursor://cursor.mcp','https://vscode.dev','https://insiders.vscode.dev','https://code.visualstudio.com',
  'vscode://vscode.microsoft-authentication','vscode-insiders://vscode.microsoft-authentication',
  'http://127.0.0.1:*','http://[::1]:*','http://localhost:*'
];

UPDATE mcp_settings SET registration_origins=DEFAULT
WHERE registration_origins=ARRAY[
  'https://claude.ai','https://claude.com','https://chatgpt.com','https://cursor.com','https://www.cursor.com',
  'cursor://anysphere.cursor-mcp','cursor://cursor.mcp','https://vscode.dev','https://code.visualstudio.com',
  'vscode://vscode.microsoft-authentication','vscode-insiders://vscode.microsoft-authentication',
  'http://127.0.0.1:*','http://[::1]:*'
];
