function propertyName(property) {
  if (property.type !== 'Property') return undefined;
  const {key} = property;
  if (key.type === 'Identifier' && !property.computed) return key.name;
  if (key.type === 'Literal') return key.value;
}

const isRussian = node => node?.type === 'Literal' && node.value === 'ru';
const sameSource = (context, first, second) =>
  context.sourceCode.getText(first) === context.sourceCode.getText(second);

function memberName(node) {
  if (node.type !== 'MemberExpression') return undefined;
  return node.computed ? node.property.value : node.property.name;
}

function testsRussian(node) {
  if (node.type === 'LogicalExpression') return testsRussian(node.left) || testsRussian(node.right);
  return node.type === 'BinaryExpression' && ['==', '===', '!=', '!=='].includes(node.operator) &&
    (isRussian(node.left) || isRussian(node.right));
}

export const bilingualDictionary = {
  meta: {type: 'problem', schema: [], messages: {
    messages: 'Use English as the fallback and support every application language through a translation lookup.',
  }},
  create(context) {
    const report = node => context.report({node, messageId: 'messages'});
    return {
      ObjectExpression(node) {
        if (node.properties.length !== 2) return;
        const keys = new Set(node.properties.map(propertyName));
        if (keys.has('ru') && keys.has('en')) report(node);
      },
      'LogicalExpression[operator=/^(\\?\\?|\\|\\|)$/]'(node) {
        if (isRussian(node.right)) report(node);
      },
      AssignmentPattern(node) {
        if (isRussian(node.right)) report(node);
      },
      VariableDeclarator(node) {
        if (node.id.type === 'Identifier' && /(?:language|locale|fallback)$/i.test(node.id.name) &&
            isRussian(node.init)) report(node);
      },
      ConditionalExpression(node) {
        const {test, consequent, alternate} = node;
        if (testsRussian(test) || isRussian(alternate) || isRussian(consequent) ||
            (memberName(consequent) === 'ru' && memberName(alternate) === 'en' ||
             memberName(consequent) === 'en' && memberName(alternate) === 'ru') &&
            sameSource(context, consequent.object, alternate.object)) report(node);
      },
      'CallExpression[callee.type="Identifier"][callee.name=/^bilingual(?:Locale|Text)$/]'(node) {
        report(node);
      },
    };
  },
};
