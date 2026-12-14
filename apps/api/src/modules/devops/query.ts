import { backfillReady } from '../../core/backfill-readiness';
import { registerQueryField, type QueryFieldPredicate } from '../query';
import { devopsEvidenceBackfill } from './backfills';

const comparisons = ['=', '!=', '>', '>=', '<', '<='] as const;
const complementary = {'=':'!=','!=':'=','>':'<=','>=':'<','<':'>=','<=':'>'} as const;
const setOperators = ['=', '!=', 'IN', 'NOT IN'] as const;
const invalidCount = /^-?\d{1,9}$/;
const counters = [
  ['builds','all','build'],
  ['builds','failing','build:failed','failed'],
  ['builds','passing','build:successful'],
  ['deployments','all','deployment'],
  ['deployments','deployed','deployment:successful','successful'],
  ['deployments','production','production_success'],
  ['featureflags','all','flag'],
  ['vulnerabilities','all','vulnerability'],
  ['vulnerabilities','open','vulnerability:open'],
] as const;

type Grants = QueryFieldPredicate['allowedProjects'];
function permitted(projects:Grants, security = false) {
  return `i.project_id IN (SELECT id FROM (${projects('vcs.view')}) vcs_projects)`+
    (security ? ` AND i.project_id IN (SELECT id FROM (${projects('devops.security')}) security_projects)` : '');
}

function condition(context:QueryFieldPredicate, test:string, security = false) {
  const allowed = permitted(context.allowedProjects,security);
  return context.negated ? `(CASE WHEN ${allowed} THEN ${test} END)` : `(${allowed} AND ${test})`;
}

const countOptions = {countPageMatches:true,compactRows:true,heapPage:true,heapOrder:true} as const;

function evidenceRows(filter:string,projects:string,projectIdSql?:string) {
  const projectFilter = (alias:string,scope:string) => `${alias}.project_id IN (SELECT id FROM (${scope}) allowed)
    ${projectIdSql ? 'AND '+alias+'.project_id='+projectIdSql : ''}`;
  const projected = (scope:string) => `SELECT e.metric,e.project_id,e.issue_id,e.total
    FROM devops_issue_evidence e WHERE ${filter} AND e.total>0 AND ${projectFilter('e',scope)}`;
  if (backfillReady(devopsEvidenceBackfill)) return projected(projects);
  // Both sources use the same statement snapshot. Moving a record into the
  // counters commits with its flag, so the two sides are always disjoint.
  return `WITH devops_allowed_projects AS MATERIALIZED (${projects})
    SELECT metric,project_id,issue_id,coalesce(saved.total,0)+coalesce(legacy.total,0) AS total
    FROM (${projected('SELECT id FROM devops_allowed_projects')}) saved FULL JOIN (
      SELECT metric,d.project_id,l.issue_id,count(*) AS total
      FROM devops_records d
      -- Walk only each pending record's links in primary-key order. Stale
      -- estimates can otherwise choose to hash the entire CI link history.
      CROSS JOIN LATERAL (
        SELECT issue_id FROM devops_issue_links WHERE record_id=d.id ORDER BY issue_id
      ) l
      CROSS JOIN LATERAL unnest(devops_evidence_metrics(
        d.kind,coalesce(d.status,''),coalesce(d.environment_type,''),d.item
      )) metrics(metric)
      WHERE NOT d.evidence_projected AND d.item IS NOT NULL AND ${filter}
        AND ${projectFilter('d','SELECT id FROM devops_allowed_projects')}
      GROUP BY metric,d.project_id,l.issue_id
    ) legacy USING (metric,project_id,issue_id)`;
}

