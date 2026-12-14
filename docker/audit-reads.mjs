// Quotas, limits and other security decisions keep their own counters. The audit
// journal can be filtered by administrators, so only the audit module reads it.
const read = /\b(delete\s+from|from|join|using)\s+(?:only\s+)?(?:(?:\w+|"[^"]+")\s*\.\s*)?"?audit_entries\b/gi;

export const auditReads = {
  meta: {type: 'problem', schema: [], messages: {
    read: 'Read audit_entries only through the audit module; keep security decisions on their own counters.',
  }},
  create(context) {
    function inspect(node, value) {
      if (typeof value !== 'string') return;
      for (const [, clause] of value.replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, ' ').matchAll(read)) {
        if (!/^delete/i.test(clause)) {
          context.report({node, messageId: 'read'});
          return;
        }
      }
    }
    return {
      Literal(node) { inspect(node, node.value); },
      TemplateLiteral(node) { inspect(node, node.quasis.map(quasi => quasi.value.cooked).join(' ')); },
    };
  },
};
