import {ApiError} from '../../core';
import type {SourceEnvironment} from './project-environment';
import type {ProjectSource,SourceProject} from './project-source';

type Choice=Record<string,string>;

function available(choice:Choice,env:SourceEnvironment|undefined) {
  return Object.entries(choice).filter(([id,column])=>env?.columns?.some(row=>row.id===id && row.selected===column));
}

// A preview has to open after a chosen column is gone, so that another one can be chosen.
export async function currentColumns(source:ProjectSource,project:SourceProject,choice:Choice|undefined) {
  if (!choice || !Object.keys(choice).length) return {columns:undefined,missing:new Set<string>()};
  const columns=Object.fromEntries(available(choice,await source.environment?.({...project,columns:choice})));
  return {columns,missing:new Set(Object.keys(choice).filter(id=>!Object.hasOwn(columns,id)))};
}

export function validateColumns(choice:Choice|undefined,env:SourceEnvironment|undefined) {
  if (choice && available(choice,env).length!==Object.keys(choice).length)
    throw new ApiError(400,'INVALID_INPUT','Reload the current source fields');
}
