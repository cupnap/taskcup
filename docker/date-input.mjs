import ts from 'typescript';

const nativeTypes = new Set(['date', 'datetime-local', 'time']);
const isNative = value => typeof value === 'string' && nativeTypes.has(value.toLowerCase());

export const dateInput = {
  meta: {type: 'problem', schema: [], messages: {
    shared: 'Use the shared DateInput for localized date and time fields.',
  }},
  create(context) {
    const services = context.sourceCode.parserServices;
    const checker = services?.program?.getTypeChecker();

    function nativeType(node) {
      if (!node) return false;
      if (node.type === 'Literal') return isNative(node.value);
      if (node.type === 'TemplateLiteral' && !node.expressions.length) return isNative(node.quasis[0].value.cooked);
      if (node.type === 'ConditionalExpression') return nativeType(node.consequent) || nativeType(node.alternate);
      if (!checker) return true;
      return mayUseNativeType(checker.getTypeAtLocation(services.esTreeNodeToTSNodeMap.get(node)));
    }

    function mayUseNativeType(type) {
      if (type.isUnion()) return type.types.some(mayUseNativeType);
      if (type.isStringLiteral()) return isNative(type.value);
      if (type.flags & ts.TypeFlags.TypeParameter) {
        const constraint = checker.getBaseConstraintOfType(type);
        return !constraint || mayUseNativeType(constraint);
      }
      // A broad string may evaluate to a native date type at runtime.
      return !!(type.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.Any | ts.TypeFlags.Unknown));
    }

    return {
      JSXAttribute(node) {
        if (node.name.name !== 'type' || !['input', 'Input'].includes(node.parent.name.name)) return;
        const value = node.value?.type === 'JSXExpressionContainer' ? node.value.expression : node.value;
        if (nativeType(value)) context.report({node, messageId: 'shared'});
      },
    };
  },
};
