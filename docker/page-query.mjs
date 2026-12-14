const managed = ['cursor', 'limit'];
const imports = {
  page: /\/client$/,
  usePages: /\/ui\/hooks$/,
  useBoardPages: /\/boards\/api$/,
};

export const pageQuery = {
  meta:{type:'problem',schema:[],messages:{
    managed:'Pass pagination through the pagination helper arguments (cursor or pageSize).',
  }},
  create(context) {
    const source = context.sourceCode;
    function binding(node) {
      for (let scope = source.getScope(node); scope; scope = scope.upper) {
        const variable = scope.set.get(node.name);
        if (variable) return variable.defs.length === 1 ? variable.defs[0] : undefined;
      }
    }

    function queryString(node) {
      if (node.type !== 'NewExpression' || node.callee.name !== 'URLSearchParams' || binding(node.callee)) return '';
      const [input] = node.arguments;
      if (input?.type === 'Literal' && typeof input.value === 'string') return new URLSearchParams(input.value).toString();
      if (input?.type !== 'ObjectExpression') return '';
      const query = new URLSearchParams();
      for (const property of input.properties) {
        if (property.type !== 'Property') continue;
        const key = property.key.type === 'Literal' ? property.key.value : !property.computed && property.key.name;
        if (typeof key === 'string') query.append(key, '');
      }
      return query.toString();
    }

    // Keep delimiters from the path expression, while leaving dynamic values opaque.
    function parts(node, seen = new Set()) {
      if (!node || seen.has(node)) return ['value'];
      const visited = new Set(seen).add(node);
      if (node.type === 'Literal') return [String(node.value)];
      if (node.type === 'Identifier') {
        const def = binding(node);
        return def?.type === 'Variable' && def.parent.kind === 'const' ? parts(def.node.init, visited) : ['value'];
      }
      if (node.type === 'ConditionalExpression') return [...parts(node.consequent, visited), ...parts(node.alternate, visited)];
      if (node.type === 'BinaryExpression' && node.operator === '+') {
        const right = parts(node.right, visited);
        return parts(node.left, visited).flatMap(left => right.map(value => left + value));
      }
      if (node.type === 'TemplateLiteral') return [node.quasis.map(part => part.value.cooked).join('value')];
      if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' &&
          !node.callee.computed && node.callee.property.name === 'toString') return [queryString(node.callee.object) || 'value'];
      return [queryString(node) || 'value'];
    }

    return {CallExpression(node) {
      if (node.callee.type !== 'Identifier' || !node.arguments.length) return;
      const def = binding(node.callee);
      if (def?.type !== 'ImportBinding' || def.node.type !== 'ImportSpecifier') return;
      const imported = def.node.imported.name;
      const from = def.parent.source.value;
      const boardApi = imported === 'useBoardPages' && from === './api' && context.filename.includes('/modules/boards/');
      if (!Object.hasOwn(imports, imported) || (!boardApi && !imports[imported].test(from))) return;
      const [path] = node.arguments;
      if (parts(path).some(value => {
        const query = value.split('#', 1)[0].split('?').slice(1).join('?');
        const params = new URLSearchParams(query);
        return managed.some(key => params.has(key));
      })) context.report({node:path,messageId:'managed'});
    }};
  },
};
