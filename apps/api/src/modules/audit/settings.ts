import {Controller,Get,Inject,Put,Req} from '@nestjs/common';
import {auditAreaSchema,auditCoverageSchema,auditSettingsSchema,type AuditSettings,type DetectionFactor} from '@taskcup/shared';
import {ApiError,Database,Require,parse,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiResponse} from '../../core/api-schema';
import {appendAudit,auditContext} from '../../core/audit';

const columns = 'version,coverage,stream_enabled AS "streamEnabled"';
const rank = (level:string) => auditCoverageSchema.options.indexOf(level as AuditSettings['coverage']['security']);

function reduction(before:AuditSettings,after:AuditSettings) {
  const factors = new Set<DetectionFactor>();
  const changes:string[] = [];
  for (const area of auditAreaSchema.options) {
    const level = after.coverage[area];
    const previous = before.coverage[area] ?? 'advanced';
    if (rank(level)<rank(previous)) { factors.add('auditCoverage'); changes.push(area+': '+previous+' → '+level); }
  }
  if (before.streamEnabled && !after.streamEnabled) { factors.add('auditStream'); changes.push('stream: on → off'); }
  return {factors:[...factors],summary:changes.join('; ').slice(0,120)};
}

@Controller('admin/audit/settings')
export class AuditSettingsController {
  constructor(@Inject(Database) private readonly db:Database) {}

  @Require('audit.view') @Get() @ApiResponse(auditSettingsSchema)
  async settings() {
    return (await this.db.pool.query<AuditSettings>(`SELECT ${columns} FROM audit_settings WHERE singleton`)).rows[0]!;
  }

  @Require('audit.manage') @Put() @ApiResponse(auditSettingsSchema)
  @ApiAdditionalResponse(409)
  update(@Req() req:ActorRequest,@ApiBody(auditSettingsSchema) body:unknown) {
    const input = parse(auditSettingsSchema,body);
    return this.db.transaction(async tx=>{
      const {rows:[before]} = await tx.client.query<AuditSettings>(
        `SELECT ${columns} FROM audit_settings WHERE singleton AND version=$1 FOR UPDATE`,[input.version]);
      if (!before) throw new ApiError(409,'CONFLICT','Audit settings have changed');
      const {rows:[updated]} = await tx.client.query<AuditSettings>(`
        UPDATE audit_settings SET version=version+1,coverage=$2,stream_enabled=$3
        WHERE singleton AND version=$1 RETURNING ${columns}`,[input.version,input.coverage,input.streamEnabled]);
      tx.publish({type:'audit.settings.changed',payload:{version:updated!.version}});
      const reduced = reduction(before,updated!);
      const context = auditContext.getStore();
      if (reduced.factors.length) {
        // The reduction stays visible even when it removes this area from the journal.
        if (context) await appendAudit(tx.client,null,{...context,level:'base',subject:{event:'auditCoverageReduced',name:reduced.summary}});
        tx.publish({type:'security-detect.activity',payload:{id:req.actor.id,kind:'controlsWeakened',count:1,factors:reduced.factors}});
      }
      return updated!;
    });
  }
}
