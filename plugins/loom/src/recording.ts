import {createCipheriv,createDecipheriv,createHash,randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

export type Context={installationId:string;actorId:string;projectId:string;issueId:string};
export type Target='description'|'comment';
export type Lifecycle='installed'|'updated'|'enabled'|'disabled'|'uninstalled';
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
const ticket=()=>randomBytes(32).toString('base64url');

export class RecordingStore {
  private readonly db:DatabaseSync;
  private readonly key:Buffer;
  constructor(file:string,key:Buffer) {
    if (key.length!==32) throw Error('Set LOOM_STORE_KEY to a base64url encoded 32-byte key');
    this.key=key;
    this.db=new DatabaseSync(file);
    this.db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS installations (id TEXT PRIMARY KEY, secret BLOB NOT NULL, enabled INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS lifecycle (id TEXT PRIMARY KEY, digest TEXT NOT NULL, expires INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS recordings (
        installation TEXT NOT NULL REFERENCES installations(id) ON DELETE CASCADE,
        actor TEXT NOT NULL, project TEXT NOT NULL, issue TEXT NOT NULL,
        target TEXT NOT NULL CHECK(target IN ('description','comment')),
        launch TEXT UNIQUE, launch_until INTEGER NOT NULL, poll TEXT UNIQUE NOT NULL, recording TEXT UNIQUE,
        expires INTEGER NOT NULL, url TEXT, PRIMARY KEY(installation,actor,project,issue)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS recording_expiry ON recordings(expires)`);
  }

  close() { this.db.close(); }

  install(id:string,secret:string) {
    const iv=randomBytes(12);
    const cipher=createCipheriv('aes-256-gcm',this.key,iv).setAAD(Buffer.from(id));
    const encrypted=Buffer.concat([cipher.update(secret,'utf8'),cipher.final()]);
    this.db.prepare('INSERT OR IGNORE INTO installations VALUES(?,?,1)').run(id,Buffer.concat([iv,cipher.getAuthTag(),encrypted]));
  }

  signingSecret(id:string,active=true) {
    const row=this.db.prepare('SELECT secret FROM installations WHERE id=? AND (enabled=1 OR ?=0)').get(id,Number(active));
    if (!(row?.secret instanceof Uint8Array)) return;
    const bytes=Buffer.from(row.secret);
    const decipher=createDecipheriv('aes-256-gcm',this.key,bytes.subarray(0,12)).setAAD(Buffer.from(id));
    decipher.setAuthTag(bytes.subarray(12,28));
    return Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString('utf8');
  }

  toggle(id:string,enabled:boolean) {
    this.db.prepare('UPDATE installations SET enabled=? WHERE id=?').run(Number(enabled),id);
    if (!enabled) this.db.prepare('DELETE FROM recordings WHERE installation=?').run(id);
  }

  remove(id:string) { this.db.prepare('DELETE FROM installations WHERE id=?').run(id); }

  acknowledged(id:string,bodyDigest:string,now:number) {
    return !!this.db.prepare('SELECT 1 FROM lifecycle WHERE id=? AND digest=? AND expires>?').get(id,bodyDigest,now);
  }

  apply(event:Lifecycle,id:string,installation:string,bodyDigest:string,now:number,secret?:string) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM lifecycle WHERE expires<=?').run(now);
      const fresh=this.db.prepare('INSERT OR IGNORE INTO lifecycle VALUES(?,?,?)').run(id,bodyDigest,now+900).changes===1;
      if (fresh) {
        if (event==='installed' && secret) this.install(installation,secret);
        if (event==='uninstalled') this.remove(installation);
        if (event==='enabled' || event==='disabled') this.toggle(installation,event==='enabled');
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  prune(now:number) {
    this.db.prepare('DELETE FROM recordings WHERE expires<=?').run(now);
    this.db.prepare('DELETE FROM lifecycle WHERE expires<=?').run(now);
  }

  start(context:Context,target:Target,now:number) {
    this.prune(now);
    const launch=ticket(),poll=ticket();
    this.db.prepare(`INSERT INTO recordings(installation,actor,project,issue,target,launch,launch_until,poll,expires)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(installation,actor,project,issue) DO UPDATE SET target=excluded.target,
      launch=excluded.launch,launch_until=excluded.launch_until,poll=excluded.poll,expires=excluded.expires,recording=NULL,url=NULL`)
      .run(context.installationId,context.actorId,context.projectId,context.issueId,target,digest(launch),now+180,digest(poll),now+7200);
    return {launch,poll};
  }

  begin(launch:string,now:number) {
    const recording=ticket();
    const row=this.db.prepare(`UPDATE recordings SET launch=NULL,recording=? WHERE launch=? AND launch_until>?
      AND installation IN (SELECT id FROM installations WHERE enabled=1) RETURNING installation`)
      .get(digest(recording),digest(launch),now);
    if (row) return recording;
  }

  complete(recording:string,url:string,now:number) {
    return this.db.prepare(`UPDATE recordings SET url=? WHERE recording=? AND expires>? AND (url IS NULL OR url=?)
      AND installation IN (SELECT id FROM installations WHERE enabled=1)`).run(url,digest(recording),now,url).changes===1;
  }

  status(context:Context,poll:string,now:number) {
    const row=this.db.prepare(`SELECT target,url FROM recordings WHERE installation=? AND actor=? AND project=? AND issue=?
      AND poll=? AND expires>? AND installation IN(SELECT id FROM installations WHERE enabled=1)`)
      .get(context.installationId,context.actorId,context.projectId,context.issueId,digest(poll),now);
    if (row) return {target:row.target as Target,url:row.url as string|null};
  }
}
