import {type IssueSummary,type PluginFieldType,type PluginFieldValueExpression} from '@taskcup/shared';

type ValidationExpression=NonNullable<NonNullable<PluginFieldType['validation']>['expression']>;

export function evaluatePluginFieldValue(expression:PluginFieldValueExpression,issue:Pick<IssueSummary,'title'|'number'|'labels'>) {
  const sources={'issue.title':issue.title,'issue.number':issue.number,'issue.labels':issue.labels};
  switch (expression.operator) {
    case 'value': return sources[expression.source];
    case 'length': {
      const source=sources[expression.source];
      return typeof source==='string'?Array.from(source).length:source.length;
    }
    case 'upper': return sources[expression.source].toUpperCase();
    case 'lower': return sources[expression.source].toLowerCase();
  }
}

export function pluginFieldMatches(expression:ValidationExpression,raw:string|number|boolean) {
  const actual=expression.source==='length' && typeof raw==='string'?Array.from(raw).length:raw;
  const {operand,operator}=expression;
  if (operator==='equals') return actual===operand;
  if (operator==='notEquals') return actual!==operand;
  if (typeof actual==='string' && typeof operand==='string') {
    if (operator==='beginsWith') return actual.startsWith(operand);
    if (operator==='endsWith') return actual.endsWith(operand);
    if (operator==='contains') return actual.includes(operand);
    return ordered(actual,operand,operator);
  }
  return typeof actual==='number' && typeof operand==='number' && ordered(actual,operand,operator);
}

function ordered<T extends string|number>(actual:T,operand:T,operator:ValidationExpression['operator']) {
  switch (operator) {
    case 'greaterThan': return actual>operand;
    case 'greaterOrEqual': return actual>=operand;
    case 'lessThan': return actual<operand;
    case 'lessOrEqual': return actual<=operand;
    default: return false;
  }
}
