import type {SourceIssue,SourceIssueIdentity,SourceParent} from '../project-source';

type Nesting=Pick<Extract<SourceIssue,{availability:'available'}>,'parent'|'nested'|'parentLoop'|'links'>;
const withParentLink=(links:Nesting['links'],{id,key}:SourceIssueIdentity):Nesting['links']=>
  [...links,{type:{id:'parent',name:'relates'},inward:false,other:{id,key}}];

// Taskcup keeps one subtask level under a standard issue. A subtask nested deeper in the source hangs under the topmost
// task of its chain, and a link keeps its direct parent.
export function nestedUnder(top:SourceParent|null,direct:SourceIssueIdentity|null|undefined,links:Nesting['links']):Nesting {
  if (!top || !direct || direct.id===top.id) return {parent:top,links};
  return {parent:top,nested:true,links:withParentLink(links,direct)};
}

// Parents that lead back to the issue have no top: the issue stands on its own, and a link keeps its direct parent.
export function outsideLoop(id:string,direct:SourceIssueIdentity|undefined,links:Nesting['links']):Nesting {
  return {parent:null,parentLoop:true,links:direct && direct.id!==id?withParentLink(links,direct):links};
}
