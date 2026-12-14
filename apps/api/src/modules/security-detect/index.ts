import {Controller,Delete,Get,Header,HttpCode,Inject,Module,Patch,Post,Put,Req} from '@nestjs/common';
import {
  attachmentScanRetrySchema,detectionAlertSchema,detectionAuditActivitySchema,detectionCapabilitiesSchema,detectionDetailSchema,
  detectionHistorySchema,detectionQuerySchema,detectionRuleInputSchema,detectionRuleSchema,detectionRuleUpdateSchema,
  detectionSettingsInputSchema,detectionSettingsSchema,detectionUpdateSchema,idSchema,pageResultSchema,pageSchema,retroscanCancelSchema,retroscanInputSchema,
  retroscanSchema,type AttachmentScanMark,
} from '@taskcup/shared';
import {Require,UnscopedParams,parse,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {featureModule as IssuesModule,registerIssueExtension,selectedAttachmentCount} from '../issues';
import {featureModule as MailModule} from '../mail';
import {SecurityDetect} from './alerts';
import {AttachmentDlp} from './attachment-dlp';
import {SecurityDetectionWorker} from './correlation';
import {SecurityDetectDelivery} from './delivery';
import {SecurityDetectRetention} from './retention';
import {SecurityDetectSettings} from './settings';
import {extractorConfigured} from './extract/extract';
import {geoipConfigured} from './geo';
import {ocrConfigured} from './ocr';
import {RetroscanWorker,SecurityDetectRetroscans} from './retroscan';
import {SecurityDetectRules} from './rules';
import {AttachmentScanQueue} from './scan-queue';

// Attachments that could not be fully checked carry a visible mark with the reason.
registerIssueExtension({key:'attachmentScans',readAction:'issue.view',present:async (issues,_actor,client)=>{
  const candidates = issues.filter(issue => !(selectedAttachmentCount in issue) || issue[selectedAttachmentCount] !== 0);
  if (!candidates.length) return new Map();
  const {rows} = await client.query<{
    issue_id:string;attachment_id:string;reason:AttachmentScanMark['reason'];pages_checked:number|null;pages_total:number|null;
  }>(
    `SELECT issue_id,attachment_id,reason,pages_checked,pages_total FROM security_detect_attachment_scans
      WHERE issue_id=ANY($1::uuid[]) AND status='unscanned' AND reason<>'deleted'`,
    [candidates.map(issue=>issue.id)]);
  const marks = new Map<string,Record<string,AttachmentScanMark>>();
  for (const row of rows) {
    const pages = row.pages_checked!==null && row.pages_total!==null ? {checked:row.pages_checked,total:row.pages_total} : undefined;
    marks.set(row.issue_id,{...marks.get(row.issue_id),[row.attachment_id]:{status:'unscanned',reason:row.reason,...(pages && {pages})}});
  }
  return marks;
}});

@Require('security-detect.view')
@Controller('admin/security-detect')
class SecurityDetectController {
  constructor(@Inject(SecurityDetect) private readonly alerts:SecurityDetect,@Inject(SecurityDetectSettings) private readonly settings:SecurityDetectSettings,
    @Inject(SecurityDetectRules) private readonly rules:SecurityDetectRules,
    @Inject(SecurityDetectRetroscans) private readonly retroscans:SecurityDetectRetroscans,
    @Inject(AttachmentScanQueue) private readonly scans:AttachmentScanQueue) {}

  @Get('alerts') @Header('Cache-Control','no-store') @ApiResponse(pageResultSchema(detectionAlertSchema))
  list(@Req() req:ActorRequest,@ApiQuery(detectionQuerySchema) query:unknown) {
    return this.alerts.list(req.actor,parse(detectionQuerySchema,query));
  }

  @Get('alerts/:alertId') @Header('Cache-Control','no-store') @UnscopedParams('alertId')
  @ApiResponse(detectionDetailSchema) @ApiAdditionalResponse(404)
  detail(@Req() req:ActorRequest,@ApiParam('alertId',idSchema) id:string) {
    return this.alerts.detail(req.actor,parse(idSchema,id));
  }

  @Get('alerts/:alertId/timeline') @Header('Cache-Control','no-store') @UnscopedParams('alertId')
  @ApiResponse(pageResultSchema(detectionHistorySchema)) @ApiAdditionalResponse(404)
  timeline(@Req() req:ActorRequest,@ApiParam('alertId',idSchema) id:string,@ApiQuery(pageSchema) query:unknown) {
    return this.alerts.timeline(req.actor,parse(idSchema,id),parse(pageSchema,query));
  }

  @Get('alerts/:alertId/audit') @Header('Cache-Control','no-store') @UnscopedParams('alertId')
  @ApiResponse(pageResultSchema(detectionAuditActivitySchema)) @ApiAdditionalResponse(404)
  audit(@Req() req:ActorRequest,@ApiParam('alertId',idSchema) id:string,@ApiQuery(pageSchema) query:unknown) {
    return this.alerts.audit(req.actor,parse(idSchema,id),parse(pageSchema,query));
  }

  @Require('security-detect.manage') @Patch('alerts/:alertId') @UnscopedParams('alertId')
  @ApiResponse(detectionAlertSchema) @ApiAdditionalResponse(404,409)
  update(@Req() req:ActorRequest,@ApiParam('alertId',idSchema) id:string,@ApiBody(detectionUpdateSchema) body:unknown) {
    return this.alerts.update(req.actor,parse(idSchema,id),parse(detectionUpdateSchema,body));
  }

  @Get('capabilities') @Header('Cache-Control','no-store') @ApiResponse(detectionCapabilitiesSchema)
  capabilities() {
    return {geoip:geoipConfigured(),ocr:ocrConfigured(),documents:extractorConfigured()};
  }

  @Get('rules') @Header('Cache-Control','no-store') @ApiResponse(pageResultSchema(detectionRuleSchema))
  rulesPage(@ApiQuery(pageSchema) query:unknown) {
    return this.rules.list(parse(pageSchema,query));
  }

  @Require('security-detect.manage') @Post('rules') @ApiResponse(detectionRuleSchema) @ApiAdditionalResponse(400)
  createRule(@ApiBody(detectionRuleInputSchema) body:unknown) {
    return this.rules.create(parse(detectionRuleInputSchema,body));
  }

  @Require('security-detect.manage') @Put('rules/:ruleId') @UnscopedParams('ruleId')
  @ApiResponse(detectionRuleSchema) @ApiAdditionalResponse(404,409)
  updateRule(@ApiParam('ruleId',idSchema) id:string,@ApiBody(detectionRuleUpdateSchema) body:unknown) {
    return this.rules.update(parse(idSchema,id),parse(detectionRuleUpdateSchema,body));
  }

  @Require('security-detect.manage') @Delete('rules/:ruleId') @HttpCode(204) @UnscopedParams('ruleId') @ApiAdditionalResponse(404)
  async deleteRule(@ApiParam('ruleId',idSchema) id:string) {
    await this.rules.remove(parse(idSchema,id));
  }

  @Get('retroscans') @Header('Cache-Control','no-store') @ApiResponse(pageResultSchema(retroscanSchema))
  retroscanPage(@ApiQuery(pageSchema) query:unknown) {
    return this.retroscans.list(parse(pageSchema,query));
  }

  @Get('retroscans/:retroscanId') @Header('Cache-Control','no-store') @UnscopedParams('retroscanId')
  @ApiResponse(retroscanSchema) @ApiAdditionalResponse(404)
  retroscan(@ApiParam('retroscanId',idSchema) id:string) {
    return this.retroscans.get(parse(idSchema,id));
  }

  @Require('security-detect.manage') @Post('retroscans') @ApiResponse(retroscanSchema) @ApiAdditionalResponse(404,409)
  startRetroscan(@Req() req:ActorRequest,@ApiBody(retroscanInputSchema) body:unknown) {
    return this.retroscans.start(req.actor,parse(retroscanInputSchema,body).projectId);
  }

  @Require('security-detect.manage') @Patch('retroscans/:retroscanId') @UnscopedParams('retroscanId')
  @ApiResponse(retroscanSchema) @ApiAdditionalResponse(404,409)
  cancelRetroscan(@ApiParam('retroscanId',idSchema) id:string,@ApiBody(retroscanCancelSchema) body:unknown) {
    return this.retroscans.cancel(parse(idSchema,id),parse(retroscanCancelSchema,body).version);
  }

  @Require('security-detect.manage') @Post('attachment-scans/:attachmentId/retry') @HttpCode(202)
  @UnscopedParams('attachmentId') @ApiResponse(attachmentScanRetrySchema) @ApiAdditionalResponse(400,404,409)
  retryAttachmentScan(@Req() req:ActorRequest,@ApiParam('attachmentId',idSchema) id:string) {
    return this.scans.retry(req.actor,parse(idSchema,id));
  }

  @Get('settings') @Header('Cache-Control','no-store') @ApiResponse(detectionSettingsSchema)
  getSettings() {
    return this.settings.read();
  }

  @Require('security-detect.manage') @Put('settings')
  @ApiResponse(detectionSettingsSchema) @ApiAdditionalResponse(404,409)
  updateSettings(@Req() req:ActorRequest,@ApiBody(detectionSettingsInputSchema) body:unknown) {
    return this.settings.save(req.actor,parse(detectionSettingsInputSchema,body));
  }
}

@Module({imports:[IssuesModule,MailModule],controllers:[SecurityDetectController],
  providers:[SecurityDetect,SecurityDetectSettings,SecurityDetectionWorker,SecurityDetectRetention,SecurityDetectDelivery,AttachmentDlp,
    AttachmentScanQueue,SecurityDetectRules,SecurityDetectRetroscans,RetroscanWorker]})
export class featureModule {}

export {SecurityDetect,securityAlertVisibility} from './alerts';
