import {type AutomationCondition} from '@taskcup/shared';
import {type Transaction} from '../../core';
import {asText,patternMatch,safeProperty,smartRoot,smartValue,type SmartValueScope} from './smart';

export async function compareCondition(tx:Transaction,c:Extract<AutomationCondition,{kind:'field'|'smart'}>,scope:SmartValueScope) {
  const value=c.kind==='field' ? c.field.split('.').reduce<unknown>(safeProperty,smartRoot(scope,'issue'))
    : await smartValue(tx,c.left,scope);
  const right=asText(await smartValue(tx,c.kind==='field'?c.value:c.right,scope));
  const left=asText(value);
  switch(c.operator) {
    case 'equals': return left===right;
    case 'notEquals': return left!==right;
    case 'contains': return Array.isArray(value)?value.some(v=>asText(v)===right):left.includes(right);
    case 'empty': return !left;
    case 'greater': return Number.isFinite(Number(left)) && Number.isFinite(Number(right))?Number(left)>Number(right):left>right;
    case 'less': return Number.isFinite(Number(left)) && Number.isFinite(Number(right))?Number(left)<Number(right):left<right;
    case 'matches': return !!await patternMatch(tx,left,right);
  }
}
