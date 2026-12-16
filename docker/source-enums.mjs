// A source API adds values to documented sets over time. A strict enum rejects the whole record or page
// on the first new value; sourceEnum keeps the record and degrades the one field to a fallback.
const strict = new Set(['enum','nativeEnum']);

export const sourceEnums = {
  meta:{type:'problem',schema:[],messages:{strict:'Parse source values with sourceEnum from source-http: an unknown value must not reject the record.'}},
  create(context) {
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (callee.type!=='MemberExpression' || callee.computed || callee.object.type!=='Identifier' || callee.object.name!=='z') return;
        if (strict.has(callee.property.name)) context.report({node,messageId:'strict'});
      },
    };
  },
};
