const parserModule = /^body-parser(?:\/|$)/;
const parsers = new Set(['json', 'raw', 'text', 'urlencoded']);
const registrationMethods = new Set(['useBodyParser', 'registerParserMiddleware']);
const parserImplementation = '/apps/api/src/core/request-body.ts';

const propertyName = (node, computed) => node.type === 'Identifier' && !computed ? node.name : node.value;

export const requestBody = {
  meta: {type: 'problem', schema: [], messages: {
    registration: 'Register HTTP body parsers through core/request-body so limits apply at the right stage of access control.',
    import: 'Use the HTTP body parsers in core/request-body.',
    defaults: 'Disable implicit Nest body parsers with bodyParser: false and use core/request-body.',
  }},
  create(context) {
    const central = context.filename.endsWith(parserImplementation);
    function checkModule(node, {value} = {}) {
      if (typeof value !== 'string') return;
      if (parserModule.test(value) || (!central && value === 'express'))
        context.report({node, messageId: 'import'});
    }
    return {
      ImportDeclaration(node) {
        if (node.importKind === 'type') return;
        if (node.source.value === 'express') {
          if (!central && node.specifiers.some(specifier => specifier.type !== 'ImportSpecifier' ||
              (specifier.importKind !== 'type' && parsers.has(propertyName(specifier.imported, false)))))
            context.report({node, messageId: 'import'});
        } else checkModule(node, node.source);
      },
      ExportNamedDeclaration(node) { if (node.exportKind !== 'type') checkModule(node, node.source ?? undefined); },
      ExportAllDeclaration(node) { if (node.exportKind !== 'type') checkModule(node, node.source); },
      ImportExpression(node) { checkModule(node, node.source); },
      TSExternalModuleReference(node) { checkModule(node, node.expression); },
      MemberExpression(node) {
        if (registrationMethods.has(propertyName(node.property, node.computed)))
          context.report({node, messageId: 'registration'});
      },
      CallExpression(node) {
        const {callee} = node;
        if (callee.type === 'Identifier' && callee.name === 'require') checkModule(node, node.arguments[0]);
        if (callee.type !== 'MemberExpression' || callee.object.type !== 'Identifier' ||
            callee.object.name !== 'NestFactory' || propertyName(callee.property, callee.computed) !== 'create') return;
        const options = node.arguments.at(-1);
        const declarations = options?.type === 'ObjectExpression' ? options.properties : [];
        const flags = declarations.filter(property => property.type === 'Property' && propertyName(property.key, property.computed) === 'bodyParser');
        if (declarations.some(property => property.type === 'SpreadElement' || property.computed) || flags.length !== 1 ||
            flags[0].value.type !== 'Literal' || flags[0].value.value !== false)
          context.report({node, messageId: 'defaults'});
      },
    };
  },
};
