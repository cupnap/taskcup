import type {ProjectSyncPreview} from '@taskcup/shared';
import type {SourceField} from './project-environment';

export type FieldChoices={targets:{id:string;name:string;kind:string}[];global:boolean;project:boolean;existing:Record<string,string>};
export function previewFields(fields:SourceField[],used:Map<string,number>,choices:FieldChoices,kindFor:(field:SourceField)=>string) {
  const values:NonNullable<ProjectSyncPreview['fields']>=[];
  for (const field of fields) {
    const kind=kindFor(field),targets=choices.targets.filter(t=>t.kind===kind);
    const suggested=choices.existing[field.id]??null;
    const service=field.service==='sprint'||field.service==='rank'||field.service==='estimate';
    const readable=field.readable!==false;
    const permitted=field.global?choices.global:choices.project;
    const asText=field.service!=='assignees' && ['unknown','people','groups','project'].includes(field.kind);
    const action=!readable?'skip':service?'service':suggested?'map':permitted?(asText?'text':'create'):'skip';
    values.push({id:field.id,name:field.name,kind,used:used.get(field.id)??0,suggested,action,
      compatible:readable&&!service?Array.from(new Set([...targets.map(t=>t.id),...suggested?[suggested]:[]])):[],
      ...!readable?{reason:'restricted'}:!permitted&&!service&&!suggested?{reason:'permission'}:!service && field.kind==='unknown'?{reason:'unsupported'}:{}});
  }
  return values.sort((a,b)=>b.used-a.used||a.name.localeCompare(b.name));
}
