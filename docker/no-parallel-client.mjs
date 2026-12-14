import ts from 'typescript';

const combinators = new Set(['all', 'allSettled', 'any', 'race']);
const repetitions = new Set(['map', 'flatMap']);

export const noParallelClient = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {parallel: 'Await operations on the same PostgreSQL client sequentially.'},
  },
  create(context) {
    const {program, esTreeNodeToTSNodeMap} = context.sourceCode.parserServices;
    const checker = program.getTypeChecker();

    function isClient(expression) {
      const type = checker.getNonNullableType(checker.getTypeAtLocation(expression));
      if (type.getProperty('totalCount')) return false;
      const query = type.getProperty('query');
      return query?.getDeclarations()?.some((declaration) =>
        /[/\\]@types[/\\]pg[/\\]/.test(declaration.getSourceFile().fileName),
      );
    }

    return {
      CallExpression(node) {
        const call = esTreeNodeToTSNodeMap.get(node);
        if (!ts.isPropertyAccessExpression(call.expression) ||
            call.expression.expression.getText() !== 'Promise' ||
            !combinators.has(call.expression.name.text)) return;
        const seen = new Set();
        let parallel = false;

        function visit(child, repeated = false) {
          if (parallel) return;
          if (ts.isCallExpression(child)) {
            const method = ts.isPropertyAccessExpression(child.expression) ? child.expression : undefined;
            const candidates = method?.name.text === 'query' ? [method.expression] : child.arguments;
            const clients = new Set(candidates.filter(isClient).map((client) => client.getText()));
            for (const client of clients) {
              if (repeated || seen.has(client)) parallel = true;
              seen.add(client);
            }
            if (method && repetitions.has(method.name.text)) {
              visit(method.expression, repeated);
              child.arguments.forEach((argument) => visit(argument, true));
              return;
            }
          }
          ts.forEachChild(child, (next) => { visit(next, repeated); });
        }
        call.arguments.forEach((argument) => visit(argument));
        if (parallel) context.report({node, messageId: 'parallel'});
      },
    };
  },
};
