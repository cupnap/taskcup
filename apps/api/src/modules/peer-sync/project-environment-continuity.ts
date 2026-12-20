import type {SourceEnvironment,SourceField} from './project-environment';
import {sprintsInZone} from './project-environment-sprint-days';

const asField=({service:_service,...field}:SourceField):SourceField=>field;
// A sprint field of a kind Taskcup could also keep as an ordinary field.
export const leadOf=(env:SourceEnvironment)=>env.fields?.find(field=>field.service==='sprint' && field.kind!=='unknown');
const closed=(field:SourceField)=>field.readable===false && !field.unverified;

// Whether a container is among the parts of the source that could not be read this time. A container read in full has no other
// fields than it shows now, and a field read before containers were remembered may belong to any of them.
export function unreadContainers({fields=[],incomplete=[]}:SourceEnvironment):(container?:string)=>boolean {
  const gaps=new Set(incomplete.filter(part=>!part.sprints).map(part=>part.id));
  const whole=new Set(fields.filter(field=>!field.unread).map(field=>field.container).filter(id=>!gaps.has(id)));
  return container=>gaps.size>0 && (container===undefined || gaps.has(container) || gaps.has(undefined) && !whole.has(container));
}

// What could not be read this time stays as it was read before.
function withUnreadParts(previous:SourceEnvironment,next:SourceEnvironment):SourceEnvironment {
  const known=new Set(next.fields?.map(field=>field.id)),unread=unreadContainers(next);
  const kept=(previous.fields??[]).filter(field=>!known.has(field.id) && unread(field.container)).map(field=>closed(field)?field:{...field,unread:true as const});
  if (!kept.some(field=>field.service==='sprint')) return {...next,fields:[...next.fields??[],...kept]};
  return withPreviousSprints(previous,next,kept);
}

const withPreviousSprints=({sprints}:SourceEnvironment,next:SourceEnvironment,kept:SourceField[]):SourceEnvironment=>
  ({...next,fields:[...(next.fields??[]).map(field=>field.service==='sprint'?asField(field):field),...kept],...sprints&&{sprints}});

// One reading without the sprint field does not tell that it is closed: until that is settled, no other field takes its place.
function withAwaitedLead(previous:SourceEnvironment,next:SourceEnvironment,withdrawn:ReadonlySet<string>):SourceEnvironment {
  const lead=leadOf(previous),{openFields=[]}=next;
  if (!lead || closed(lead) || withdrawn.has(lead.id) || openFields==='all' || openFields.includes(lead.id) || next.fields?.some(field=>field.id===lead.id)) return next;
  return withPreviousSprints(previous,next,[{...lead,unread:true,awaited:true}]);
}

// A sprint field the source closed keeps its role while no other field takes it, so that its issues leave the sprints.
function withClosedLead(previous:SourceEnvironment,next:SourceEnvironment):SourceEnvironment {
  const lead=leadOf(previous)?.id;
  if (lead===undefined || leadOf(next)) return next;
  return {...next,fields:next.fields?.map(field=>field.id===lead && closed(field)?{...field,service:'sprint' as const}:field)};
}

// Withdrawn: the sprint fields known to be closed. Without it nothing waits for a second reading.
type Settings={choices?:Record<string,string>;zone?:string;withdrawn?:ReadonlySet<string>};

// The environment a transfer works with: the source's answer, the parts it left out this time, the time zone its days are shown
// in, and the user's choices. A field the user left out or put into a field of the project does not come back as sprints when the
// source starts planning by it.
export function settleEnvironment(previous:SourceEnvironment|null|undefined,next:SourceEnvironment,{choices={},zone='UTC',withdrawn}:Settings={}):SourceEnvironment {
  const whole=previous?withClosedLead(previous,next.incomplete?withUnreadParts(previous,next):next):next;
  const settled=previous && withdrawn?withAwaitedLead(previous,whole,withdrawn):whole,lead=leadOf(settled);
  const env=settled.sprints?{...settled,sprints:sprintsInZone(settled.sprints,zone)}:settled;
  if (!lead || !Object.hasOwn(choices,lead.id)) return env;
  return {...env,fields:env.fields!.map(field=>field===lead?asField(field):field),sprints:[]};
}

// Whether issues the source does not list as changed show something else now: a field was closed, opened or added, sprints come
// from another field, or a part of the source can be read that could not be before.
export function changesUnchangedIssues(previous:SourceEnvironment|null|undefined,next:SourceEnvironment) {
  if (!previous) return false;
  const before=new Map(previous.fields?.map(field=>[field.id,field]));
  return leadOf(previous)?.id!==leadOf(next)?.id || (previous.incomplete?.length??0)>(next.incomplete?.length??0) ||
    Boolean(next.fields?.some(field=>{
      const old=before.get(field.id);
      return old?closed(old)!==closed(field) || Boolean(old.awaited) && !field.awaited:field.container!==undefined;
    }));
}
