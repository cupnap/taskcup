// Keep types and server-side HTTP helpers usable without exposing network clients.
const allowed = new Map([
  ['http',new Set(['STATUS_CODES','METHODS','createServer','validateHeaderName','validateHeaderValue'])],
  ['https',new Set(['createServer'])],
  ['net',new Set(['isIP','isIPv4','isIPv6','BlockList'])],
  ['tls',new Set(['checkServerIdentity'])],
]);
const libraries = /^(?:module|child_process|tls|undici|axios|got|node-fetch|cross-fetch|superagent|follow-redirects|http2|dgram|ws|isomorphic-fetch|@nestjs\/axios|ky)(?:\/|$)/;
const globals = new Set(['global','globalThis']);
const globalClients = new Set(['fetch','WebSocket','EventSource','XMLHttpRequest']);
const indirectCalls = new Set(['apply','bind','call']);

function restricted(specifier) {
  if (typeof specifier !== 'string') return false;
  const module = specifier.replace(/^node:/,'');
  return allowed.has(module) || libraries.test(module);
}

export const outboundClient = {
  meta:{type:'problem',schema:[],messages:{outbound:'Use siteOutbound from core/outbound for outbound HTTP.'}},
  create(context) {
    const report = node => context.report({node,messageId:'outbound'});
    function declaration(node) {
      const source = node.source?.value;
      if (node.importKind === 'type' || node.exportKind === 'type' || !restricted(source)) return;
      const exceptions = allowed.get(source.replace(/^node:/,''));
      if (!node.specifiers?.length || node.specifiers.some(spec => {
        if (spec.importKind === 'type' || spec.exportKind === 'type') return false;
        return !exceptions?.has(spec.imported?.name ?? spec.local?.name);
      })) report(node);
    }
    function dynamicLoad(node, argument) {
      if (typeof argument?.value !== 'string' || restricted(argument.value)) report(node);
    }
    const key = (node, computed) => computed ? node.value : node.name;
    return {
      ImportDeclaration: declaration, ExportNamedDeclaration: declaration, ExportAllDeclaration: declaration,
      ImportExpression(node) { dynamicLoad(node,node.source); },
      TSExternalModuleReference(node) { dynamicLoad(node,node.expression); },
      CallExpression(node) {
        const {callee,arguments:args} = node;
        const member = callee.type === 'MemberExpression' ? key(callee.property,callee.computed) : undefined;
        if (callee.name === 'require' || (callee.object?.name === 'process' && member === 'getBuiltinModule'))
          dynamicLoad(node,args[0]);
        if (callee.object?.name === 'Reflect' && (member === 'get' || member === 'apply') &&
            args.some(arg => globals.has(arg.name))) report(node);
      },
      MemberExpression(node) {
        const base = node.object.name;
        const member = key(node.property,node.computed);
        if ((base === 'module' && member === 'require') ||
            (base === 'require' && indirectCalls.has(member)) ||
            (globals.has(base) && globalClients.has(member))) report(node);
      },
      ObjectPattern(node) {
        if (globals.has(node.parent.init?.name) &&
            node.properties.some(prop => prop.key && globalClients.has(key(prop.key,prop.computed)))) report(node);
      },
      'Program:exit'(node) {
        const scope = context.sourceCode.getScope(node);
        for (const ref of scope.through) if (globalClients.has(ref.identifier.name) && ref.isValueReference) report(ref.identifier);
      },
    };
  },
};
