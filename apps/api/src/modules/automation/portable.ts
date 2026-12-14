import type {AutomationRule,automationPortableRuleSchema,automationRuleBundleSchema,automationTemplateSchema} from '@taskcup/shared';
import type {z} from 'zod';
import {ApiError} from '../../core';

type PortableRule=z.infer<typeof automationPortableRuleSchema>;
type Bundle=z.infer<typeof automationRuleBundleSchema>;

// The transport format has no identity, destination project, enabled state or credential storage.
export function portable(rule:AutomationRule):PortableRule {
  if(rule.steps.some(step=>step.kind==='extension' && !step.name.startsWith('automation.') && step.name!=='chat.send'))
    throw new ApiError(400,'AUTOMATION_ACTION','This rule contains an action without portable configuration');
  const {name,folder,labels,allowRuleTrigger,notifyOnError,trigger,steps}=rule;
  return {name,folder,labels,allowRuleTrigger,notifyOnError,trigger,steps};
}
export function bundle(rule:AutomationRule):Bundle {
  return {format:'taskcup-automation',version:1,rules:[portable(rule)]};
}
export const templates:z.infer<typeof automationTemplateSchema>[]=[
  {id:'comment-on-create',rule:{name:'Comment on new work items',notifyOnError:true,
    trigger:{kind:'events',events:['issue.created']},steps:[{kind:'comment',body:'Received: {{issue.summary}}'}]}},
  {id:'manual-note',rule:{name:'Add a note from the work item',notifyOnError:true,
    trigger:{kind:'manual',inputs:[{key:'note',label:'Note',type:'text',required:true}]},steps:[{kind:'comment',body:'{{inputs.note}}'}]}},
  {id:'scheduled-follow-up',rule:{name:'Find work items due today',notifyOnError:true,
    trigger:{kind:'scheduled',cron:'0 9 * * MON-FRI',tql:'dueDate <= startOfDay() AND resolution IS EMPTY'},
    steps:[{kind:'comment',body:'Due date: {{issue.duedate}}'}]}},
];
