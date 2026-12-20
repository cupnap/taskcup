import {z} from 'zod';
import type {SourceIssueIdentity,SourceParent,SourceProject,SourceRenderContext} from '../project-source';
import {connection,invalid,nextCursor,pageInfoFields,type LinearClient} from './linear-http';
import {ancestorDepth,ancestorShape,ancestry,connectionFields,type Ancestor,type ConnectionField,type IssueNode} from './linear-issue-shape';

type Nodes<F extends ConnectionField>=z.output<typeof connectionFields[F]['shape']>[];
export type CompleteIssue={node:IssueNode;labels:string[];relations:Nodes<'relations'>;inverseRelations:Nodes<'inverseRelations'>;
  comments:string[];attachments:number;parent:SourceParent|null;directParent?:SourceIssueIdentity;parentLoop?:true};

const ancestorQuery=`query LinearAncestors($id: String!) { issue(id: $id) { id identifier trashed team { id } ${ancestry(ancestorDepth)} } }`;
const maxDepth=1000;

type Page<T>={nodes:T[];pageInfo:{hasNextPage:boolean;endCursor:string|null}};
async function remaining<T>(client:LinearClient,id:string,field:ConnectionField,shape:z.ZodType<T>,first:Page<T>,
  context:SourceRenderContext) {
  const nodes=[...first.nodes];
  const document=`query LinearIssueConnection($id: String!, $after: String) {
  issue(id: $id) { items: ${field}(first: 100, after: $after) { nodes { ${connectionFields[field].selection} } ${pageInfoFields} } }
}`;
  const response=z.object({issue:z.object({items:connection(shape)})});
  const seen=new Set<string>();
  for (let after=nextCursor(first.pageInfo,null);after!==null && !context.listOnly?.();) {
    if (seen.has(after)) throw invalid();
    seen.add(after);
    const page:Page<T>=(await client.query(document,{id,after},response,true)).issue.items;
    nodes.push(...page.nodes);
    after=nextCursor(page.pageInfo,after);
  }
  return nodes;
}

// Linear nests sub-issues without a depth limit. Taskcup keeps one subtask level under a standard issue:
// a nested sub-issue moves under its topmost ancestor in the same team and keeps a link to its direct parent.
// A trashed ancestor is not transferred, so the chain goes past it. Parents above the issue may form a loop: the chain then
// ends at the first issue met twice.
async function placement(client:LinearClient,project:SourceProject,node:IssueNode) {
  const chain:SourceIssueIdentity[]=[];
  let outside:SourceParent|null=null;
  const seen=new Set([node.id]);
  let current:Ancestor|null=node.parent;
  while (current) {
    if (current.id===node.id) return {parent:null,directParent:chain[0],parentLoop:true as const};
    if (seen.has(current.id)) {
      const {id}=current;
      return {parent:chain.find(row=>row.id===id)??chain.at(-1)??null,directParent:chain[0]};
    }
    if (seen.size>maxDepth) throw invalid();
    if (!current.identifier || !current.team) {
      const expected=current.id;
      current=(await client.query(ancestorQuery,{id:expected},z.object({issue:ancestorShape}))).issue;
      if (current.id!==expected || !current.identifier || !current.team) throw invalid();
      continue;
    }
    seen.add(current.id);
    if (!current.trashed) {
      const identity={id:current.id,key:current.identifier};
      if (current.team.id!==project.id) {
        outside={...identity,outside:true};
        break;
      }
      chain.push(identity);
    }
    current=current.parent??null;
  }
  return {parent:chain.at(-1)??outside,directParent:chain[0]};
}

export async function completeLinearIssue(client:LinearClient,project:SourceProject,node:IssueNode,context:SourceRenderContext):Promise<CompleteIssue> {
  const all=<F extends ConnectionField>(field:F)=>remaining(client,node.id,field,connectionFields[field].shape as unknown as z.ZodType<Nodes<F>[number]>,
    node[field] as Page<Nodes<F>[number]>,context);
  return {node,...await placement(client,project,node),
    labels:(await all('labels')).map(label=>label.name),relations:await all('relations'),inverseRelations:await all('inverseRelations'),
    comments:(await all('comments')).map(comment=>comment.body),attachments:(await all('attachments')).length};
}
