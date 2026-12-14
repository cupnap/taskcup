import ts from 'typescript';

const visibleAttributes = new Set([
  'title', 'placeholder', 'alt', 'label', 'aria-label', 'aria-description', 'aria-valuetext',
  'aria-placeholder', 'aria-roledescription', 'aria-braillelabel', 'aria-brailleroledescription',
]);
const inputButtons = new Set(['button', 'submit', 'reset']);
const conversions = new Set(['toString','toFixed','toPrecision','toExponential','toLocaleString','toISOString','toJSON','toDateString','toTimeString','toUTCString','toLocaleDateString','toLocaleTimeString']);

function showsText(attribute) {
  if (visibleAttributes.has(attribute.name.name)) return true;
  if (attribute.name.name !== 'value' || attribute.parent.name.name !== 'input') return false;
  return attribute.parent.attributes.some(item => item.type === 'JSXAttribute' &&
    item.name.name === 'type' && inputButtons.has(item.value?.value));
}

export const displayValues = {
  meta: {type:'problem', schema:[], messages:{
    text:'Use a translation key for visible text.',
    format:'Format numbers and dates using the locale formatters.',
  }},
  create(context) {
    const services = context.sourceCode.parserServices;
    const checker = services.program.getTypeChecker();
    const report = (node,messageId) => context.report({node,messageId});
    function needsFormat(node) {
      const type = checker.getTypeAtLocation(services.esTreeNodeToTSNodeMap.get(node));
      // A children slot forwards pre-rendered content, including React's broad ReactNode union.
      if (type.aliasSymbol?.getName() === 'ReactNode') return false;
      const variants = type.isUnion() ? type.types : [type];
      return variants.some(value =>
        Boolean(value.flags & (ts.TypeFlags.NumberLike | ts.TypeFlags.BigIntLike)) ||
        value.getSymbol()?.getName() === 'Date'
      );
    }
    function inspect(node) {
      if (node.type === 'JSXEmptyExpression') return;
      if (node.type === 'Literal' && typeof node.value === 'string') {
        if (node.value.trim()) report(node,'text');
      } else if (node.type === 'TemplateLiteral') {
        if (node.quasis.some(part => part.value.raw.trim())) report(node,'text');
        node.expressions.forEach(inspect);
      } else if (node.type === 'ArrayExpression') {
        node.elements.forEach(element => {
          if (element && element.type !== 'SpreadElement') inspect(element);
        });
      } else if (['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression'].includes(node.type)) {
        inspect(node.expression);
      } else if (node.type === 'ConditionalExpression') {
        inspect(node.consequent);
        inspect(node.alternate);
      } else if (node.type === 'LogicalExpression') {
        if (node.operator !== '&&' || needsFormat(node.left)) inspect(node.left);
        inspect(node.right);
      } else if (node.type === 'BinaryExpression' && node.operator === '+') {
        inspect(node.left);
        inspect(node.right);
      } else if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' &&
                 conversions.has(node.callee.property.name) && needsFormat(node.callee.object)) {
        report(node,'format');
      } else if (node.type === 'CallExpression' && node.callee.name === 'String' &&
                 node.arguments.length === 1 && needsFormat(node.arguments[0])) {
        report(node,'format');
      } else if (needsFormat(node)) {
        report(node,'format');
      }
    }
    return {
      JSXText(node) { if (node.value.trim()) report(node,'text'); },
      JSXAttribute(node) {
        if (showsText(node) && node.value?.type === 'Literal') inspect(node.value);
      },
      JSXExpressionContainer(node) {
        if (node.parent.type !== 'JSXAttribute' || showsText(node.parent)) {
          inspect(node.expression);
        }
      },
    };
  },
};
