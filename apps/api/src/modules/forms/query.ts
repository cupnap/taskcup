import {backfillReady} from '../../core';
import {registerQueryField,type QueryFieldPredicate} from '../query';
import {compactFormCountsBackfill} from './backfill';

const counts={
  formCount:'form_count',
  openFormCount:'open_form_count',
  submittedFormCount:'submitted_form_count',
  lockedFormCount:'locked_form_count',
};
const comparisons=['=','!=','<','<=','>','>='] as const;
const operators=[...comparisons,'IS EMPTY','IS NOT EMPTY'] as const;

function canRead(relation:string,actor:string) {
  return `(i.project_id IN (SELECT id FROM ${relation} WHERE general)
    OR (i.author_id=${actor} AND i.project_id IN (SELECT id FROM ${relation} WHERE author))
    OR (i.assignee_id=${actor} AND i.project_id IN (SELECT id FROM ${relation} WHERE assignee)))`;
}

for (const [field,column] of Object.entries(counts)) {
  const expression='i.'+column;
  registerQueryField(field,{
    kind:'number',expression,operators,countPageMatches:true,heapPage:true,heapOrder:true,indexedNonNullOrder:true,
    get compactRows() { return backfillReady(compactFormCountsBackfill); },
    label:'forms.'+field,
    sort:(projects,context)=>context.constraints(field).constant ??
      maskCount(expression,projects,context.issueReadGrants?.('forms.read'),context.actorId),
    column:{expression:(projects,context)=>maskCount(expression,projects,context.issueReadGrants?.('forms.read'),context.actorId)},
    predicate(context) {
      const {operator,operands,invalid,bind,actorId,issueReadGrants}=context;
      const scoped=maskCount(expression,context.allowedProjects,issueReadGrants('forms.read'),()=>bind(actorId)+'::uuid');
      if (operator==='IS EMPTY') return scoped+' IS NULL';
      if (operator==='IS NOT EMPTY') return scoped+' IS NOT NULL';
      if (!comparisons.some(value=>value===operator)) return invalid('fieldOperator');
      const operand=operands[0]!;
      if (operand.args || !/^\d{1,10}$/.test(operand.token.text) || Number(operand.token.text)>2147483647)
        return invalid('unknownValue',operand);
      const parameter=bind(Number(operand.token.text))+'::int';
      if (operator==='=') context.constantSortValue?.(field,parameter);
      return `(${scoped}) ${operator} ${parameter}`;
    },
  });
}

function maskCount(expression:string,projects:QueryFieldPredicate['allowedProjects'],relation:string|undefined,actor:()=>string) {
  const allowed=relation ? canRead(relation,actor()) : `i.project_id IN (SELECT id FROM (${projects('forms.read')}) allowed)`;
  return `CASE WHEN ${allowed} THEN ${expression} END`;
}
