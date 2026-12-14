import {Inject,Injectable,type OnModuleDestroy,type OnModuleInit} from '@nestjs/common';
import type {DeliveredEvent} from '@taskcup/shared';
import {constants} from 'node:fs';
import {chmod,lstat,mkdir,open,readdir,unlink} from 'node:fs/promises';
import {isAbsolute,join} from 'node:path';
import {Database,EventBus} from '../../core';
import {sendOutboundFrame} from '../../core/outbound';
import {Retention} from '../../core/retention';
import {positiveSetting} from '../../core/token-admission';

type AuditRecord = {
  id:string;at:Date;action:string;via:string;outcome:string;event:string|null;area:string;
  actorId:string|null;projectId:string|null;objectId:string|null;ip:string|null;method:string;route:string;rows:number|null;
};
type Sink = 'file'|'syslog';
const logName = /^taskcup-audit-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const directory = () => process.env.AUDIT_LOG_DIR || undefined;
// A log shipper may read the journal through a dedicated group. Other users never can.
function permissions() {
  const mode = process.env.AUDIT_LOG_FILE_MODE || '0600';
  if (mode==='0600') return {file:0o600,directory:0o700,forbidden:0o077};
  if (mode==='0640') return {file:0o640,directory:0o750,forbidden:0o037};
  throw Error('Invalid audit log configuration');
}

function syslogUrl(value:string) {
  const match = /^(tcp|tls):\/\/(\[[a-f0-9:]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(value);
  if (!match) throw Error('Invalid audit syslog configuration');
  const secure = match[1]?.toLowerCase()==='tls';
  const port = match[3] ? Number(match[3]) : secure ? 6514 : 514;
  if (port<1 || port>65535) throw Error('Invalid audit syslog configuration');
  return {secure,host:match[2]!,port};
}

async function privateDirectory(dir:string) {
  if (!isAbsolute(dir)) throw Error('Invalid audit log configuration');
  const {directory:mode} = permissions();
  await mkdir(dir,{mode,recursive:true});
  const info = await lstat(dir);
  if (!info.isDirectory()) throw Error('Audit log directory is unavailable');
  if ((info.mode&mode)!==mode) await chmod(dir,(info.mode&0o777)|mode);
}

async function appendRecord(dir:string,record:AuditRecord,signal:AbortSignal) {
  await privateDirectory(dir);
  const path = join(dir,'taskcup-audit-'+record.at.toISOString().slice(0,10)+'.jsonl');
  // Ignore a symlink or non-regular file at the computed destination.
  const mode = permissions();
  const fd = await open(path,constants.O_CREAT|constants.O_NOFOLLOW|constants.O_NONBLOCK|constants.O_RDWR|constants.O_APPEND,mode.file);
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.nlink!==1 || (info.mode&mode.forbidden)!==0) throw Error('Audit log file is unavailable');
    // The process umask may drop the group bit of a new segment.
    if ((info.mode&0o777)!==mode.file) await fd.chmod(mode.file);
    const line = Buffer.from(JSON.stringify(record)+'\n');
    // The durable subscriber retries after an interrupted write. Read only the
    // last window to recover an already appended record before its receipt.
    const tail = Buffer.alloc(Math.min(65536,info.size));
    if (tail.length) {
      await fd.read(tail,0,tail.length,info.size-tail.length);
      const last = tail.lastIndexOf(0x0a);
      if (last !== tail.length-1) await fd.truncate(info.size-tail.length+last+1);
      if (tail.subarray(0,last+1).includes(line)) return;
    }
    signal.throwIfAborted();
    const {bytesWritten} = await fd.write(line);
    if (bytesWritten!==line.length) throw Error('Incomplete audit log write');
    await fd.datasync();
  } finally {
    await fd.close();
  }
}

async function sendSyslog(db:Database,target:ReturnType<typeof syslogUrl>,record:AuditRecord,signal:AbortSignal) {
  const text = '<134>1 '+record.at.toISOString()+' - taskcup-audit - audit-entry - '+JSON.stringify(record);
  await sendOutboundFrame(db.pool,target,Buffer.from(Buffer.byteLength(text)+' '+text),signal);
}

