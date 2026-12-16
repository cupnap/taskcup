import type {SourceIssue,SourcePerson,SourceText,SourceValue} from './project-source';

export type SourceFieldKind='text'|'paragraph'|'number'|'date'|'datetime'|'single'|'multiple'|'cascade'|
  'checkboxes'|'radio'|'people'|'groups'|'labels'|'url'|'versions'|'project'|'unknown';
export type SourceField=SourceValue & {kind:SourceFieldKind;global:boolean;multiple?:boolean;options?:SourceValue[];
  service?:'sprint'|'epic'|'estimate'|'rank'|'team';
  // Unverified: the source no longer tells who sees the field, so its values stay as transferred until it does.
  readable?:boolean;unverified?:true};
export type SourceType=SourceValue & {untranslatedName?:string;level?:'standard'|'subtask'|'epic'|'unknown'};
export type SourceStatus=SourceValue & {category:'todo'|'in-progress'|'done'};
export type SourceVersion=SourceValue & {description?:string;released:boolean;archived:boolean;startDate?:string|null;releaseDate?:string|null};
export type SourceComponent=SourceValue & {description?:string;archived?:boolean};
export type SourceSprint=SourceValue & {state:'future'|'active'|'closed';goal?:string;startDate?:string|null;endDate?:string|null;completeDate?:string|null};
export type SourceEnvironment={fields?:SourceField[];statuses?:SourceStatus[];types?:SourceType[];versions?:SourceVersion[];
  components?:SourceComponent[];sprints?:SourceSprint[]};
export type EnvironmentCapability=keyof SourceEnvironment|'history'|'rank';
export type SourceFieldValue=string|number|boolean|SourceText|SourceValue|SourcePerson|null|(string|SourceValue|SourcePerson)[];
export type SourceSprintMembership={sprintId:string;enteredAt:string;leftAt:string;doneAtExit:boolean;
  startPoints:number|null;endPoints:number|null;outcome:'removed'|'carried_over'|'done_at_completion'};
export type SourceIssueEnvironment={fields?:Record<string,SourceFieldValue>;fixVersions?:string[];affectedVersions?:string[];
  components?:string[];sprints?:string[];sprintDefinitions?:SourceSprint[];sprintMemberships?:SourceSprintMembership[];rank?:string|null};
export type SourceHistory={id:string;issueId:string;author:SourcePerson|null;created:string;
  changes:{field:string;from:string|null;to:string|null;fromId?:string|null;toId?:string|null}[]};
export type EnvironmentIssue={fresh?:boolean;issueId:string;issue:Extract<SourceIssue,{availability:'available'}>};
