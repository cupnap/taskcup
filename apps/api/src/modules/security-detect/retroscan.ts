import {Inject,Injectable,Logger} from '@nestjs/common';
import type {Actor,Retroscan} from '@taskcup/shared';
import {ApiError,Database,wakeWorkOnCommit,type Transaction} from '../../core';
import {queryPage} from '../../core/pagination';
import {fairQueueCtes} from '../../core/fair-queue';
import {TransferWorker} from '../../core/transfer-worker';
import {positiveSetting} from '../../core/token-admission';
import {missingAlert} from './alerts';
import {activeRules,classifyText,timedOut,type Labels} from './classify';
import {recordDlpFinding,type DlpFinding} from './dlp';
import {stableId} from './ids';
import {enqueueAttachmentScan,lockScanOwners,retroscanWork} from './scan-queue';
import {SecurityDetectSettings} from './settings';

type Job = {id:string;project_id:string|null;phase:Retroscan['phase'];cursor:string|null;lease:string};
type Item = {id:string;cursor:string;issue_id:string;project_id:string;author_id:string;comment_id:string|null;field_id:string|null;text:string};
const columns = `j.id,j.version,j.actor_id AS "actorId",j.project_id AS "projectId",
  (SELECT p.name FROM projects p WHERE p.id=j.project_id) AS "projectName",j.state,j.phase,j.processed::float8 AS processed,
  j.findings::float8 AS findings,j.unscanned::float8 AS unscanned,j.total::float8 AS total,j.error_code AS "errorCode",j.created_at AS "createdAt",j.updated_at AS "updatedAt"`;
const newest = {keys:[{column:'createdAt',direction:'desc'}],id:{column:'id',direction:'desc'}} as const;
const batch = 100;
const overlapChars = 4096;
const smallestPiece = 4096;
const pollMs = 500;
const phases:Retroscan['phase'][] = ['issues','comments','attachments','done'];
const retroscanQueue = fairQueueCtes({
  table:'security_detect_retroscans',owners:'security_detect_retroscan_owners',ownerColumn:'owner',
  dispatchSequence:'security_detect_retroscan_dispatch',skipLockedOwner:true,
  ready:"j.state IN ('queued','running') AND j.ready_at<=statement_timestamp()",orderBy:'j.created_at,j.id',
});

@Injectable()
export class SecurityDetectRetroscans {
  constructor(@Inject(Database) private readonly db:Database) {}

  list(page:{limit:number;cursor?:string}) {
    return queryPage<Retroscan>(this.db,{sql:`SELECT ${columns} FROM security_detect_retroscans j`,cursorContext:'security-detect.retroscans'},
      page,newest);
  }

  async get(id:string) {
    const {rows:[job]} = await this.db.pool.query<Retroscan>(`SELECT ${columns} FROM security_detect_retroscans j WHERE j.id=$1`,[id]);
    if (!job) throw missingAlert();
    return job;
  }

  start(actor:Actor,projectId:string|null) {
    return this.db.transaction(async ({client,publish})=>{
      if (projectId && !(await client.query('SELECT FROM projects WHERE id=$1',[projectId])).rowCount) throw missingAlert();
      const owner = projectId ?? 'site';
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['taskcup.security-detect.retroscan:'+owner]);
      if ((await client.query("SELECT FROM security_detect_retroscans WHERE owner=$1 AND state IN ('queued','running')",[owner])).rowCount)
        throw new ApiError(409,'RETROSCAN_RUNNING','A scan of this scope is already running');
      const {rows:[total]} = await client.query<{n:number}>(`SELECT
        (SELECT count(*) FROM issues WHERE deleted_at IS NULL AND ($1::uuid IS NULL OR project_id=$1))
        +(SELECT count(*) FROM issue_comments c JOIN issues i ON i.id=c.issue_id WHERE i.deleted_at IS NULL AND ($1::uuid IS NULL OR i.project_id=$1))
        +(SELECT count(*) FROM issue_attachments a JOIN issues i ON i.id=a.issue_id WHERE i.deleted_at IS NULL AND ($1::uuid IS NULL OR i.project_id=$1))
        AS n`,[projectId]);
      await client.query('INSERT INTO security_detect_retroscan_owners(owner) VALUES($1) ON CONFLICT DO NOTHING',[owner]);
      const {rows:[job]} = await client.query<Retroscan>(`INSERT INTO security_detect_retroscans AS j(actor_id,project_id,owner,total)
        VALUES($1,$2,$3,$4) RETURNING ${columns}`,[actor.id,projectId,owner,total!.n]);
      publish({type:'security-detect.retroscan.changed',payload:{id:job!.id,state:'queued'}});
      wakeWorkOnCommit(client,retroscanWork);
      return job!;
    });
  }

  cancel(id:string,version:number) {
    return this.db.transaction(async ({client,publish})=>{
      const {rows:[job]} = await client.query<{version:number;state:string}>(
        'SELECT version,state FROM security_detect_retroscans WHERE id=$1 FOR UPDATE',[id]);
      if (!job) throw missingAlert();
      if (job.version!==version) throw new ApiError(409,'CONFLICT','The scan has changed');
      if (!['queued','running'].includes(job.state)) throw new ApiError(409,'RETROSCAN_FINISHED','The scan has already finished');
      const {rows:[updated]} = await client.query<Retroscan>(`UPDATE security_detect_retroscans j SET state='cancelled',version=version+1,
        updated_at=clock_timestamp() WHERE j.id=$1 RETURNING ${columns}`,[id]);
      publish({type:'security-detect.retroscan.changed',payload:{id,state:'cancelled'}});
      return updated!;
    });
  }
}

