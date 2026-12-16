// Look at the field type, not the name of the schema factory. This also covers
// aliases, extensions and reusable shapes declared outside a z.object() call.
export const zodPrototypeKeys = {
  meta: {type:'problem', schema:[], messages:{
    inherited:'Zod may read an inherited "{{key}}". Map the own input property to a safe name before validation.',
  }},
  create(context) {
    const {program,esTreeNodeToTSNodeMap}=context.sourceCode.parserServices;
    const checker=program.getTypeChecker();
    const typeOf=node=>checker.getTypeAtLocation(esTreeNodeToTSNodeMap.get(node));
    return {
      Property(node) {
        if (node.parent.type!=='ObjectExpression') return;
        const key=node.computed?typeOf(node.key).value:node.key.name??node.key.value;
        if (typeof key!=='string' || !Object.hasOwn(Object.prototype,key)) return;
        if (typeOf(node.value).getProperty('safeParse'))
          context.report({node:node.key,messageId:'inherited',data:{key}});
      },
    };
  },
};
