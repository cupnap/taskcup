import { registerQueryField, type QueryFieldPredicate } from '../query';

const operators = ['=', '!=', '>', '>=', '<', '<='] as const;
type Operator = typeof operators[number];
type DevelopmentKind = 'branch' | 'commit' | 'request';
type Projects = QueryFieldPredicate['allowedProjects'];
const complement: Record<Operator,Operator> = {'=':'!=','!=':'=','>':'<=','>=':'<','<':'>=','<=':'>'};
function compareZero(operator:Operator,value:number) {
  switch (operator) {
    case '=': return value===0;
    case '!=': return value!==0;
    case '>': return value<0;
    case '>=': return value<=0;
    case '<': return value>0;
    case '<=': return value>=0;
  }
}

function permitted(projects:Projects) {
  return `(i.project_id IN (SELECT id FROM (${projects('vcs.view')}) vcs_projects)) IS TRUE`;
}

function developmentLinks(kind:DevelopmentKind, projects:Projects, filter:string) {
  // Build the live item set before reading its links. This uses the kind
  // index without a dependent lookup on each link after a bulk import.
  const items = `SELECT id FROM vcs_items
    WHERE kind='${kind}' AND NOT deleted ${filter}`;
  return `FROM vcs_issue_links l WHERE l.kind='${kind}' AND (l.item_id IN (${items})) IS TRUE
    AND l.matched_project_id IN (SELECT id FROM (${projects('vcs.view')}) source_projects)`;
}

function developmentCount(kind:DevelopmentKind,filter='') {
  return ({operator,operands,allowedProjects,negated,bind,invalid}:QueryFieldPredicate) => {
    const comparison = operators.find(candidate=>candidate===operator) ?? invalid('fieldOperator');
    const operand = operands[0];
    if (!operand || operand.args || !/^-?\d{1,9}$/.test(operand.token.text)) invalid('integer',operand);
    const count = Number(operand!.token.text);
    const allowed = permitted(allowedProjects);
    const links = developmentLinks(kind,allowedProjects,filter);
    // Find links whose counts disagree with the result for an unlinked issue.
    // Grouping by issue once keeps both positive and negative comparisons
    // independent of the size of the visible issue set.
    const includesZero = compareZero(comparison,count);
    const match = includesZero ? complement[comparison] : comparison;
    const matches = count===0 && ['>','!='].includes(match)
      ? 'SELECT l.issue_id '+links
      : `SELECT l.issue_id ${links} GROUP BY l.issue_id HAVING count(*) ${match} ${bind(count)}::integer`;
    const condition = `(i.id IN (${matches})) IS ${includesZero ? 'NOT ' : ''}TRUE`;
    // Preserve SQL's unknown value when the field is used inside NOT.
    return negated ? `(CASE WHEN ${allowed} THEN ${condition} END)` : `(${allowed} AND ${condition})`;
  };
}

registerQueryField('development[commits].all',{
  kind:'number',expression:'i.id',operators,sort:false,countPageMatches:true,compactRows:true,predicate:developmentCount('commit'),
});
registerQueryField('development[pullrequests].open',{
  kind:'number',expression:'i.id',operators,sort:false,countPageMatches:true,compactRows:true,
  predicate:developmentCount('request',"AND status IN ('open','draft')"),
});
registerQueryField('development[pullrequests].all',{
  kind:'number',expression:'i.id',operators,sort:false,countPageMatches:true,compactRows:true,predicate:developmentCount('request'),
});

const additional = [
  ['branches','all','branch',''],
  ['pullrequests','merged','request',"AND status='merged'"],
  ['pullrequests','declined','request',"AND status IN ('declined','closed')"],
  ['reviews','all','request','AND jsonb_array_length(reviewers)>0'],
  ['reviews','open','request',"AND jsonb_array_length(reviewers)>0 AND status IN ('open','draft')"],
] as const;
const sortOptions = {countPageMatches:true,compactRows:true,heapPage:true,heapOrder:true} as const;
for (const [field,metric,kind,filter] of additional) registerQueryField('development['+field+'].'+metric,{
  kind:'number',expression:'i.id',operators,...sortOptions,predicate:developmentCount(kind,filter),
  label:'devops.tql.'+field+'.'+metric,
  sort:(projects,{withRelation,addJoin})=>{
    const relation = withRelation('vcs_'+field+'_'+metric,()=>`
      SELECT l.issue_id,count(*) AS total ${developmentLinks(kind,projects,filter)} GROUP BY l.issue_id`);
    addJoin(`LEFT JOIN ${relation} ON ${relation}.issue_id=i.id`);
    return `CASE WHEN ${permitted(projects)} THEN coalesce(${relation}.total,0) END`;
  },
});

const requestStatuses:ReadonlyMap<string,readonly string[]> = new Map([
  ['open',['open','draft']],['merged',['merged']],['declined',['declined','closed']],
]);
registerQueryField('development[pullrequests].status',{
  kind:'string',expression:'i.id',operators:['=','!=','IN','NOT IN'],choices:[...requestStatuses.keys()],
  label:'devops.tql.pullrequests.status',...sortOptions,
  predicate:({operator,operands,allowedProjects,negated,bind,invalid})=>{
    const statuses = operands.flatMap(operand=>{
      const values = requestStatuses.get(operand.token.text.toLowerCase());
      return !operand.args && values ? values : invalid('unknownValue',operand);
    });
    const links = developmentLinks('request',allowedProjects,'AND status=ANY('+bind(statuses)+'::text[])');
    const condition = `(i.id ${operator==='!=' || operator==='NOT IN' ? 'NOT ' : ''}IN (SELECT l.issue_id ${links}))`;
    const allowed = permitted(allowedProjects);
    return negated ? `(CASE WHEN ${allowed} THEN ${condition} END)` : `(${allowed} AND ${condition})`;
  },
  sort:(projects,{withRelation,addJoin})=>{
    const relation = withRelation('vcs_issue_request_status',()=>`
      SELECT l.issue_id,min(CASE v.status WHEN 'draft' THEN 'open' WHEN 'closed' THEN 'declined' ELSE v.status END) AS status
      FROM vcs_issue_links l JOIN vcs_items v ON v.id=l.item_id AND v.kind=l.kind
      WHERE l.kind='request' AND NOT v.deleted
        AND l.matched_project_id IN (SELECT id FROM (${projects('vcs.view')}) source_projects)
      GROUP BY l.issue_id`);
    addJoin(`LEFT JOIN ${relation} ON ${relation}.issue_id=i.id`);
    return `CASE WHEN ${permitted(projects)} THEN ${relation}.status END`;
  },
});
