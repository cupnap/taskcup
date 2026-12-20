import type {SourceField,SourceIssueEnvironment} from '../project-environment';
import type {SourcePerson} from '../project-source';

// Taskcup issues have one assignee; a people field holds the rest. A source that can assign several people declares this field.
export const otherAssigneesField:SourceField={id:'other-assignees',name:'Other assignees',kind:'people',multiple:true,global:false,service:'assignees'};
export const customFields=(fields:readonly SourceField[]|undefined)=>(fields??[]).filter(field=>field.service!=='assignees');

// The first person is the assignee. The rest travel with the issue environment: whoever the field cannot hold is named in the report.
export function shareAssignees(people:readonly SourcePerson[]):{assignee:SourcePerson|null;others:Pick<SourceIssueEnvironment,'otherAssignees'>} {
  const [assignee,...otherAssignees]=new Map(people.map(person=>[person.id,person])).values();
  return {assignee:assignee??null,others:otherAssignees.length?{otherAssignees}:{}};
}
