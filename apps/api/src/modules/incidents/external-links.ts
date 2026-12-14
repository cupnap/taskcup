import {createHash} from 'node:crypto';
import {Controller,Inject,Post,Req,Res} from '@nestjs/common';
import {incidentExternalLinkInputSchema,issueKeySchema,issueRemoteLinkSchema} from '@taskcup/shared';
import type {Response} from 'express';
import {z} from 'zod';
import {ApiError,parse,Require,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {RemoteLinks} from '../issue-extras';
import {IssueScopeErrors} from '../issues';

const empty=z.object({}).strict();
const hosts={
  zoom:/^(?:[a-z0-9-]+\.)*zoom\.(?:us|gov)$/,
  salesforce:/^[a-z0-9.-]+\.(?:lightning\.force|my\.salesforce)\.com$/,
  zendesk:/^[a-z0-9-]+\.zendesk\.com$/,
  hubspot:/^app(?:-[a-z0-9]+)?\.hubspot\.com$/,
  serviceNow:/^[a-z0-9-]+\.service-now\.com$/,
};

function canonicalLink(input:string) {
  const url=new URL(input);
  const {origin,hostname,pathname,searchParams}=url;
  if (url.protocol!=='https:' || url.port || url.username || url.password || /[\u0000-\u0020\u007f\\]/u.test(input)) return;
  if (hosts.zoom.test(hostname) && /^\/j\/\d{9,11}\/?$/.test(pathname)) {
    const path=pathname.replace(/\/$/,'');
    return {provider:'zoom',name:'Zoom',url:origin+path};
  }
  if (hosts.salesforce.test(hostname) && /^\/lightning\/r\/[A-Za-z][A-Za-z0-9_]{0,79}\/[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?\/view\/?$/.test(pathname))
    return {provider:'salesforce',name:'Salesforce',url:origin+pathname.replace(/\/$/,'')};
  if (hosts.zendesk.test(hostname) && /^\/agent\/tickets\/[1-9]\d{0,19}\/?$/.test(pathname))
    return {provider:'zendesk',name:'Zendesk',url:origin+pathname.replace(/\/$/,'')};
  if (hosts.hubspot.test(hostname) && /^\/contacts\/[1-9]\d{0,19}\/record\/0-\d{1,3}\/[1-9]\d{0,19}\/?$/.test(pathname))
    return {provider:'hubspot',name:'HubSpot',url:origin+pathname.replace(/\/$/,'')};
  const id=searchParams.get('sys_id');
  if (hosts.serviceNow.test(hostname) && pathname==='/incident.do' && id && /^[a-f0-9]{32}$/i.test(id))
    return {provider:'servicenow',name:'ServiceNow',url:origin+pathname+'?sys_id='+id.toLowerCase()};
}

@Controller('issues/:issueKey/incidents/external-links')
@Require('issue-extras.remote-links.edit','issueKey')
@IssueScopeErrors()
export class IncidentExternalLinks {
  constructor(@Inject(RemoteLinks) private readonly links:RemoteLinks) {}

  @Post() @ApiResponse(issueRemoteLinkSchema) @ApiAdditionalResponse({status:200,schema:issueRemoteLinkSchema},400,409)
  async attach(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) key:string,
    @ApiBody(incidentExternalLinkInputSchema) body:unknown,@ApiQuery(empty) query:unknown,@Res({passthrough:true}) res:Response) {
    parse(empty,query);
    const target=canonicalLink(parse(incidentExternalLinkInputSchema,body).url);
    if (!target) throw new ApiError(400,'INVALID_INPUT','Expected a supported meeting or record URL');
    const fingerprint=createHash('sha256').update(target.url).digest('hex');
    const result=await this.links.upsert(req.actor,key,{
      globalId:'integration:'+target.provider+':'+fingerprint,
      application:{name:target.name,type:'taskcup.integration.'+target.provider},
      object:{title:target.name,url:target.url},
    });
    res.status(result.status);
    return result.link;
  }
}