// One portion is one turn; scopes take turns by their last dispatch. Progress and data commit
// together, and an expired lease lets another replica resume after a restart.
@Injectable()
export class RetroscanWorker extends TransferWorker {
  private readonly pieceChars = positiveSetting('SECURITY_DETECT_RETROSCAN_PIECE_CHARS',65_536);
  private readonly pieceBudgetMs = positiveSetting('SECURITY_DETECT_RETROSCAN_PIECE_MS',2000);
  private readonly turnBudgetMs = positiveSetting('SECURITY_DETECT_RETROSCAN_TURN_MS',3000);

  constructor(@Inject(Database) private readonly db:Database,@Inject(SecurityDetectSettings) private readonly settings:SecurityDetectSettings) {
    super({busyMs:20,idleMs:pollMs,maxIdleMs:5000,retryMs:2000,wakeOn:{db,queue:retroscanWork}});
  }

  protected transferFailed() { Logger.warn('Could not advance a DLP retroscan','SecurityDetect'); }

  protected async transferBatch() {
    if (await this.advance()) return true;
    const {rows:[next]} = await this.db.pool.query<{waitMs:number|null}>(`
      SELECT extract(epoch FROM min(ready_at)-statement_timestamp())::float8*1000 AS "waitMs"
      FROM security_detect_retroscans WHERE state IN ('queued','running') AND ready_at<=statement_timestamp()+interval '10 seconds'`);
    return next?.waitMs==null ? false : {idleUntil:Math.max(pollMs,next.waitMs)};
  }

  async advance() {
    const {rows:[job]} = await this.db.pool.query<Job>(`WITH ${retroscanQueue}
      UPDATE security_detect_retroscans j SET state='running',ready_at=clock_timestamp()+interval '2 minutes'
      FROM next WHERE j.id=next.id RETURNING j.id,j.project_id,j.phase,j.cursor,j.ready_at::text AS lease`);
    if (!job) return false;
    const readsContent = job.phase==='issues' || job.phase==='comments';
    const rules = readsContent ? await activeRules(this.db.pool) : [];
    const page = readsContent ? await this.items(job) : {items:[],size:0,last:null};
    const {findings,unscanned,size,last,complete} = await this.classify(job,page,rules);
    await this.db.transaction(async tx=>{
      const {rows:[live]} = await tx.client.query<{state:string}>(
        'SELECT state FROM security_detect_retroscans WHERE id=$1 AND phase=$2 AND cursor IS NOT DISTINCT FROM $3 AND ready_at=$4 FOR UPDATE',
        [job.id,job.phase,job.cursor,job.lease]);
      if (live?.state!=='running') return;
      if (job.phase==='attachments') return this.queueAttachments(tx,job);
      if (job.phase==='done') return this.finishAttachments(tx,job);
      const policy = await this.settings.activePolicy(tx.client);
      for (const finding of policy?.dlpEnabled ? findings : []) await recordDlpFinding(tx,finding,policy!.windowMinutes);
      const next = complete && page.size<batch ? phases[phases.indexOf(job.phase)+1]! : job.phase;
      await this.step(tx,job,next,next===job.phase ? last : null,size,findings.length,false,0,unscanned);
    });
    return true;
  }

