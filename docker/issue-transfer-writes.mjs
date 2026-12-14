// core/issue-transfer.ts owns transfer savepoints, lock timeouts and retry backoff.
const owner = 'core/issue-transfer.ts';
// Request-level transaction settings and directory import savepoints predate the
// transfer queue. Keep the exception tied to the existing statement and file.
const existing = new Map([
  ['core/safe-regex.ts', /\bworkflow_regex\b/],
  ['directory-sync/snapshot.ts', /\b(?:directory_user_page|directory_resource|directory_memberships)\b/],
  ['sso/federation.ts', /\bsso_withdraw_group\b/],
  ['sso/signup.ts', /\bsignup_cleanup\b/],
]);

export const issueTransferWrites = {
  meta: {type:'problem',schema:[],messages:{
    worker:'Use the core issue-transfer worker for savepoints, transfer lock timeouts and SQL retry backoff.',
  }},
  create(context) {
    const path = context.filename.replaceAll('\\','/');
    const filename = path.includes('/modules/') ? path.split('/modules/').at(-1) : path.split('/src/').at(-1);
    if (filename === owner) return {};
    const allowed = existing.get(filename);
    function inspect(node,value) {
      if (typeof value !== 'string') return;
      const sql = value.replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g,' ');
      if (/\bsavepoint\b/i.test(sql) && !allowed?.test(sql) ||
          /\b(?:set\s+local\s+lock_timeout|set_config\s*\(\s*['"]lock_timeout|power\s*\(\s*2\s*,\s*(?:\w+\.)?attempts\s*\))/i.test(sql))
        context.report({node,messageId:'worker'});
    }
    return {
      Literal(node) { inspect(node,node.value); },
      TemplateLiteral(node) { inspect(node,node.quasis.map(quasi => quasi.value.cooked).join('${}')); },
    };
  },
};
