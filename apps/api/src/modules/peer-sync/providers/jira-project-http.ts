import {z} from 'zod';
import {identifier} from './source-http';
import {sourcePerson} from './source-people';

export const jiraProjectId=z.string().regex(/^[1-9]\d{0,18}$/u);
export const scope=z.object({project:z.object({id:jiraProjectId}),security:z.unknown().optional()});
export const projectShape=z.object({id:jiraProjectId,key:z.string().regex(/^[A-Z][A-Z0-9_]*$/u).max(250),name:identifier});
export const identity=z.object({id:jiraProjectId,key:z.string().regex(/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/u).max(266)});
export const personShape=z.object({accountId:identifier,displayName:identifier.nullish(),active:z.boolean().nullish(),emailAddress:z.string().email().or(z.literal('')).nullish()})
  .transform(({accountId:id,displayName:name,emailAddress,active})=>sourcePerson({id,names:[name],email:emailAddress,active:active??false}));
