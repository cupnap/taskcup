import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { signingKey, verifyContext } from './context.ts';

const manifest = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
const taskcup = process.env.TASKCUP_API_URL ?? 'http://api:3000/api';
const db = new DatabaseSync(process.env.PLUGIN_DATABASE ?? '/tmp/issue-comments.sqlite');
db.exec(`CREATE TABLE IF NOT EXISTS installs(id TEXT PRIMARY KEY, secret TEXT NOT NULL, token TEXT NOT NULL, enabled INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS callbacks(id TEXT PRIMARY KEY, installation TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS comments(installation TEXT, event TEXT, issue TEXT, PRIMARY KEY(installation,event,issue));`);
type Installation = {id:string; secret:string; token:string; enabled:number};
const getInstall = (id:string) => db.prepare('SELECT * FROM installs WHERE id=?').get(id) as Installation|undefined;
function signed(body:Buffer, header:string, key:Buffer) {
  const parts = header.split(',');
  const stamp = /^t=(\d+)$/.exec(parts[0] ?? '')?.[1];
  if (!stamp || Math.abs(Date.now()/1000-Number(stamp)) > 300) return false;
  const digest = createHmac('sha256',key).update(stamp+'.').update(body).digest();
  return parts.slice(1).some(part => /^v1=[a-f0-9]{64}$/.test(part) && timingSafeEqual(Buffer.from(part.slice(3),'hex'),digest));
}
async function readBody(req:IncomingMessage) {
  const chunks:Buffer[] = [];
  let total = 0;
  for await (const data of req) {
    const chunk = Buffer.from(data);
    total += chunk.length;
    if (total > 1048576) throw Error('Body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
type Lifecycle = {id:string; installationId:string; key:string; event:string; baseUrl:string; sharedSecret?:string; apiToken?:string};
async function lifecycle(path:string, message:Lifecycle, raw:Buffer, signature:string, proof:string) {
  if (!message || !uuid.test(message.id) || !uuid.test(message.installationId) || message.key!==manifest.key ||
      path!=='/lifecycle/'+message.event || message.baseUrl!==manifest.baseUrl) return 400;
  const previous = getInstall(message.installationId);
  const secret = previous?.secret ?? (message.event==='installed' ? message.sharedSecret : undefined);
  if (!secret || !signed(raw,signature,signingKey(secret,'lifecycle'))) return 401;
  if (!previous && message.event==='installed') {
    if (!/^\d{1,12}\.[a-f0-9]{64}$/.test(proof)) return 401;
    const confirmation=await fetch(taskcup+'/plugins/verify-install',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(4000),headers:{'content-type':'application/json'},
      body:JSON.stringify({digest:createHash('sha256').update(raw).digest('hex'),proof}),
    });
    await confirmation.body?.cancel();
    if (confirmation.status!==204) return 401;
  }
  if (db.prepare('SELECT id FROM callbacks WHERE installation=? AND id=?').get(message.installationId,message.id)) return 204;
  db.exec('BEGIN');
  try {
    switch (message.event) {
      case 'installed':
      case 'updated':
        if (typeof message.apiToken!=='string' || !/^trk_[A-Za-z0-9_-]{43}$/.test(message.apiToken) ||
          (message.event==='updated' && message.sharedSecret!==undefined) || (message.event==='installed')===!!previous) throw Error('Installation mismatch');
        db.prepare(`INSERT INTO installs(id,secret,token,enabled) VALUES(?,?,?,1)
          ON CONFLICT(id) DO UPDATE SET token=excluded.token`).run(message.installationId,secret,message.apiToken);
        break;
      case 'disabled':
      case 'enabled':
        db.prepare('UPDATE installs SET enabled=? WHERE id=?').run(Number(message.event==='enabled'),message.installationId);
        break;
      case 'uninstalled':
        db.prepare('DELETE FROM comments WHERE installation=?').run(message.installationId);
        db.prepare('DELETE FROM installs WHERE id=?').run(message.installationId);
        break;
      default: throw Error('Unsupported event');
    }
    db.prepare('INSERT INTO callbacks VALUES(?,?)').run(message.id,message.installationId);
    db.exec('COMMIT');
    return 204;
  } catch { db.exec('ROLLBACK'); return 400; }
}
type IssueEvent = {id:string; event:string; version:number; objects:{kind:string;key:string}[]};
const inFlight = new Map<string,Promise<boolean>>();
async function deliver(event:IssueEvent, install:Installation) {
  if (event.version!==1 || event.event!=='issue.created' || !uuid.test(event.id) || !Array.isArray(event.objects)) return 400;
  for (const issue of event.objects) {
    if (issue?.kind!=='issue' || !/^[A-Z][A-Z0-9]*-[1-9][0-9]*$/.test(issue.key)) return 400;
    const identity = [install.id,event.id,issue.key] as const;
    if (db.prepare('SELECT issue FROM comments WHERE installation=? AND event=? AND issue=?').get(...identity)) continue;
    const id = identity.join('/');
    let pending = inFlight.get(id);
    if (!pending) {
      pending = fetch(taskcup+'/issues/'+encodeURIComponent(issue.key)+'/comments', {
        method:'POST', redirect:'error', signal:AbortSignal.timeout(4000),
        headers:{Authorization:'Bearer '+install.token,'Content-Type':'application/json'},
        body:JSON.stringify({body:'Получено плагином Taskcup'}),
      }).then(async response => {
        await response.body?.cancel();
        if (response.ok) db.prepare('INSERT OR IGNORE INTO comments VALUES(?,?,?)').run(...identity);
        return response.ok;
      }).finally(()=>inFlight.delete(id));
      inFlight.set(id,pending);
    }
    if (!await pending) return 503;
  }
  return 204;
}

createServer(async (req,res) => {
  res.setHeader('Cache-Control','no-store');
  try {
    if (req.method==='GET' && req.url==='/health') {res.writeHead(204).end(); return;}
    if (req.method==='GET' && req.url==='/manifest.json') {
      res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(manifest)); return;
    }
    if (req.method!=='POST') {res.writeHead(404).end(); return;}
    const raw = await readBody(req);
    const message = JSON.parse(raw.toString('utf8'));
    const signature = String(req.headers['x-taskcup-signature'] ?? '');
    if (req.url?.startsWith('/lifecycle/')) {res.writeHead(await lifecycle(req.url,message,raw,signature,String(req.headers['x-taskcup-install-proof']??''))).end(); return;}
    if (req.url==='/context' && typeof message.installationId==='string') {
      const install=getInstall(message.installationId);
      const sub=install?.enabled && verifyContext(message.token,install.secret,manifest.key,install.id);
      if (!sub) {res.writeHead(401).end(); return;}
      res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({sub})); return;
    }
    if (req.url==='/events') {
      const installs=db.prepare('SELECT * FROM installs WHERE enabled=1').all() as Installation[];
      const install=installs.find(row=>signed(raw,signature,signingKey(row.secret,'webhook')));
      res.writeHead(install ? await deliver(message,install) : 401).end(); return;
    }
    res.writeHead(404).end();
  } catch {res.writeHead(400).end();}
}).listen(3201,'0.0.0.0');
