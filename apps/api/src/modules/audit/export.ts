import {Controller,Get,Header,Inject,Req,Res,StreamableFile} from '@nestjs/common';
import type {Response} from 'express';
import {z} from 'zod';
import {auditEntrySchema,auditExportQuerySchema} from '@taskcup/shared';
import {Database,Require,parse,type ActorRequest} from '../../core';
import {chargeRead,ManualReadQuota} from '../../core/api-admission';
import {ApiQuery,ApiResponse,ApiResponseMedia} from '../../core/api-schema';
import {appendAudit,auditActor,clientFamily} from '../../core/audit';
import {clientAddress} from '../../core/client-address';
import {csvCell} from '../../core/csv';
import {positiveSetting} from '../../core/token-admission';
import {auditEntries,type StoredAuditEntry} from './entries';

const fields = ['id','at','area','level','action','event','outcome','actorId','via','credentialId',
  'oauthClientId','oauthClientName','pluginKey','objectId','objectName','projectId','ip','userAgent'] as const;

function csv(rows:StoredAuditEntry[]) {
  return [fields.join(',')+',method,route,rows,filter',...rows.map(({details,...entry})=>[
    ...fields.map(key=>key==='at'?entry.at.toISOString():String(entry[key] ?? '')),details.method,details.route,
    String(details.rows ?? ''),details.filter ?? '',
  ].map(csvCell).join(','))].join('\r\n')+'\r\n';
}

@Controller('admin/audit/export')
@Require('audit.view')
export class AuditExportController {
  private readonly limit = Math.min(100_000,positiveSetting('AUDIT_EXPORT_MAX_ROWS',10_000));

  constructor(@Inject(Database) private readonly db:Database) {}

  @Get() @Header('Cache-Control','no-store')
  @ManualReadQuota()
  @ApiResponse(z.array(auditEntrySchema))
  @ApiResponseMedia({'text/csv':z.string(),'application/x-ndjson':z.string()})
  async download(@Req() req:ActorRequest,@Res({passthrough:true}) res:Response,@ApiQuery(auditExportQuerySchema) input:unknown) {
    const {format,...filters} = parse(auditExportQuerySchema,input);
    const query = auditEntries(filters);
    const {rows,truncated} = await chargeRead(req,async ()=>{
      const {rows} = await this.db.pool.query<StoredAuditEntry>(query.sql+' ORDER BY a.at DESC,a.id DESC LIMIT $'+(query.values.length+1),
        [...query.values,this.limit+1]);
      const truncated = rows.length > this.limit;
      if (truncated) rows.pop();
      return {rows,truncated};
    },{rows:result=>result.rows.length});
    res.setHeader('X-Taskcup-Export-Truncated',String(truncated));
    const {actor} = req;
    const ip = await clientAddress(req);
    if (req.method==='GET') await this.db.transaction(async ({client,publish})=>{
      await appendAudit(client,null,{
        ...auditActor(actor),action:'audit.export',projectId:null,objectId:null,ip,userAgent:clientFamily(req.get('user-agent')),
        details:{method:'GET',route:'/admin/audit/export',rows:rows.length,filter:new URLSearchParams(
          Object.entries(filters).filter((entry):entry is [string,string]=>typeof entry[1]==='string')).toString()},
      });
      if (rows.length) publish({type:'security-detect.activity',payload:{id:actor.id,kind:'massExport',count:rows.length}});
    });
    if (format==='json') {
      res.attachment('taskcup-audit.json');
      return rows;
    }
    return new StreamableFile(Buffer.from(format==='csv' ? csv(rows) : rows.map(row=>JSON.stringify(row)+'\n').join('')),{
      type:format==='csv'?'text/csv; charset=utf-8':'application/x-ndjson; charset=utf-8',
      disposition:`attachment; filename="taskcup-audit.${format}"`,
    });
  }
}
