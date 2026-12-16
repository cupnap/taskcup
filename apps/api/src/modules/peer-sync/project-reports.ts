import type {Actor,ProjectSyncPending,ProjectSyncReportPage} from '@taskcup/shared';
import {Logger} from '@nestjs/common';
import {DatabaseError,type PoolClient} from 'pg';
import {ZodError} from 'zod';
import {ApiError,type Database,type Transaction} from '../../core';
import {SourceFailure} from './project-source';
import {ParentLevelMismatch} from '../issues';
import {csvCell} from '../../core/csv';
import {openPageCursor,sealPageCursor} from '../../core/pagination';
import {linksFor} from './providers/source-links';
import type {UnknownSourceValue} from './providers/source-http';

type Problem={id:string;reason:string;issueId?:string;issueKey?:string;size?:number;warnings?:string[]};
const pageSize=50;
const issueReasons=new Set(['restricted','unknown-access','key-conflict','missing-parent','external-parent','missing-priority','private-field']);

function rejectionCode(error:unknown) {
  if (error instanceof ParentLevelMismatch) return 'PARENT_LEVEL_MISMATCH';
  if (error instanceof ApiError) {
    const {code}=(error.getResponse() as {error:{code:string}}).error;
    if (/^[A-Z][A-Z0-9_]{0,79}$/.test(code)) return code;
  }
  if (error instanceof DatabaseError && error.code && /^[A-Z0-9]{5}$/.test(error.code)) return error.code;
  if (error instanceof ZodError || error instanceof SourceFailure && error.reason==='invalid-response') return 'INVALID_INPUT';
  return 'RECORD_WRITE_FAILED';
}

// Called only after isolating one failed row. Neither driver diagnostics nor error messages are safe to log.
export function rejectedRecord(remoteId:string,error:unknown,id=remoteId) {
  const errorCode=rejectionCode(error);
  Logger.warn({remoteId,errorCode},'ProjectSyncRecords');
  return {id,reason:'invalid-record',warnings:[errorCode]};
}

export function formattingProblems(id:string,warnings:string[]) {
  const ordinary=warnings.filter(code=>code!=='document-limit');
  return [
    ...ordinary.length?[{id,reason:'unknown-node',warnings:ordinary}]:[],
    ...warnings.includes('document-limit')?[{id,reason:'document-limit',warnings:['document-limit']}]:[],
  ];
}

// A value outside a documented source set took its fallback: the report names the set, the value and the fallback.
export const unknownValueProblems=(values:readonly UnknownSourceValue[])=>values.map(({set,value,fallback})=>
  ({id:set+':'+value,reason:'unknown-value',warnings:[fallback]}));

export async function reportProblems(tx:Transaction,siteId:string,problems:Problem[]) {
  if (!problems.length) return;
  await tx.client.query(`INSERT INTO peer_project_reports(site_id,remote_id,reason,remote_issue_id,remote_issue_key,size_bytes,warning_codes)
    SELECT DISTINCT ON (id,reason) $1,id,reason,p."issueId",p."issueKey",size,warnings FROM jsonb_to_recordset($2::jsonb)
      p(id text,reason text,"issueId" text,"issueKey" text,size bigint,warnings text[])
    ON CONFLICT(site_id,remote_id,reason) DO UPDATE SET remote_issue_id=coalesce(excluded.remote_issue_id,peer_project_reports.remote_issue_id),
      remote_issue_key=coalesce(excluded.remote_issue_key,peer_project_reports.remote_issue_key),
      size_bytes=coalesce(excluded.size_bytes,peer_project_reports.size_bytes),
      warning_codes=coalesce(excluded.warning_codes,peer_project_reports.warning_codes)
    WHERE (excluded.remote_issue_id IS NOT NULL AND peer_project_reports.remote_issue_id IS DISTINCT FROM excluded.remote_issue_id)
       OR (excluded.remote_issue_key IS NOT NULL AND peer_project_reports.remote_issue_key IS DISTINCT FROM excluded.remote_issue_key)
       OR (excluded.size_bytes IS NOT NULL AND peer_project_reports.size_bytes IS DISTINCT FROM excluded.size_bytes)
       OR (excluded.warning_codes IS NOT NULL AND peer_project_reports.warning_codes IS DISTINCT FROM excluded.warning_codes)`,
    [siteId,JSON.stringify(problems.map(problem=>({...problem,warnings:problem.warnings?.filter(code=>/^[a-z0-9_:-]{1,80}$/iu.test(code)).slice(0,20)})))]);
}

