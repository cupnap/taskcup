const regexFunction = /^regexp_(?:like|match(?:es)?|replace|count|instr|substr|split_to_(?:table|array))$/i;
const regexOperator = /^!?~\*?$/;
const tokens = /--[^\n]*|\/\*[\s\S]*?\*\/|(?:E)?'(?:''|[^'])*'|"(?:""|[^"])*"|\$\d+|[a-z_][a-z_0-9]*|!?~\*?|[^\s]/gi;

function secondArgument(sql, open) {
  let depth = 1;
  for (let index = open + 1; index < sql.length; index++) {
    if (sql[index] === '(' || sql[index] === '[') depth++;
    else if (sql[index] === ')' || sql[index] === ']') depth--;
    if (depth === 0) return -1;
    if (sql[index] === ',' && depth === 1) return index + 1;
  }
  return -1;
}

function isDynamicPattern(sql, offset) {
  while (sql[offset] === '(') offset++;
  const operand = sql[offset];
  return !!operand && (!/^(?:E)?'/i.test(operand) || (sql[offset + 1] === '|' && sql[offset + 2] === '|'));
}

function hasDynamicSqlRegex(value) {
  const sql = (value.match(tokens) ?? []).filter(token => !token.startsWith('--') && !token.startsWith('/*'));
  return sql.some((token, index) => {
    if (regexOperator.test(token)) return isDynamicPattern(sql, index + 1);
    if (!regexFunction.test(token.replace(/^"|"$/g, '')) || sql[index + 1] !== '(') return false;
    const pattern = secondArgument(sql, index + 1);
    return pattern !== -1 && isDynamicPattern(sql, pattern);
  });
}

function isRegExpConstructor(node) {
  if (node.type === 'Identifier') return node.name === 'RegExp';
  if (node.type !== 'MemberExpression') return false;
  return node.computed ? node.property.value === 'RegExp' : node.property.name === 'RegExp';
}

function sqlSource(node) {
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral') return node.quasis.map(part => part.value.cooked ?? '').join(' __dynamic__ ');
  if (node.type !== 'BinaryExpression' || node.operator !== '+') return;
  const left = sqlSource(node.left);
  const right = sqlSource(node.right);
  if (left !== undefined || right !== undefined) return (left ?? ' __dynamic__ ') + (right ?? ' __dynamic__ ');
}

export const dynamicRegex = {
  meta: {type: 'problem', schema: [{
    type: 'object', properties: {sql: {type: 'boolean'}}, additionalProperties: false,
  }], messages: {
    bounded: 'Evaluate dynamic regular expressions using core/safe-regex so they have a database statement deadline.',
  }},
  create(context) {
    function checkSql(node) {
      if (node.parent?.type === 'BinaryExpression' && node.parent.operator === '+') return;
      const source = sqlSource(node);
      if (source && hasDynamicSqlRegex(source)) context.report({node, messageId: 'bounded'});
    }
    function checkConstructor(node) {
      if (!isRegExpConstructor(node.callee)) return;
      const pattern = node.arguments[0];
      if (!pattern || pattern.type === 'Literal' || (pattern.type === 'TemplateLiteral' && !pattern.expressions.length)) return;
      context.report({node, messageId: 'bounded'});
    }
    return {
      ...(context.options[0]?.sql !== false && {
        Literal: checkSql,
        TemplateLiteral: checkSql,
        BinaryExpression: checkSql,
      }),
      NewExpression: checkConstructor,
      CallExpression: checkConstructor,
    };
  },
};
