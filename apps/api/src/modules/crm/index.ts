import {Controller,Delete,Get,Header,HttpCode,Inject,Module,Patch,Post,Req,Res} from '@nestjs/common';
import {taskcupPipeline, taskcupUnion,
  taskcupRecord, crmConnectionEditSchema,crmConnectionInputSchema,crmConnectionSchema,crmFeedbackReceiptSchema,crmFeedbackSchema,
  crmImportInputSchema,crmImportSchema,crmRetryInputSchema,crmRetryResultSchema,crmWaitingDeliverySchema,
  crmVersionSchema,idSchema,pageResultSchema,pageSchema,searchPageSchema,
} from '@taskcup/shared';
import {z} from 'zod';
import type {Request,Response} from 'express';
import {ApiError,parse,Require,SignedPublic,UnscopedParams,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiQuery,ApiRequestHeaders,ApiRequestMedia,ApiResponse} from '../../core/api-schema';
import {featureModule as EcosystemJobsModule} from '../ecosystem-jobs';
import {featureModule as IssueExtrasModule} from '../issue-extras';
import {featureModule as IssuesModule} from '../issues';
import {SecretsModule} from '../secrets';
import {CrmDeliveries} from './deliveries';
import {CrmFeedbackWorker} from './feedback';
import {CrmSettings,crmManage} from './settings';
import {salesforceAck} from './salesforce-soap';
import {CrmRecords} from './records';
import {CrmRetention,CrmWorker} from './worker';

const empty=z.object({}).strict();
const hookQuery=empty.extend({key:z.string().max(256).optional().describe('Endpoint key for Salesforce Outbound Messaging SOAP')});
const soapRequest=z.string().describe('Salesforce Outbound Messaging notifications envelope for Case (Id, Status, LastModifiedDate)');
const soapAck=z.string().describe('Salesforce Outbound Messaging notificationsResponse envelope with Ack=true');
const versionQuery=z.object({
  version:taskcupPipeline(taskcupPipeline(z.string().regex(/^[1-9]\d{0,9}$/).transform(Number)).pipe(crmVersionSchema)),
}).strict();
const uuid=(value:string)=>parse(idSchema,value).toLowerCase();
const crmActor=z.object({id:idSchema,name:z.string()});

@Controller('projects/:projectId/crm')
@Require(crmManage,'projectId')
class CrmController {
  constructor(@Inject(CrmSettings) private readonly settings:CrmSettings,@Inject(CrmRecords) private readonly records:CrmRecords,
    @Inject(CrmFeedbackWorker) private readonly feedback:CrmFeedbackWorker,@Inject(CrmDeliveries) private readonly deliveries:CrmDeliveries) {}

  @Get('connections') @Header('Cache-Control','no-store') @ApiResponse(pageResultSchema(crmConnectionSchema))
  list(@ApiParam('projectId',idSchema) projectId:string,@ApiQuery(searchPageSchema) query:unknown) {
    return this.settings.list(uuid(projectId),query);
  }

  @Get('actors') @Header('Cache-Control','no-store') @ApiResponse(pageResultSchema(crmActor))
  actors(@ApiParam('projectId',idSchema) projectId:string,@ApiQuery(searchPageSchema) query:unknown) {
    return this.settings.actors(uuid(projectId),query);
  }

