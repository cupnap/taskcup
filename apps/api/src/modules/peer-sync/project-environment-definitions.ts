import {canonicalJson} from '@taskcup/shared';
import type {SourceEnvironment} from './project-environment';

const kinds=['statuses','fields','components'] as const;
// What issues say about themselves where the catalogue says nothing: some sources describe a field or a status next to its value.
export type SourceDefinitions=Pick<SourceEnvironment,(typeof kinds)[number]>;

function replaced<T extends {id:string}>(known:T[]|undefined,found:T[]|undefined) {
  if (!found?.length) return known;
  const rows=new Map(known?.map(row=>[row.id,row]));
  const changed=found.filter(row=>canonicalJson(rows.get(row.id)??null)!==canonicalJson(row));
  for (const row of changed) rows.set(row.id,row);
  return changed.length?[...rows.values()]:known;
}

// Returns the same object when the definitions say nothing new.
export function withDefinitions<E extends SourceEnvironment>(env:E,found:SourceDefinitions|undefined):E {
  if (!found) return env;
  const next={...env,statuses:replaced(env.statuses,found.statuses),fields:replaced(env.fields,found.fields),components:replaced(env.components,found.components)};
  return kinds.every(kind=>next[kind]===env[kind])?env:next;
}

// What a page of issues told. A field unknown when the page was read is known from issues alone.
export const told=(shown:SourceEnvironment|undefined,found:SourceDefinitions|undefined)=>found && {...found,
  fields:found.fields?.map(field=>shown?.fields?.some(known=>known.id===field.id)?field:{...field,fromIssues:true as const})};

// What it may add to the catalogue. A field the source left out of its list is not listed again by an issue that still shows it,
// see settleUnlistedFields.
export const brought=(env:SourceEnvironment,found:SourceDefinitions|undefined)=>found && {...found,
  fields:found.fields?.filter(field=>field.fromIssues || env.fields?.some(known=>known.id===field.id))};

// A catalogue read after the issues is newer than what they say and takes from them only what it lacks: an entry or, when it was
// read in part, a choice of a field.
export function withMissing(env:SourceEnvironment,found:SourceDefinitions|undefined):SourceEnvironment {
  const lacking=<T extends {id:string}>(known:T[]|undefined,rows:T[]|undefined)=>rows?.filter(row=>!known?.some(entry=>entry.id===row.id));
  const chosen=!env.partial?[]:(env.fields??[]).flatMap(field=>{
    const options=lacking(field.options,found?.fields?.find(row=>row.id===field.id)?.options);
    return options?.length?[{...field,options:[...field.options??[],...options]}]:[];
  });
  return withDefinitions(env,found && {statuses:lacking(env.statuses,found.statuses),fields:[...lacking(env.fields,found.fields)??[],...chosen],
    components:lacking(env.components,found.components)});
}

// A catalogue read in part leaves what it knew before as it was: an absent entry may belong to the part it did not read. A field
// only issues have named was never in the list, so its absence there says nothing.
export function withKnownParts(previous:SourceEnvironment|null|undefined,next:SourceEnvironment):SourceEnvironment {
  if (!previous) return next;
  if (!next.partial) return withMissing(next,{fields:previous.fields?.filter(field=>field.fromIssues)});
  return {...next,...withDefinitions<SourceDefinitions>({statuses:previous.statuses,fields:previous.fields,
    components:previous.components?.map(component=>({...component,archived:true}))},next)};
}
