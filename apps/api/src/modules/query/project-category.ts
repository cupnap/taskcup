import type {Field, QueryFieldPredicate} from './fields';

const comparisons = ['=', '!=', 'IN', 'NOT IN'] as const;
const empty = ['IS EMPTY', 'IS NOT EMPTY'] as const;
const categoryJoin = 'LEFT JOIN project_categories query_category ON query_category.id=p.category_id';

function categoryPredicate({operator, operands, bind, invalid, constantSortValue}: QueryFieldPredicate) {
  if (operator === 'IS EMPTY' || operator === 'IS NOT EMPTY')
    return 'p.category_id ' + (operator === 'IS EMPTY' ? 'IS NULL' : 'IS NOT NULL');
  if (!comparisons.some(comparison => comparison === operator)) invalid('fieldOperator');
  const negative = operator === '!=' || operator === 'NOT IN';
  if (operands.length === 1 && operands[0]?.token.kind === 'word' &&
      !operands[0].args && operands[0].token.text.toUpperCase() === 'EMPTY')
    return 'p.category_id ' + (negative ? 'IS NOT NULL' : 'IS NULL');
  const names = operands.map(operand => {
    if (operand.args) invalid('fieldFunction',operand);
    return operand.token.text;
  });
  const params = bind(names) + '::text[]';
  const values = `FROM project_categories c CROSS JOIN unnest(${params}) value
    WHERE lower(c.name)=lower(value) OR c.id::text=lower(value)`;
  if (operator === '=' && names.length === 1) {
    // Only a unique name can make the sorted value constant. UUID-shaped
    // names can also match a different category by ID.
    if (!/^[a-f0-9-]{36}$/i.test(names[0]!))
      constantSortValue?.('category',`(SELECT c.name ${values})`);
  }
  // Keep NULL for uncategorized projects, also when the value set is empty.
  // Both the category lookup and membership hash are independent of issues.
  const membership = negative ? 'NOT IN' : 'IN';
  return `(CASE WHEN p.category_id IS NOT NULL THEN p.category_id ${membership} (SELECT c.id ${values}) END)`;
}

export const projectCategoryField: Field = {
  kind:'string', expression:'query_category.name', operators:[...comparisons,...empty],
  compactRows:true, countPageMatches:true, heapOrder:true, heapPage:true,
  predicate:categoryPredicate,
  sort:(_projects,{constraints,addJoin}) => {
    const {constant} = constraints('category');
    if (constant) return constant;
    addJoin(categoryJoin);
    return 'query_category.name';
  },
  column:{
    expression:'query_category.name',
    join:'JOIN projects category_project ON category_project.id=i.project_id ' +
      'LEFT JOIN project_categories query_category ON query_category.id=category_project.category_id',
  },
  suggestions:allowed => `SELECT DISTINCT c.name AS value,c.name AS label FROM project_categories c
    JOIN projects p ON p.category_id=c.id JOIN (${allowed('issue.view')}) visible ON visible.id=p.id`,
};
