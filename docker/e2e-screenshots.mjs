export const e2eScreenshots = {
  meta: {type: 'problem', schema: [], messages: {helper: 'Use the shared e2e screenshot helper.'}},
  create(context) {
    return {
      MemberExpression(node) {
        const name = node.computed ? node.property.value : node.property.name;
        if (name === 'screenshot') context.report({node, messageId: 'helper'});
      },
    };
  },
};
