import {taskcupPipeline,  taskcupUnion, taskcupRecord, taskcupNumber, offsetDateTimeCheck, urlCheck, devopsEnvironmentTypeSchema, devopsExecutionStatusSchema, devopsProviderSchema, devopsSeveritySchema,
  idSchema } from '@taskcup/shared';
import { z } from 'zod';

export const external = (length:number) => z.string().trim().min(1).max(length).regex(/^[^\p{Cc}\p{Cs}]+$/u);
const id = external(255);
const reference = external(266);
export const sequence = taskcupNumber().int().safe().nonnegative();
export const numericId = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(value=>value.length<19 || value<='9223372036854775807');
const date = z.string().check(offsetDateTimeCheck).refine(value=>Number(value.slice(0,4))>0 && Number.isFinite(Date.parse(value)));
export const httpUrl = taskcupPipeline(z.string().max(2048).check(urlCheck).transform((value,ctx)=>{
  const url = new URL(value);
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password) {
    ctx.addIssue({code:'custom',message:'Expected HTTP(S) URL without embedded credentials'});
    return z.NEVER;
  }
  url.search = '';
  url.hash = '';
  return url.href;
}));
export const jiraAssociation = z.object({associationType:external(50),values:z.array(taskcupUnion([
  reference,taskcupPipeline(taskcupNumber().int().safe().positive().transform(String)),
])).min(1).max(500)});
const associationList = z.array(jiraAssociation).max(20)
  .refine(values=>values.reduce((count,value)=>count+value.values.length,0)<=500,'Too many associations');
const refs = z.object({issueKeys:z.array(reference).max(500).optional(),associations:associationList.optional()});
export type JiraAssociations = z.output<typeof refs>;
const schemaVersion = z.literal('1.0').optional();
const commonExecution = refs.extend({
  schemaVersion,updateSequenceNumber:sequence,displayName:external(255),
  url:httpUrl,lastUpdated:date,state:devopsExecutionStatusSchema,
});
export const jiraBuild = commonExecution.extend({pipelineId:id,buildNumber:sequence}).passthrough();
export const jiraDeployment = commonExecution.extend({
  deploymentSequenceNumber:sequence,pipeline:z.object({id}),
  environment:z.object({id,displayName:external(255),type:devopsEnvironmentTypeSchema}),
}).passthrough();
const flagStatus = z.object({enabled:z.boolean(),rollout:z.object({percentage:taskcupNumber().min(0).max(100)}).optional()});
export const jiraFlag = refs.extend({
  schemaVersion,id,key:id,displayName:external(255).optional(),updateSequenceId:sequence,
  summary:z.object({url:httpUrl,status:flagStatus,lastUpdated:date}).passthrough(),
  details:z.array(z.object({environment:z.object({name:id,type:devopsEnvironmentTypeSchema}),status:flagStatus}).passthrough()).max(40).default([]),
}).passthrough();
export const jiraVulnerability = refs.extend({
  schemaVersion,id,containerId:id,updateSequenceNumber:sequence,displayName:external(255),
  url:httpUrl,lastUpdated:date,severity:z.object({level:devopsSeveritySchema}),status:z.enum(['open','closed','ignored','unknown']),
  addAssociations:associationList.optional(),removeAssociations:associationList.optional(),
  associationsUpdateSequenceNumber:sequence.optional(),associationsLastUpdated:date.optional(),
}).passthrough();

