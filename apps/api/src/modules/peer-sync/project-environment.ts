import type {SourceIssue,SourcePerson,SourceText,SourceValue} from './project-source';

export type SourceFieldKind='text'|'paragraph'|'number'|'date'|'datetime'|'single'|'multiple'|'cascade'|
  'checkboxes'|'radio'|'people'|'groups'|'labels'|'url'|'versions'|'project'|'unknown';
export type SourceField=SourceValue & {kind:SourceFieldKind;global:boolean;multiple?:boolean;options?:SourceValue[];
  service?:'sprint'|'epic'|'estimate'|'rank'|'team'|'assignees';
  // Unverified: the source no longer tells who sees the field, so its values stay as transferred until it does.
  // Unread: the source shows the field and cannot hand over its values, so they stay as transferred too.
  // Container: the part of the source that shows the field, where fields are grouped, such as a plan of its own.
  // Awaited: the sprint field left the list, and it is not settled yet whether the source closed it.
  readable?:boolean;unverified?:true;unread?:true;awaited?:true;container?:string;
  // Only issues have named the field: the list the source gives lacks it.
  fromIssues?:true};
export type SourceType=SourceValue & {untranslatedName?:string;level?:'standard'|'subtask'|'epic'|'unknown'};
export type SourceStatus=SourceValue & {category:'todo'|'in-progress'|'done'};
export type SourceVersion=SourceValue & {description?:string;released:boolean;archived:boolean;startDate?:string|null;releaseDate?:string|null};
export type SourceComponent=SourceValue & {description?:string;archived?:boolean};
export type SourceSprint=SourceValue & {state:'future'|'active'|'closed';goal?:string;startDate?:string|null;endDate?:string|null;completeDate?:string|null;
  // Planned by calendar days without moments of their own, so when it starts and ends depends on where it is shown. Its state
  // follows from the dates, or the source tells the state itself.
  calendar?:'dates'|'state';
  // The moment the first day starts.
  openDate?:string};
// A source whose statuses, priorities, assignees and due dates live in columns of the board's own making. `automatic` is the
// column taken without a choice, `selected` the one chosen in the mapping while it still exists.
export type SourceColumn={id:string;role:'status'|'priority'|'assignee'|'dueDate';subitem:boolean;selected:string|null;automatic:string|null;
  options:SourceValue[]};
export type SourceEnvironment={fields?:SourceField[];statuses?:SourceStatus[];types?:SourceType[];versions?:SourceVersion[];
  components?:SourceComponent[];sprints?:SourceSprint[];columns?:SourceColumn[];
  // Fields whose absence from `fields` does not mean that the source closed them: all of them where no field can be closed, or
  // those the source names as archived or used elsewhere. Any other field is hidden once two full readings minutes apart leave
  // it out.
  openFields?:'all'|string[];
  // Parts that could not be read this time: what they showed before stays. A part without an id is the list of containers.
  // Sprints: the part holds sprints alone, so it says nothing of the fields.
  incomplete?:{id?:string;name:string;sprints?:true}[];
  // The source had no requests left for all of it: issues bring the definitions it lacks, see SourceDefinitions.
  partial?:true};
export type EnvironmentCapability=Exclude<keyof SourceEnvironment,'incomplete'|'openFields'|'partial'>|'history'|'rank';
export type SourceFieldValue=string|number|boolean|SourceText|SourceValue|SourcePerson|null|(string|SourceValue|SourcePerson)[];
export type SourceSprintMembership={sprintId:string;enteredAt:string;leftAt:string;doneAtExit:boolean;
  startPoints:number|null;endPoints:number|null;outcome:'removed'|'carried_over'|'done_at_completion'};
export type SourceIssueEnvironment={fields?:Record<string,SourceFieldValue>;fixVersions?:string[];affectedVersions?:string[];
  components?:string[];sprints?:string[];sprintDefinitions?:SourceSprint[];sprintMemberships?:SourceSprintMembership[];rank?:string|null;
  // Everyone assigned besides the issue's assignee, absent when nobody is.
  otherAssignees?:SourcePerson[];
  // Fields whose value the answer about this issue left out or gave in a form that cannot be read. An empty value is null in
  // `fields`; an unread one keeps what was transferred before and is reported.
  unread?:string[];
  // The source failed to answer in full, so the issue is read again soon.
  reread?:true;
  // Containers that hold the issue and that the project does not list: their fields are not transferred.
  unlinked?:SourceValue[]};
export type SourceHistory={id:string;issueId:string;author:SourcePerson|null;created:string;
  changes:{field:string;from:string|null;to:string|null;fromId?:string|null;toId?:string|null}[]};
// Waiting: the fields of the source whose values are unknown until they are written.
export type EnvironmentIssue={fresh?:boolean;issueId:string;issue:Extract<SourceIssue,{availability:'available'}>;waiting?:string[]};