  @Post('connections') @Header('Cache-Control','no-store') @ApiResponse(crmConnectionSchema) @ApiAdditionalResponse(409)
  create(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,
    @ApiBody(crmConnectionInputSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.settings.create(req.actor,uuid(projectId),parse(crmConnectionInputSchema,body));
  }

  @Patch('connections/:crmConnectionId') @UnscopedParams('crmConnectionId')
  @Header('Cache-Control','no-store') @ApiResponse(crmConnectionSchema) @ApiAdditionalResponse(409)
  edit(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,
    @ApiParam('crmConnectionId',idSchema) connectionId:string,@ApiBody(crmConnectionEditSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.settings.edit(req.actor,uuid(projectId),uuid(connectionId),parse(crmConnectionEditSchema,body));
  }

  @Delete('connections/:crmConnectionId') @UnscopedParams('crmConnectionId') @HttpCode(204) @ApiAdditionalResponse(409)
  remove(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,
    @ApiParam('crmConnectionId',idSchema) connectionId:string,@ApiQuery(versionQuery) query:unknown) {
    return this.settings.remove(req.actor,uuid(projectId),uuid(connectionId),parse(versionQuery,query).version);
  }

  @Post('connections/:crmConnectionId/imports') @UnscopedParams('crmConnectionId')
  @Require('crm.use','projectId')
  @HttpCode(202) @Header('Cache-Control','no-store') @ApiResponse(crmImportSchema) @ApiAdditionalResponse(409,429)
  submit(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,
    @ApiParam('crmConnectionId',idSchema) connectionId:string,@ApiBody(crmImportInputSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const data=parse(crmImportInputSchema,body);
    return this.records.submit(req.actor,uuid(projectId),uuid(connectionId),data.recordId,data.issueKey);
  }

  @Post('connections/:crmConnectionId/changes') @UnscopedParams('crmConnectionId')
  @HttpCode(202) @Header('Cache-Control','no-store') @ApiResponse(crmFeedbackReceiptSchema) @ApiAdditionalResponse(429)
  receiveFeedback(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,
    @ApiParam('crmConnectionId',idSchema) connectionId:string,@ApiBody(crmFeedbackSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.feedback.submit(req.actor,uuid(projectId),uuid(connectionId),parse(crmFeedbackSchema,body));
  }

  @Get('deliveries') @Header('Cache-Control','no-store') @ApiResponse(pageResultSchema(crmWaitingDeliverySchema))
  waiting(@ApiParam('projectId',idSchema) projectId:string,@ApiQuery(pageSchema) query:unknown) {
    return this.deliveries.waiting(uuid(projectId),query);
  }

  @Post('deliveries/retry') @HttpCode(200) @Header('Cache-Control','no-store') @ApiResponse(crmRetryResultSchema)
  retry(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,@ApiBody(crmRetryInputSchema) body:unknown,
    @ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.deliveries.retry(req.actor,uuid(projectId),parse(crmRetryInputSchema,body).ids?.map(id=>id.toLowerCase()));
  }

  @Get('imports') @Header('Cache-Control','no-store') @ApiResponse(pageResultSchema(crmImportSchema))
  imports(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,@ApiQuery(pageSchema) query:unknown) {
    return this.records.list(req.actor,uuid(projectId),query);
  }

  @Get('imports/:crmRecordId') @UnscopedParams('crmRecordId')
  @Require('crm.use','projectId')
  @Header('Cache-Control','no-store') @ApiResponse(crmImportSchema)
  importState(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,
    @ApiParam('crmRecordId',idSchema) recordId:string,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.records.detail(req.actor,uuid(projectId),uuid(recordId));
  }
}

@Controller('crm/hooks')
class CrmHookController {
  constructor(@Inject(CrmFeedbackWorker) private readonly feedback:CrmFeedbackWorker) {}

  @Post(':crmConnectionId') @SignedPublic() @UnscopedParams('crmConnectionId') @HttpCode(202) @Header('Cache-Control','no-store')
  @ApiRequestHeaders({
    'x-hubspot-signature-v3':z.string().optional().describe('HubSpot v3 signature'),
    'x-hubspot-request-timestamp':z.string().optional().describe('HubSpot request time, Unix milliseconds'),
    'x-zendesk-webhook-signature':z.string().optional().describe('Zendesk webhook signature'),
    'x-zendesk-webhook-signature-timestamp':z.string().optional().describe('Zendesk webhook timestamp'),
    'x-taskcup-crm-timestamp':z.string().optional().describe('ServiceNow or Salesforce relay, Unix time in seconds'),
    'x-taskcup-crm-signature':z.string().optional().describe('ServiceNow or Salesforce relay, sha256=<hex> of HMAC over timestamp, period and raw body'),
  })
  @ApiRequestMedia({'text/xml':soapRequest,'application/xml':soapRequest})
  @ApiAdditionalResponse({status:200,media:'text/xml',schema:soapAck},400,401,415,429)
  @ApiResponse(z.object({accepted:z.literal(true)}))
  async receive(@Req() req:Request,@Res() res:Response,
    @ApiParam('crmConnectionId',idSchema) id:string,
    @ApiBody(taskcupUnion([z.array(taskcupRecord(z.string(),z.unknown())).max(100),taskcupRecord(z.string(),z.unknown())])) raw:unknown,
    @ApiQuery(hookQuery) query:unknown) {
    const soap=req.is(['text/xml','application/xml']);
    const key=soap?parse(hookQuery,query).key:undefined;
    if (!soap) parse(empty,query);
    if ((!req.is('application/json')&&!soap) || !Buffer.isBuffer(raw))
      throw new ApiError(415,'UNSUPPORTED_MEDIA_TYPE','Expected JSON or Salesforce Outbound Messaging XML');
    const accepted=await this.feedback.receiveNative(uuid(id),name=>req.get(name),raw,soap?{key:key??''}:undefined);
    if (soap) res.status(200).type('text/xml').send(salesforceAck);
    else res.status(202).json(accepted);
  }
}

@Module({imports:[EcosystemJobsModule,IssueExtrasModule,IssuesModule,SecretsModule],
  controllers:[CrmController,CrmHookController],providers:[CrmSettings,CrmRecords,CrmWorker,CrmFeedbackWorker,CrmRetention,CrmDeliveries]})
export class featureModule {}
