import type {SourceIssue} from '../project-source';
import {issueKey} from './redmine-http';

type Link=Extract<SourceIssue,{availability:'available'}>['links'][number];
type Relation={issue_id:string;issue_to_id:string;relation_type:string};

// Redmine stores a reverse relation as its forward type with swapped ends. A copy clones its original.
// The destination resolves link types by name or direction key; precedes and follows have no counterpart there.
const directions=new Map<string,{type:string;swap:boolean}>([
  ['relates',{type:'relates',swap:false}],['blocks',{type:'blocks',swap:false}],['blocked',{type:'blocks',swap:true}],
  ['duplicates',{type:'duplicates',swap:false}],['duplicated',{type:'duplicates',swap:true}],
  ['precedes',{type:'precedes',swap:false}],['follows',{type:'precedes',swap:true}],
  ['copied_to',{type:'clones',swap:true}],['copied_from',{type:'clones',swap:false}],
]);

export function redmineLinks(issueId:string,relations:Relation[],projectKey:string):Link[] {
  return relations.flatMap(relation=>{
    const direction=directions.get(relation.relation_type)??{type:relation.relation_type,swap:false};
    const [from,to]=direction.swap?[relation.issue_to_id,relation.issue_id]:[relation.issue_id,relation.issue_to_id];
    if (from===to || from!==issueId && to!==issueId) return [];
    const other=from===issueId?to:from;
    return [{type:{id:direction.type,name:direction.type},inward:to===issueId,other:{id:other,key:issueKey(projectKey,other)}}];
  });
}
