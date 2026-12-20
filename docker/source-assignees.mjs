// Most trackers let several people share an issue, and Taskcup has one assignee. Taking the first person of the list loses
// the others without a word; shareAssignees carries them to the transfer.
const firstOf = node => node.type==='MemberExpression' && node.computed && node.property.type==='Literal' && node.property.value===0
  || node.type==='CallExpression' && node.callee.type==='MemberExpression' && node.callee.property.name==='at' && node.arguments[0]?.value===0;

function findsFirst(node) {
  if (!node) return false;
  if (firstOf(node)) return true;
  switch (node.type) {
    case 'LogicalExpression': return findsFirst(node.left) || findsFirst(node.right);
    case 'ConditionalExpression': return findsFirst(node.test) || findsFirst(node.consequent) || findsFirst(node.alternate);
    case 'ChainExpression': case 'TSNonNullExpression': case 'TSAsExpression': return findsFirst(node.expression);
    case 'CallExpression': return node.arguments.some(findsFirst);
    default: return false;
  }
}

export const sourceAssignees = {
  meta:{type:'problem',schema:[],messages:{first:'Use shareAssignees from source-assignees: the assignees after the first one must reach the transfer.'}},
  create(context) {
    const check = (name,value) => {if (name==='assignee' && findsFirst(value)) context.report({node:value,messageId:'first'});};
    return {
      Property(node) {if (!node.computed) check(node.key.name ?? node.key.value,node.value);},
      VariableDeclarator(node) {
        if (node.id.type==='Identifier') check(node.id.name,node.init);
        if (node.id.type==='ArrayPattern') for (const item of node.id.elements.slice(0,1))
          if (item?.type==='Identifier' && item.name==='assignee' && !node.id.elements.some(entry=>entry?.type==='RestElement'))
            context.report({node,messageId:'first'});
      },
    };
  },
};
