// A label list that a provider shortens on its own loses labels silently, and one it passes as is can exceed the limits
// of an issue and lose the whole record. sourceLabels does both checks and names what did not fit.
const name = property => property.type==='Property' && !property.computed && (property.key.name??property.key.value);

export const sourceLabels = {
  meta:{type:'problem',schema:[],messages:{direct:'Spread sourceLabels(names) from source-labels into the issue instead of writing labels directly.'}},
  create(context) {
    return {
      ObjectExpression(node) {
        const issue = node.properties.some(property => name(property)==='availability' && property.value.value==='available');
        const labels = node.properties.find(property => name(property)==='labels');
        if (!issue || !labels || labels.value.type==='ArrayExpression' && !labels.value.elements.length) return;
        context.report({node:labels,messageId:'direct'});
      },
    };
  },
};