for (const [field, filter, metric, alias] of counters) {
  const relation = 'devops_'+field+'_'+filter;
  const security = field==='vulnerabilities';
  const count = (projects:string,projectIdSql?:string) => evidenceRows(`metric='${metric}'`,projects,projectIdSql);
  for (const name of [filter,...alias ? [alias] : []]) registerQueryField('development['+field+'].'+name,{
    kind:'number',expression:'i.id',label:'devops.tql.'+field+'.'+filter,operators:comparisons,...countOptions,
    predicate:context=>{
      const {operator,operands,allowedProjects,bind,invalid,withRelation,projectIdSql} = context;
      const comparison = comparisons.find(value=>value===operator) ?? invalid('fieldOperator');
      const operand = operands[0];
      if (!operand || operand.args || !invalidCount.test(operand.token.text)) return invalid('integer',operand);
      const value = Number(operand.token.text);
      const zero = {'=':value===0,'!=':value!==0,'>':0>value,'>=':0>=value,'<':0<value,'<=':0<=value}[comparison];
      const counts = withRelation(relation,()=>count(allowedProjects('vcs.view'),projectIdSql));
      const test = `(i.project_id,i.id) ${zero ? 'NOT ' : ''}IN (SELECT project_id,issue_id FROM ${counts}
        WHERE total ${zero ? complementary[comparison] : comparison} ${bind(value)}::bigint)`;
      return condition(context,test,security);
    },
    sort:(allowedProjects,{withRelation,addJoin})=>{
      const counts = withRelation(relation,()=>count(allowedProjects('vcs.view')));
      addJoin(`LEFT JOIN ${counts} ON ${counts}.issue_id=i.id AND ${counts}.project_id=i.project_id`);
      return `CASE WHEN ${permitted(allowedProjects,security)} THEN coalesce(${counts}.total,0) END`;
    },
  });
}

const buildStates:ReadonlyMap<string,string> = new Map([['passed','build:successful'],['failed','build:failed']]);
const environments = ['production','staging','testing','development','unmapped'];
const attributes = [
  {name:'builds].status', label:'builds.status', choices:[...buildStates.keys()],
    metrics:(value:string) => { const found = buildStates.get(value); return found ? [found] : []; },
    projection:`CASE metric WHEN 'build:successful' THEN 'passed' ELSE 'failed' END`,
    filter:`metric IN ('build:successful','build:failed')`},
  {name:'deployments].environment', label:'deployments.environment', choices:environments,
    metrics:(value:string) => ['deployment_name:'+value,...(environments.includes(value) ? ['deployment_type:'+value] : [])],
    projection:`substr(metric,length('deployment_name:')+1)`,
    filter:`metric LIKE 'deployment_name:%'`},
] as const;

for (const {name,label,choices,metrics,projection,filter} of attributes) registerQueryField('development['+name,{
  kind:'string',expression:'i.id',label:'devops.tql.'+label,choices,operators:setOperators,...countOptions,
  predicate:context=>{
    const {operator,operands,allowedProjects,projectIdSql,bind,invalid} = context;
    const values = operands.flatMap(operand=>{
      const resolved = metrics(operand.token.text.toLowerCase());
      return !operand.args && resolved.length ? resolved : invalid('unknownValue',operand);
    });
    const matching = (selected:string[]) => `SELECT project_id,issue_id FROM
      (${evidenceRows(`metric=ANY(${bind(selected)}::text[])`,allowedProjects('vcs.view'),projectIdSql)}) evidence`;
    let test = `(i.project_id,i.id) IN (${matching(values)})`;
    if (label==='builds.status') {
      const other = [...buildStates.values()].filter(metric=>!values.includes(metric));
      if (other.length) test += ` AND (i.project_id,i.id) NOT IN (${matching(other)})`;
    }
    return condition(context,`(${operator==='!=' || operator==='NOT IN' ? 'NOT ('+test+')' : test})`);
  },
  sort:(allowedProjects,{withRelation,addJoin})=>{
    const relation = withRelation('devops_attribute_'+label.replace('.','_'),()=>`
      SELECT project_id,issue_id,min(${projection}) AS first_value
      FROM (${evidenceRows(filter,allowedProjects('vcs.view'))}) evidence
      GROUP BY project_id,issue_id`);
    addJoin(`LEFT JOIN ${relation} ON ${relation}.issue_id=i.id AND ${relation}.project_id=i.project_id`);
    return `CASE WHEN ${permitted(allowedProjects)} THEN ${relation}.first_value END`;
  },
});