  // A long text is read in overlapping pieces, each within its own deadline. A turn stops between
  // records when its time is spent and the next turn continues from there, so no record is skipped.
  private async classify(job:Job,page:{items:Item[];size:number;last:string|null},rules:Awaited<ReturnType<typeof activeRules>>) {
    const findings:DlpFinding[] = [];
    const deadline = performance.now()+this.turnBudgetMs;
    const records = [...new Set(page.items.map(item=>item.cursor))];
    let unscanned = 0;
    let done = 0;
    for (const cursor of records) {
      if (done && performance.now()>deadline) break;
      for (const item of page.items.filter(entry=>entry.cursor===cursor)) {
        const found = await this.classifyText(item.text,rules);
        if (found.unscanned) unscanned++;
        if (!found.labels.length && !found.ruleIds.length) continue;
        findings.push({id:stableId(job.id,job.phase,item.id+':'+(item.field_id ?? '')),at:new Date().toISOString(),actorId:item.author_id,
          projectId:item.project_id,issueId:item.issue_id,commentId:item.comment_id,fieldId:item.field_id,labels:found.labels,ruleIds:found.ruleIds});
      }
      done++;
    }
    const complete = done===records.length;
    return {findings,unscanned,complete,size:complete ? page.size : done,last:complete ? page.last : records[done-1] ?? job.cursor};
  }

  // A piece that runs out of time is split and its parts get their own deadlines. Only a part
  // that is already small and still too slow stays unchecked, and the scan counts it.
  private async classifyText(text:string,rules:Awaited<ReturnType<typeof activeRules>>) {
    const labels = new Set<Labels[number]>();
    const ruleIds = new Set<string>();
    let unscanned = false;
    const pieces:[number,number][] = [];
    for (let start=0;start<Math.max(1,text.length);start+=this.pieceChars) pieces.push([start,Math.min(text.length,start+this.pieceChars)]);
    while (pieces.length) {
      const [start,end] = pieces.shift()!;
      const found = await classifyText(this.db,text.slice(Math.max(0,start-overlapChars),end),{builtin:true,rules,budgetMs:this.pieceBudgetMs});
      if (found!==timedOut) {
        found.labels.forEach(label=>labels.add(label));
        found.ruleIds.forEach(id=>ruleIds.add(id));
      } else if (end-start>smallestPiece) {
        const middle = start+Math.ceil((end-start)/2);
        pieces.unshift([start,middle],[middle,end]);
      } else {
        unscanned = true;
      }
    }
    return {labels:[...labels],ruleIds:[...ruleIds].sort(),unscanned};
  }

  private async step(tx:Transaction,job:Job,phase:Retroscan['phase'],cursor:string|null,processed:number,findings:number,finished=false,delay=0,
    unscanned=0) {
    await tx.client.query(`UPDATE security_detect_retroscans SET phase=$2,cursor=$3,processed=processed+$4,findings=findings+$5,
      unscanned=unscanned+$8,state=$6,ready_at=statement_timestamp()+$7*interval '1 millisecond',updated_at=clock_timestamp(),attempts=0
      WHERE id=$1`,[job.id,phase,cursor,processed,findings,finished ? 'completed' : 'running',delay,unscanned]);
    if (finished) tx.publish({type:'security-detect.retroscan.changed',payload:{id:job.id,state:'completed'}});
  }

  private async finishAttachments(tx:Transaction,job:Job) {
    const {rows} = await tx.client.query<{finding:boolean;unscanned:boolean}>(`WITH results AS (
        SELECT attachment_id FROM security_detect_retroscan_attachments
        WHERE retroscan_id=$1 AND finding IS NOT NULL ORDER BY attachment_id LIMIT ${batch}
      ) DELETE FROM security_detect_retroscan_attachments s USING results r
        WHERE s.retroscan_id=$1 AND s.attachment_id=r.attachment_id RETURNING s.finding,s.unscanned`,[job.id]);
    const remaining = (await tx.client.query(
      'SELECT FROM security_detect_retroscan_attachments WHERE retroscan_id=$1 LIMIT 1',[job.id],
    )).rowCount;
    await this.step(tx,job,'done',null,rows.length,rows.filter(row=>row.finding).length,!remaining,remaining && rows.length<batch ? 250 : 0,
      rows.filter(row=>row.unscanned).length);
  }