type Saved={pending:ProjectSyncPending|null;id:string;reason:string;issueId:string|null;issueKey:string|null;size:number|null;warnings:string[]|null};
function identify(row:Saved) {
  if (row.id.startsWith('[')) {
    try {
      const item:unknown=JSON.parse(row.id);
      if (Array.isArray(item) && item.length===3 && typeof item[0]==='string' &&
          ['attachment','comment','worklog','history'].includes(item[1]) && typeof item[2]==='string')
        return {kind:String(item[1]),sourceId:item[2],issueId:item[0]};
    } catch { /* Older providers can use opaque strings as identifiers. */ }
  }
  return {kind:row.issueId===row.id||issueReasons.has(row.reason)?'issue':'source',sourceId:row.id,issueId:row.issueId??row.id};
}

export async function readProjectReport(db:Database,client:PoolClient,actor:Actor,siteId:string,cursor?:string):Promise<ProjectSyncReportPage> {
  const context=JSON.stringify(['project-sync-report',actor.id,siteId]);
  const [id,reason]=cursor?await openPageCursor(db,context,cursor,2,undefined,client):[null,null];
  const {rows}=await client.query<Saved>(`SELECT remote_id AS id,reason,remote_issue_id AS "issueId",remote_issue_key AS "issueKey",size_bytes::float8 AS size,warning_codes AS warnings,pending_work AS pending
    FROM peer_project_reports WHERE site_id=$1 AND ($2::text IS NULL OR (remote_id,reason)>($2,$3))
    ORDER BY remote_id,reason LIMIT $4`,[siteId,id,reason,pageSize+1]);
  const page=rows.slice(0,pageSize),last=page.at(-1);
  const items=page.map(row=>({row,...identify(row)}));
  const {rows:bindings}=await client.query<{id:string;key:string}>(`SELECT remote_id AS id,remote_key AS key FROM peer_sync_bindings
    WHERE site_id=$1 AND remote_id=ANY($2)`,[siteId,items.map(row=>row.issueId)]);
  const {rows:[site]}=await client.query<{provider:string;base:string}>(`SELECT provider,base_url AS base FROM peer_sites WHERE id=$1`,[siteId]);
  const keys=new Map(bindings.map(binding=>[binding.id,binding.key]));
  const links=linksFor(site?.provider??''),base=site?.base??'';
  return {items:items.map(({row,kind,sourceId,issueId})=>{
    const issueKey=keys.get(issueId)??row.issueKey;
    const keyUrl=row.reason!=='key-conflict' && issueKey?links.issueByKey?.(base,issueKey):null;
    const idUrl=row.issueId || kind!=='source'?links.issueById?.(base,issueId):null;
    const issueUrl=keyUrl??idUrl??null;
    return {reason:row.reason,kind:kind==='source' && keys.has(issueId)?'issue':kind,sourceId,issueKey,issueUrl,size:row.size,...row.pending&&{pending:row.pending},...row.warnings?.length&&{warnings:row.warnings}};
  }),next:rows.length>pageSize && last?await sealPageCursor(db,context,[last.id,last.reason],client):null};
}

export async function projectReportPages(read:(cursor?:string)=>Promise<ProjectSyncReportPage>) {
  const pages=[await read()];
  for (let next=pages[0]!.next; next; next=pages.at(-1)!.next) pages.push(await read(next));
  return pages;
}

export function* projectReportCsv(pages:readonly ProjectSyncReportPage[]) {
  yield 'reason,kind,source_id,issue_key,issue_url,size_bytes,warning_codes,pending_work\r\n';
  for (const page of pages)
    yield page.items.map(row=>[row.reason,row.kind,row.sourceId,row.issueKey,row.issueUrl,row.size,row.warnings?.join(' '),row.pending&&JSON.stringify(row.pending)]
      .map(value=>csvCell(String(value??''))).join(',')+'\r\n').join('');
}
