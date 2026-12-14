import {createCipheriv,createDecipheriv,createHash,randomBytes,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {applyFigmaEvent,type Design,type DevStatus,type FigmaEvent,type SyncState} from './protocol.ts';

export type Install={id:string;secret:string;token:string;enabled:boolean};
type InstallRow={id:string;secret:string;token:string;enabled:number};
type LinkRow={
  id:string;install:string;issue:string;issueKey:string;project:string;fileKey:string;nodeId:string|null;
  linkedAt:number;changedAt:number|null;statusAt:number|null;status:DevStatus|null;unavailable:number;
};
export type Notification={id:number;install:string;project:string;issue:string;issueKey:string;fileKey:string;time:number;
  receivedAt:number;attempts:number;posting:number};

const columns='id,install,issue,issue_key AS issueKey,project,file_key AS fileKey,node_id AS nodeId,linked_at AS linkedAt,changed_at AS changedAt,status_at AS statusAt,status,unavailable';

const statusPredicates={
  ready:"status='READY_FOR_DEV' AND unavailable=0",
  complete:"status='COMPLETED' AND unavailable=0",
  none:"status='NONE' AND unavailable=0",
  changed:'changed_at IS NOT NULL AND unavailable=0',
  unavailable:'unavailable=1',
} as const;
type SearchStatus=keyof typeof statusPredicates;
export const figmaSearchStatuses=Object.keys(statusPredicates) as SearchStatus[];

export class FigmaStore {
  private readonly db:DatabaseSync;
  private readonly encryptionKey:Buffer;

  constructor(file:string,encryptionKey:Buffer) {
    if (encryptionKey.length!==32) throw Error('Figma storage key must contain 32 bytes');
    this.encryptionKey=encryptionKey;
    this.db=new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS installs(id TEXT PRIMARY KEY,secret TEXT NOT NULL,token TEXT NOT NULL,enabled INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS callbacks(install TEXT NOT NULL REFERENCES installs(id) ON DELETE CASCADE,id TEXT NOT NULL,
        PRIMARY KEY(install,id));
      CREATE TABLE IF NOT EXISTS recent_uninstalls(install TEXT PRIMARY KEY,expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS designs(
        install TEXT NOT NULL REFERENCES installs(id) ON DELETE CASCADE,id TEXT NOT NULL,
        issue TEXT NOT NULL,issue_key TEXT NOT NULL,project TEXT NOT NULL,
        file_key TEXT NOT NULL,node_id TEXT,linked_at INTEGER NOT NULL,
        changed_at INTEGER,status_at INTEGER,status TEXT,unavailable INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(install,id));
      CREATE INDEX IF NOT EXISTS designs_issue ON designs(install,issue);
      CREATE INDEX IF NOT EXISTS designs_file ON designs(file_key,install);
      CREATE INDEX IF NOT EXISTS designs_query_status ON designs(install,status,issue) WHERE unavailable=0;
      CREATE INDEX IF NOT EXISTS designs_query_changed ON designs(install,issue) WHERE changed_at IS NOT NULL AND unavailable=0;
      CREATE INDEX IF NOT EXISTS designs_query_unavailable ON designs(install,issue) WHERE unavailable=1;
      CREATE TABLE IF NOT EXISTS design_status_snapshots(
        file_key TEXT NOT NULL,node_id TEXT NOT NULL,status_at INTEGER NOT NULL,status TEXT NOT NULL,
        PRIMARY KEY(file_key,node_id));
      CREATE TABLE IF NOT EXISTS pending_design_sync(
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        event_key TEXT NOT NULL,install TEXT NOT NULL REFERENCES installs(id) ON DELETE CASCADE,
        request_id TEXT NOT NULL UNIQUE,UNIQUE(event_key,install));
      CREATE INDEX IF NOT EXISTS pending_design_sync_install ON pending_design_sync(install,sequence);
      CREATE TABLE IF NOT EXISTS notifications(
        id INTEGER PRIMARY KEY AUTOINCREMENT,install TEXT NOT NULL REFERENCES installs(id) ON DELETE CASCADE,
        project TEXT NOT NULL,issue TEXT NOT NULL,issue_key TEXT NOT NULL,file_key TEXT NOT NULL,
        event_time INTEGER NOT NULL,received_at INTEGER NOT NULL,ready_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,posting INTEGER NOT NULL DEFAULT 0,
        UNIQUE(install,issue,file_key,event_time));
      CREATE INDEX IF NOT EXISTS notifications_ready ON notifications(ready_at,install,project);
    `);
  }

  close() {this.db.close();}

  private encrypted(id:string,field:string,value:string) {
    const iv=randomBytes(12);
    const cipher=createCipheriv('aes-256-gcm',this.encryptionKey,iv);
    cipher.setAAD(Buffer.from(id+':'+field));
    const encrypted=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString('base64url');
  }

  private decrypted(id:string,field:string,value:string) {
    const bytes=Buffer.from(value,'base64url');
    const decipher=createDecipheriv('aes-256-gcm',this.encryptionKey,bytes.subarray(0,12));
    decipher.setAAD(Buffer.from(id+':'+field));
    decipher.setAuthTag(bytes.subarray(12,28));
    return Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString('utf8');
  }

  private transaction<T>(work:()=>T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value=work();
      this.db.exec('COMMIT');
      return value;
    } catch (cause) {
      this.db.exec('ROLLBACK');
      throw cause;
    }
  }

  private open(row:InstallRow):Install {
    return {id:row.id,enabled:!!row.enabled,
      secret:this.decrypted(row.id,'secret',row.secret),token:this.decrypted(row.id,'token',row.token)};
  }

  getInstall(id:string) {
    const row=this.db.prepare('SELECT id,secret,token,enabled FROM installs WHERE id=?').get(id) as InstallRow|undefined;
    return row && this.open(row);
  }

  enabledInstalls() {
    return (this.db.prepare('SELECT id,secret,token,enabled FROM installs WHERE enabled=1').all() as InstallRow[]).map(row=>this.open(row));
  }

  receipt(install:string,id:string) {
    return !!this.db.prepare('SELECT 1 FROM callbacks WHERE install=? AND id=?').get(install,id);
  }

  removedRecently(install:string,now:number) {
    return !!this.db.prepare('SELECT 1 FROM recent_uninstalls WHERE install=? AND expires_at>?').get(install,now);
  }

  lifecycle(event:{id:string;installationId:string;event:string;apiToken?:string},secret:string,now=Date.now()) {
    this.transaction(()=>{
      const install=event.installationId;
      this.db.prepare('DELETE FROM recent_uninstalls WHERE expires_at<=?').run(now);
      switch (event.event) {
        case 'installed':
          this.db.prepare('INSERT INTO installs VALUES(?,?,?,1)').run(
            install,this.encrypted(install,'secret',secret),this.encrypted(install,'token',event.apiToken!));
          break;
        case 'updated':
          this.db.prepare('UPDATE installs SET token=? WHERE id=?').run(this.encrypted(install,'token',event.apiToken!),install);
          break;
        case 'enabled':
        case 'disabled':
          this.db.prepare('UPDATE installs SET enabled=? WHERE id=?').run(Number(event.event==='enabled'),install);
          if (event.event==='disabled') this.db.prepare('DELETE FROM notifications WHERE install=?').run(install);
          break;
        case 'uninstalled':
          this.db.prepare('DELETE FROM installs WHERE id=?').run(install);
          this.db.prepare('INSERT INTO recent_uninstalls VALUES(?,?)').run(install,now+600000);
          return;
      }
      this.db.prepare('INSERT INTO callbacks VALUES(?,?)').run(install,event.id);
    });
  }

  observe(install:string,id:string,issue:string,key:string,project:string,design:Design,linkedAt:number) {
    this.db.prepare(`INSERT INTO designs(install,id,issue,issue_key,project,file_key,node_id,linked_at,status_at,status)
      SELECT a.id,?,?,?,?,?,?,?,s.status_at,s.status FROM installs a
      LEFT JOIN design_status_snapshots s ON s.file_key=? AND s.node_id=? WHERE a.id=? AND a.enabled=1
      ON CONFLICT(install,id) DO UPDATE SET issue=excluded.issue,issue_key=excluded.issue_key,project=excluded.project,
        file_key=excluded.file_key,node_id=excluded.node_id,
        linked_at=CASE WHEN designs.file_key=excluded.file_key AND designs.node_id IS excluded.node_id THEN designs.linked_at ELSE excluded.linked_at END,
        changed_at=CASE WHEN designs.file_key=excluded.file_key AND designs.node_id IS excluded.node_id THEN designs.changed_at END,
        status_at=CASE WHEN designs.file_key=excluded.file_key AND designs.node_id IS excluded.node_id
          AND (excluded.status_at IS NULL OR designs.status_at>=excluded.status_at) THEN designs.status_at ELSE excluded.status_at END,
        status=CASE WHEN designs.file_key=excluded.file_key AND designs.node_id IS excluded.node_id
          AND (excluded.status_at IS NULL OR designs.status_at>=excluded.status_at) THEN designs.status ELSE excluded.status END,
        unavailable=CASE WHEN designs.file_key=excluded.file_key AND designs.node_id IS excluded.node_id THEN designs.unavailable ELSE 0 END`)
      .run(id,issue,key,project,design.fileKey,design.nodeId,linkedAt,design.fileKey,design.nodeId,install);
  }

  forget(install:string,link:string) {
    this.db.prepare('DELETE FROM designs WHERE install=? AND id=?').run(install,link);
  }

  status(install:string,issue:string,project:string) {
    return (this.db.prepare(`SELECT ${columns} FROM designs WHERE install=? AND issue=? AND project=? LIMIT 100`).all(install,issue,project) as LinkRow[])
      .map(row=>({id:row.id,status:row.status,changed:row.changedAt!==null,unavailable:!!row.unavailable}));
  }

  queryIssues(install:string,status:SearchStatus) {
    return (this.db.prepare(`SELECT DISTINCT issue FROM designs WHERE install=?
      AND (${statusPredicates[status]}) LIMIT 20001`).all(install) as {issue:string}[])
      .map(row=>row.issue);
  }

  updated(event:Exclude<FigmaEvent,{kind:'ping'}>,now:number) {
    return this.transaction(()=>{
      if (event.kind==='status') {
        this.db.prepare(`INSERT INTO design_status_snapshots VALUES(?,?,?,?) ON CONFLICT(file_key,node_id)
          DO UPDATE SET status_at=excluded.status_at,status=excluded.status WHERE excluded.status_at>status_at`)
          .run(event.fileKey,event.nodeId,event.time,event.status);
      }
      const eventKey=createHash('sha256').update(JSON.stringify(event)).digest('hex');
      const affected=new Set<string>();
      const results=this.db.prepare(`SELECT ${columns} FROM designs WHERE file_key=? AND
        (SELECT enabled FROM installs WHERE id=designs.install)=1`).iterate(event.fileKey) as Iterable<LinkRow>;
      for (const link of results) {
        const previous:SyncState={...link,unavailable:!!link.unavailable};
        const next=applyFigmaEvent(previous,event,link.nodeId);
        if (previous===next) continue;
        affected.add(link.install);
        this.db.prepare('UPDATE designs SET changed_at=?,status_at=?,status=?,unavailable=? WHERE install=? AND id=?')
          .run(next.changedAt,next.statusAt,next.status,Number(next.unavailable),link.install,link.id);
        if (event.kind==='file' && !event.deleted && next.changedAt!==previous.changedAt) {
          this.db.prepare(`INSERT INTO notifications(install,project,issue,issue_key,file_key,event_time,received_at,ready_at)
            VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`).run(link.install,link.project,link.issue,link.issueKey,link.fileKey,event.time,now,now);
        }
      }
      const insert=this.db.prepare('INSERT INTO pending_design_sync(event_key,install,request_id) VALUES(?,?,?) ON CONFLICT DO NOTHING');
      for (const install of affected) insert.run(eventKey,install,randomUUID());
      return this.db.prepare(`SELECT p.install,p.request_id AS requestId FROM pending_design_sync p
        JOIN installs i ON i.id=p.install AND i.enabled=1 WHERE p.event_key=?`).all(eventKey) as {install:string;requestId:string}[];
    });
  }

  confirmSync(install:string,requestId:string) {
    this.db.prepare('DELETE FROM pending_design_sync WHERE install=? AND request_id=?').run(install,requestId);
  }

  syncWatermark(install:string) {
    return this.db.prepare('SELECT coalesce(max(sequence),0) AS sequence FROM pending_design_sync WHERE install=?')
      .get(install)!.sequence as number;
  }

  confirmSyncedThrough(install:string,sequence:number) {
    this.db.prepare('DELETE FROM pending_design_sync WHERE install=? AND sequence<=?').run(install,sequence);
  }

  pending(now:number,install?:string) {
    return this.db.prepare(`SELECT id,install,project,issue,issue_key AS issueKey,file_key AS fileKey,event_time AS time,
      received_at AS receivedAt,attempts,posting
      FROM (
        SELECT n.*,row_number() OVER(PARTITION BY install,project ORDER BY ready_at,id) AS position
        FROM notifications n WHERE ready_at<=? AND (? IS NULL OR install=?)
      ) WHERE position=1 ORDER BY ready_at,id LIMIT 8`).all(now,install??null,install??null) as Notification[];
  }

  notificationIsCurrent(job:Notification) {
    return this.db.prepare(`SELECT d.id FROM notifications n JOIN designs d
      ON d.install=n.install AND d.issue=n.issue AND d.file_key=n.file_key
      JOIN installs i ON i.id=n.install WHERE n.id=? AND i.enabled=1 ORDER BY d.id LIMIT 1`).get(job.id)?.id as string|undefined;
  }

  done(job:Notification) {this.db.prepare('DELETE FROM notifications WHERE id=?').run(job.id);}

  markPosting(job:Notification) {
    return this.db.prepare('UPDATE notifications SET posting=1 WHERE id=?').run(job.id).changes===1;
  }

  retry(job:Notification,now:number) {
    if (job.attempts>=11) {this.done(job);return;}
    this.db.prepare('UPDATE notifications SET attempts=attempts+1,ready_at=? WHERE id=?')
      .run(now+Math.min(60*60*1000,2**job.attempts*1000),job.id);
  }
}