  private async queueAttachments(tx:Transaction,job:Job) {
    const {rows} = await tx.client.query<{id:string;issue_id:string;project_id:string;author_id:string;cursor:string}>(
      job.project_id ? `SELECT a.id,a.issue_id,i.project_id,a.author_id,a.id::text AS cursor FROM issue_attachments a
          JOIN issues i ON i.id=a.issue_id WHERE i.project_id=$1 AND i.deleted_at IS NULL AND ($2::uuid IS NULL OR a.id>$2::uuid)
          ORDER BY a.id LIMIT ${batch}`
        : `SELECT a.id,a.issue_id,i.project_id,a.author_id,a.id::text AS cursor FROM issue_attachments a
          JOIN issues i ON i.id=a.issue_id WHERE i.deleted_at IS NULL AND ($2::uuid IS NULL OR a.id>$2::uuid) AND $1::uuid IS NULL
          ORDER BY a.id LIMIT ${batch}`,[job.project_id,job.cursor]);
    const at = new Date().toISOString();
    await lockScanOwners(tx.client,rows.map(row=>row.project_id));
    for (const row of rows) await enqueueAttachmentScan(tx.client,{attachmentId:row.id,issueId:row.issue_id,projectId:row.project_id,
      actorId:row.author_id,sourceId:stableId(job.id,'attachment',row.id),sourceAt:at,retroscanId:job.id});
    if (rows.length<batch) return this.finishAttachments(tx,job);
    await this.step(tx,job,'attachments',rows.at(-1)!.cursor,0,0);
  }

  private async items(job:Job):Promise<{items:Item[];size:number;last:string|null}> {
    const scoped = job.project_id!==null;
    if (job.phase==='issues') {
      const {rows} = await this.db.pool.query<Item>(`
        WITH page AS (
          SELECT i.id,i.project_id,i.author_id,i.number,concat_ws(E'\\n',i.title,i.description,i.environment,i.epic_name) AS text
          FROM issues i WHERE i.deleted_at IS NULL AND ${scoped
            ? 'i.project_id=$1 AND ($2::bigint IS NULL OR i.number>$2::bigint) ORDER BY i.number'
            : '$1::uuid IS NULL AND ($2::uuid IS NULL OR i.id>$2::uuid) ORDER BY i.id'} LIMIT ${batch}
        )
        SELECT p.id,${scoped ? 'p.number::text' : 'p.id::text'} AS cursor,p.id AS issue_id,p.project_id,p.author_id,
          NULL::uuid AS comment_id,NULL::uuid AS field_id,p.text FROM page p
        UNION ALL
        SELECT p.id,${scoped ? 'p.number::text' : 'p.id::text'},p.id,p.project_id,p.author_id,NULL,v.field_id,v.text_value
        FROM page p JOIN customfield_values v ON v.issue_id=p.id AND v.text_value IS NOT NULL
        JOIN customfield_definitions d ON d.id=v.field_id AND d.kind IN ('text','textarea','url')
        `,[job.project_id,job.cursor]);
      const order = (a:Item,b:Item) => scoped ? Number(a.cursor)-Number(b.cursor) : a.cursor<b.cursor ? -1 : a.cursor>b.cursor ? 1 : 0;
      rows.sort(order);
      const issues = rows.filter(row=>row.field_id===null);
      return {items:rows,size:issues.length,last:issues.at(-1)?.cursor ?? null};
    }
    const {rows} = await this.db.pool.query<Item>(`
      SELECT c.id,c.id::text AS cursor,c.issue_id,i.project_id,c.author_id,c.id AS comment_id,NULL::uuid AS field_id,c.body AS text
      FROM issue_comments c JOIN issues i ON i.id=c.issue_id
      WHERE i.deleted_at IS NULL AND ($1::uuid IS NULL OR i.project_id=$1) AND ($2::uuid IS NULL OR c.id>$2::uuid)
      ORDER BY c.id LIMIT ${batch}`,[job.project_id,job.cursor]);
    return {items:rows,size:rows.length,last:rows.at(-1)?.cursor ?? null};
  }
}
