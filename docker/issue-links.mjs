const manualIssuePath = /^\/(?:api\/)?(?:issues|browse)\//;
const collectionEndpoints = new Set(['/issues/search', '/issues/captcha']);

function usesApiPath(node) {
  switch (node?.type) {
    case 'CallExpression': return node.callee.type === 'Identifier' && node.callee.name === 'issuePath';
    case 'BinaryExpression':
    case 'LogicalExpression': return usesApiPath(node.left) || usesApiPath(node.right);
    case 'ConditionalExpression': return usesApiPath(node.consequent) || usesApiPath(node.alternate);
    case 'TemplateLiteral': return node.expressions.some(usesApiPath);
    default: return false;
  }
}

export const issueLinks = {
  meta: {type: 'problem', schema: [], messages: {
    manual: 'Use issuePage for the browser link and issuePath for an individual issue API request.',
    page: 'Use issuePage for links to the issue page.',
  }},
  create(context) {
    function inspect(node, value) {
      if (typeof value === 'string' && manualIssuePath.test(value) && !collectionEndpoints.has(value))
        context.report({node, messageId: 'manual'});
    }
    return {
      Literal(node) { inspect(node, node.value); },
      TemplateLiteral(node) { inspect(node, node.quasis[0].value.cooked); },
      JSXAttribute(node) {
        if (['to', 'href'].includes(node.name.name) && node.value?.type === 'JSXExpressionContainer' &&
          usesApiPath(node.value.expression)) context.report({node, messageId: 'page'});
      },
    };
  },
};
