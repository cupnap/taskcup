import type {SourceIssue,SourceLinkProblem} from '../project-source';
import {issueKey} from './redmine-http';

type Link=Extract<SourceIssue,{availability:'available'}>['links'][number];
type Relation={issue_id:string;issue_to_id:string;relation_type:string;delay?:number|null};

// Redmine stores a reverse relation as its forward type with swapped ends. A copy clones its original.
// The destination resolves link types by name or direction key. An issue that precedes another one blocks it: plans schedule
// a blocked issue after its blocker, without a delay between them.
const directions=new Map<string,{type:string;swap:boolean}>([
  ['relates',{type:'relates',swap:false}],['blocks',{type:'blocks',swap:false}],['blocked',{type:'blocks',swap:true}],
  ['duplicates',{type:'duplicates',swap:false}],['duplicated',{type:'duplicates',swap:true}],
  ['precedes',{type:'blocks',swap:false}],['follows',{type:'blocks',swap:true}],
  ['copied_to',{type:'clones',swap:true}],['copied_from',{type:'clones',swap:false}],
]);

export function redmineLinks(issueId:string,relations:Relation[],projectKey:string):{links:Link[];linkProblems?:SourceLinkProblem[]} {
  const links=new Map<string,Link>(),delays=new Set<string>();
  for (const relation of relations) {
    const direction=directions.get(relation.relation_type)??{type:relation.relation_type,swap:false};
    const [from,to]=direction.swap?[relation.issue_to_id,relation.issue_id]:[relation.issue_id,relation.issue_to_id];
    if (from===to || from!==issueId && to!==issueId) continue;
    const inward=to===issueId,other=inward?from:to,key=issueKey(projectKey,other);
    links.set([direction.type,inward,other].join(':'),{type:{id:direction.type,name:direction.type},inward,other:{id:other,key}});
    // Both issues list the relation and each reports the delay: the other one may never be transferred.
    if (relation.delay) delays.add((inward?'follows:':'precedes:')+key+':'+relation.delay);
  }
  return {links:[...links.values()],...delays.size && {linkProblems:[{reason:'link-delay',warnings:[...delays]}]}};
}