@Injectable()
export class AuditSiem implements OnModuleInit,OnModuleDestroy {
  private readonly cleanup:(()=>void)[]=[];
  constructor(@Inject(Database) private readonly db:Database,@Inject(EventBus) private readonly bus:EventBus) {}

  onModuleInit() {
    if (directory()) this.cleanup.push(this.bus.subscribe((event,signal)=>this.deliver('file',event,signal),
      {name:'audit.file',mode:'durable',types:['audit.entry.recorded']}));
    if (process.env.AUDIT_SYSLOG_URL) this.cleanup.push(this.bus.subscribe((event,signal)=>this.deliver('syslog',event,signal),
      {name:'audit.syslog',mode:'durable',types:['audit.entry.recorded']}));
  }
  onModuleDestroy() { for (const dispose of this.cleanup) dispose(); }

  private async deliver(sink:Sink,event:DeliveredEvent,signal:AbortSignal) {
    if (event.type!=='audit.entry.recorded') return;
    // Events recorded while streaming was on are drained after it is switched off.
    try {
      const {rows:[record]} = await this.db.pool.query<AuditRecord>(`
        SELECT a.id,a.at,a.action,a.via,a.outcome,a.event,taskcup_audit_area(a.action,a.route) AS area,
         a.actor_id AS "actorId",a.project_id AS "projectId",a.object_id AS "objectId",host(a.ip) AS ip,a.method,a.route,
         a.row_count AS rows
        FROM audit_entries a
        WHERE a.id=$1 AND NOT EXISTS(SELECT FROM audit_siem_receipts WHERE sink=$2 AND event_id=$3)`,
      [event.payload.id,sink,event.id]);
      if (!record) return;
      signal.throwIfAborted();
      if (sink==='file') await this.writeLog(record,signal);
      else await sendSyslog(this.db,syslogUrl(process.env.AUDIT_SYSLOG_URL!),record,signal);
      await this.db.pool.query('INSERT INTO audit_siem_receipts(sink,event_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[sink,event.id]);
    } catch {
      // Filesystem paths, provider diagnostics and captured records stay out of dead letters.
      throw Error(sink==='file' ? 'Audit log file delivery failed' : 'Audit syslog delivery failed');
    }
  }

  private async writeLog(record:AuditRecord,signal:AbortSignal) {
    // The live and replay lanes can overlap. A session lock keeps repair and
    // append serialized without holding open a transaction during filesystem work.
    const client = await this.db.pool.connect();
    const day = record.at.toISOString().slice(0,10);
    const key = ['taskcup.audit.file:'+day];
    let reusable = false;
    try {
      await client.query('SELECT pg_advisory_lock(hashtextextended($1,0))',key);
      try {
        signal.throwIfAborted();
        await appendRecord(directory()!,record,signal);
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',key);
        reusable = true;
      }
    } finally {
      client.release(!reusable);
    }
  }
}

@Injectable()
export class AuditSiemRetention extends Retention {
  private readonly days=positiveSetting('AUDIT_RETENTION_DAYS',180);
  constructor(@Inject(Database) private readonly db:Database) { super(); }

  async purge() {
    const {rowCount} = await this.db.pool.query(`WITH expired AS (
      SELECT sink,event_id FROM audit_siem_receipts WHERE delivered_at<statement_timestamp()-$1*interval '1 day'
      ORDER BY delivered_at,sink,event_id LIMIT 1000 FOR UPDATE SKIP LOCKED
    ) DELETE FROM audit_siem_receipts r USING expired e WHERE r.sink=e.sink AND r.event_id=e.event_id`,[this.days]);
    const dir = directory();
    if (dir) await this.purgeFiles(dir);
    return rowCount;
  }

  private async purgeFiles(dir:string) {
    await privateDirectory(dir);
    const cutoff = new Date(Date.now()-this.days*86_400_000).toISOString().slice(0,10);
    for (const entry of await readdir(dir,{withFileTypes:true})) {
      const day = logName.exec(entry.name)?.[1];
      if (entry.isFile() && day && day<cutoff) {
        try { await unlink(join(dir,entry.name)); }
        catch (error) { if (!(error && typeof error==='object' && 'code' in error && error.code==='ENOENT')) throw error; }
      }
    }
  }
}
