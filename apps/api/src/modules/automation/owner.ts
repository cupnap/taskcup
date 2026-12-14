import {admittedAccount} from '../../core/selectable-people';
import type {Actor,AutomationRule} from '@taskcup/shared';
import {ApiError,type AccessService,type Transaction} from '../../core';
import {enqueueMailNotice} from '../mail';

export const pausedNotice='automation.paused';
type OwnerScope={id:string;ownerId:string;projectIds:string[]|null};

export type RuleDelegation=Pick<AutomationRule,'actorMode'|'projectId'|'actorId'|'ownerId'>;

export async function requireRuleDelegation(access:AccessService,manager:Actor,rule:RuleDelegation,tx:Transaction) {
  if (rule.actorMode==='automation' && !rule.projectId && !await access.can(manager,'automation.admin',{},tx.client))
    throw new ApiError(403,'FORBIDDEN','Global service rules require system administration');
  const delegated=rule.actorMode==='automation' ? rule.ownerId!==manager.id : rule.actorId!==manager.id;
  if (delegated) {
    if (!await access.can(manager,'automation.admin',{},tx.client))
      throw new ApiError(403,'FORBIDDEN','Delegating rule access requires system administration');
    if (manager.sessionId) await access.requireAdminVerification(manager,{client:tx.client});
  }
}

// Callers lock the current rule before checking the owner. The revision makes queued
// jobs and unsent mail from previous activations harmless after a rule is edited.
export async function activeRuleOwner(tx:Transaction,access:AccessService,rule:OwnerScope):Promise<Actor|null> {
  const {rows:[owner]}=await tx.client.query<Actor>(`SELECT id,sysadmin,'' AS "sessionId" FROM users
    WHERE id=$1 AND ${admittedAccount('users')} FOR SHARE`,[rule.ownerId]);
  if (owner) {
    const projects=rule.projectIds??[];
    const allowed=access.accessibleProjects(owner,'project.view','read');
    if (!projects.length || (await tx.client.query(`SELECT FROM (${allowed.sql}) p
      WHERE p.id=ANY($${allowed.values.length+1}::uuid[])`,[...allowed.values,projects])).rowCount===projects.length)
      return owner;
  }
  const {rows:[paused]}=await tx.client.query<{version:number;project_id:string|null}>(`UPDATE automation_rules
    SET enabled=false,version=version+1 WHERE id=$1 AND owner_id=$2 AND enabled AND NOT deleted RETURNING version,project_id`,
    [rule.id,rule.ownerId]);
  if (paused) {
    await enqueueMailNotice(tx.client,pausedNotice,rule.id+'/'+paused.version,rule.ownerId);
    tx.publish({type:'automation.rule.changed',payload:{ruleId:rule.id,projectId:paused.project_id??undefined,operation:'update'}});
  }
  return null;
}
