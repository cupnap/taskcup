export const filePicker = {
  meta: {type:'problem', schema:[], messages:{
    shared:'Use the shared FilePicker for localized file selection and drag and drop.',
  }},
  create(context) {
    return {
      JSXAttribute(node) {
        const tag=node.parent.name;
        if (node.name.name!=='type' || !['input','Input'].includes(tag.name)) return;
        const value=node.value?.type==='JSXExpressionContainer' ? node.value.expression : node.value;
        const type=value?.type==='TemplateLiteral' && !value.expressions.length ? value.quasis[0].value.cooked : value?.value;
        if (typeof type==='string' && type.toLowerCase()==='file') context.report({node,messageId:'shared'});
      },
    };
  },
};