const devInfoItem = refs.extend({id:external(1024),updateSequenceId:sequence,url:httpUrl});
const person = z.object({name:external(300).optional()});
export const jiraCommit = devInfoItem.extend({
  hash:external(1024).optional(),message:z.string().max(5000).regex(/^[^\0\p{Cs}]*$/u),
  authorTimestamp:date,author:person.optional(),
});
export const jiraBranch = devInfoItem.extend({name:external(1024),lastCommit:jiraCommit.optional()});
export const jiraPull = devInfoItem.extend({
  title:external(500),lastUpdate:date,status:z.enum(['OPEN','MERGED','DECLINED','CLOSED','DRAFT']),
  author:person.optional(),reviewers:z.array(person).max(200).optional(),
});
export const jiraEntities = ['commits','branches','pullRequests'] as const;
export const jiraRepository = z.object({id:external(1024),name:id,url:httpUrl,updateSequenceId:sequence});
const repositoryInput = jiraRepository.extend({
  commits:z.array(jiraCommit.passthrough()).max(400).optional(),branches:z.array(jiraBranch.passthrough()).max(400).optional(),
  pullRequests:z.array(jiraPull.passthrough()).max(400).optional(),
}).passthrough();
export const partialRepository = jiraRepository.extend({
  commits:z.array(z.unknown()).max(400).default([]),branches:z.array(z.unknown()).max(400).default([]),
  pullRequests:z.array(z.unknown()).max(400).default([]),
});

const metadata = z.object({properties:taskcupRecord(z.string(),z.unknown()).optional(),
  providerMetadata:z.object({product:z.string().max(255)}).optional()});
export const jiraBuildPayload = metadata.extend({builds:z.array(jiraBuild).min(1).max(100)});
export const jiraDeploymentPayload = metadata.extend({deployments:z.array(jiraDeployment).min(1).max(100)});
export const jiraFlagPayload = metadata.extend({flags:z.array(jiraFlag).min(1).max(100)});
export const jiraVulnerabilityPayload = metadata.extend({vulnerabilities:z.array(jiraVulnerability).min(1).max(1000),
  operationType:z.enum(['NORMAL','SCAN','BACKFILL']).optional()});
export const jiraDevinfoPayload = metadata.extend({repositories:z.array(repositoryInput).min(1).max(100),
  operationType:z.enum(['NORMAL','BACKFILL']).optional(),preventTransitions:z.boolean().optional()});
export const jiraSender = z.object({projectId:taskcupPipeline(idSchema.transform(id=>id.toLowerCase())).optional(),provider:devopsProviderSchema.optional()}).strict();

export const jiraErrors = z.array(z.object({message:z.string()}));
export const jiraBuildKey = jiraBuild.pick({pipelineId:true,buildNumber:true}).strip();
export const jiraDeploymentKey = z.object({pipelineId:id,environmentId:id,deploymentSequenceNumber:sequence});
export const jiraUnknowns = z.object({unknownIssueKeys:z.array(z.string()),unknownAssociations:z.array(jiraAssociation)});
export const jiraBuildResult = jiraUnknowns.extend({
  acceptedBuilds:z.array(jiraBuildKey),rejectedBuilds:z.array(z.object({key:jiraBuildKey.partial(),errors:jiraErrors})),
});
export const jiraDeploymentResult = jiraUnknowns.extend({
  acceptedDeployments:z.array(jiraDeploymentKey),rejectedDeployments:z.array(z.object({key:jiraDeploymentKey.partial(),errors:jiraErrors})),
});
export const jiraFlagResult = jiraUnknowns.extend({acceptedFeatureFlags:z.array(z.string()),failedFeatureFlags:taskcupRecord(z.string(),jiraErrors)});
export const jiraVulnerabilityResult = jiraUnknowns.extend({acceptedVulnerabilities:z.array(z.string()),failedVulnerabilities:taskcupRecord(z.string(),jiraErrors)});
const entityIds = z.array(z.string()).optional();
const entityErrors = z.array(z.object({id:z.string(),errorMessages:jiraErrors})).optional();
export const jiraDevinfoResult = jiraUnknowns.extend({
  acceptedDevinfoEntities:taskcupRecord(z.string(),z.object({commits:entityIds,branches:entityIds,pullRequests:entityIds})),
  failedDevinfoEntities:taskcupRecord(z.string(),z.object({errorMessages:jiraErrors.optional(),commits:entityErrors,branches:entityErrors,pullRequests:entityErrors})),
});
