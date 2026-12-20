import {z} from 'zod';
import {connection,linearId,pageInfoFields,personShape,timestamp,userFields} from './linear-http';

// https://github.com/linear/linear/blob/master/packages/sdk/src/schema.graphql (type Issue)
export const nestedPage=25;
export const ancestorDepth=4;
export const identifierShape=z.string().min(1).max(255).regex(/^[^\0\p{Cc}]+$/u);
const reference=z.object({id:linearId});
const commentNode=z.object({id:linearId,body:z.string()});
const issueReference=z.object({id:linearId,identifier:identifierShape});

export type Ancestor={id:string;identifier?:string;team?:{id:string};trashed?:boolean|null;parent?:Ancestor|null};
export const ancestorShape:z.ZodType<Ancestor>=z.lazy(()=>z.object({id:linearId,identifier:identifierShape.optional(),
  team:reference.optional(),trashed:z.boolean().nullish(),parent:ancestorShape.nullable().optional()}));
// Four complete ancestors and the identity of the fifth show whether another lookup is needed.
export const ancestry=(depth:number):string=>depth?`parent { id identifier trashed team { id } ${ancestry(depth-1)} }`:'parent { id }';

export const labelNode=z.object({id:linearId,name:z.string()});
export const relationNode=z.object({id:linearId,type:z.string().min(1).max(64),relatedIssue:issueReference});
export const inverseRelationNode=z.object({id:linearId,type:z.string().min(1).max(64),issue:issueReference});
export const connectionFields={
  labels:{selection:'id name',shape:labelNode},
  relations:{selection:'id type relatedIssue { id identifier }',shape:relationNode},
  inverseRelations:{selection:'id type issue { id identifier }',shape:inverseRelationNode},
  // Comment bodies show the files the comments embed.
  comments:{selection:'id body',shape:commentNode},
  attachments:{selection:'id',shape:reference},
} as const;
export type ConnectionField=keyof typeof connectionFields;

export const issueSelection=`id identifier title description priority estimate dueDate createdAt updatedAt trashed
  team { id } state { id name type } creator { ${userFields} } assignee { ${userFields} } ${ancestry(ancestorDepth)}
  cycle { id } project { id } projectMilestone { id }
  ${Object.entries(connectionFields).map(([field,{selection}])=>`${field}(first: ${nestedPage}) { nodes { ${selection} } ${pageInfoFields} }`).join('\n  ')}`;

export const issueShape=z.object({
  id:linearId,identifier:identifierShape,title:z.string(),description:z.string().nullable(),priority:z.number().int().min(0).max(4),
  estimate:z.number().finite().nullable(),dueDate:z.string().date().nullable(),createdAt:timestamp,updatedAt:timestamp,trashed:z.boolean().nullable(),
  team:reference,state:z.object({id:linearId,name:z.string().min(1).max(255),type:z.string()}),
  creator:personShape.nullable(),assignee:personShape.nullable(),parent:ancestorShape.nullable(),
  cycle:reference.nullable(),project:reference.nullable(),projectMilestone:reference.nullable(),
  labels:connection(labelNode),relations:connection(relationNode),inverseRelations:connection(inverseRelationNode),
  comments:connection(commentNode),attachments:connection(reference),
});
export type IssueNode=z.output<typeof issueShape>;
