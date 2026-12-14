import type {AppLocale, BuiltInProjectTemplate, ProjectTemplate, WorkflowScheme} from '@taskcup/shared';
import {randomUUID} from 'node:crypto';
import {templateNames, templateSteps} from './template-labels';

type Step = keyof typeof templateSteps;
export type TemplatePreset = {
  steps: readonly Step[];
  type: ProjectTemplate['type'];
  board: 'scrum' | 'kanban';
  defaultType: string;
  types: readonly string[];
};
const task = 'task';
const story = 'story';
const bug = 'bug';
const subtask = 'subtask';
const epic = 'epic';
const softwareTypes = [epic,story,task,bug,subtask];

function software(board:TemplatePreset['board'], steps:readonly Step[],
  types:readonly string[]=softwareTypes, defaultType=task):TemplatePreset {
  return {steps,type:'software',board,defaultType,types};
}
function business(steps:readonly Step[]):TemplatePreset {
  return {steps,type:'business',board:'kanban',defaultType:task,types:[task,subtask]};
}
const work = ['todo','inProgress','done'] as const;
export const projectPresets: Record<BuiltInProjectTemplate,TemplatePreset> = {
  scrum: software('scrum',work),
  kanban: software('kanban',['ready','inProgress','done']),
  'bug-tracking': software('kanban',['reported','reproducing','fixing','verification','closed'],[bug,task,subtask],bug),
  'top-level-planning': software('kanban',['initiatives','planning','execution','complete'],[epic,task,subtask],epic),
  'project-management': business(['planned','inProgress','inReview','complete']),
  'task-tracking': business(work),
  'process-control': business(['pending','processing','qualityCheck','closed']),
  'content-management': business(['idea','draft','editing','published']),
  recruitment: business(['applied','screening','interview','decisionMade']),
  'document-approval': business(['preparing','documentApproval','approved']),
  'lead-tracking': business(['newContact','qualification','negotiation','decisionMade']),
  budget: business(['budgetRequest','assessment','approval','approved']),
  campaign: business(['brief','planning','launch','complete']),
  'event-planning': business(['idea','preparation','event','complete']),
  procurement: business(['purchaseRequest','reviewBids','ordered','received']),
};

function namesFor(steps: readonly Step[], language: AppLocale) {
  return steps.map(step => templateSteps[step][language]);
}

export function projectPresetSummaries(language: AppLocale) {
  const names = templateNames[language];
  return (Object.keys(projectPresets) as BuiltInProjectTemplate[]).map(id => ({
    id, type: projectPresets[id].type, name: names[id],
    description: namesFor(projectPresets[id].steps, language).join(' → '),
  }));
}

export function presetWorkflow(preset:TemplatePreset, language:AppLocale, name:string):WorkflowScheme {
  const steps = namesFor(preset.steps, language);
  const statuses = steps.map((name,index) => {
    const style = index === 0 ? {category:'todo',color:'#64748b'} as const
      : index === steps.length - 1 ? {category:'done',color:'#14835e'} as const
      : {category:'in_progress',color:'#2563eb'} as const;
    return {id:randomUUID(),name,...style};
  });
  return {statuses,workflows:[{
    id:randomUUID(),name,typeIds:[],initialStatusId:statuses[0]!.id,statusIds:statuses.map(status=>status.id),
    transitions:statuses.map(({id,name})=>({from:null,to:id,name})),
  }]};
}
