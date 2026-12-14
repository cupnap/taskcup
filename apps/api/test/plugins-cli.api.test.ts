import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { issueFixture } from './issues-fixture';
import { insertApiToken } from '../src/modules/tokens';

const manifest={
  schemaVersion:1,kind:'static',key:'terminal-export',name:'Выгрузка поставок',author:'Склад',
  description:'Формирует реестр для экспедиторов',version:'1.0.0',scopes:[],events:[],modules:[],
};
function archive(version:string) {
  return execFileSync('python3',['-c',`
import io, sys, zipfile
output=io.BytesIO()
with zipfile.ZipFile(output,'w') as bundle:
    bundle.writestr('manifest.json',sys.stdin.buffer.read())
sys.stdout.buffer.write(output.getvalue())
`],{input:JSON.stringify({...manifest,version})});
}

test('console upload, update and removal use the same consent, permissions and operation queue',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const credentials=async (owner:string,admin:boolean)=>{
    const secret='trk_'+randomBytes(32).toString('base64url');
    await f.db.transaction(({client})=>insertApiToken(client,owner,'Терминал склада',admin?['system:admin']:['read'],1,secret));
    return secret;
  };
  const adminToken=await credentials(f.admin.id,true);
  const limitedToken=await credentials(f.admin.id,false);
  function cli(action:string,token=adminToken,input?:Buffer,consent=true) {
    return new Promise<{success:boolean;stdout:string;stderr:string}>(done=>{
      const child=execFile(process.execPath,['--import','tsx','docker/taskcup-plugin.ts'],{
        cwd:resolve(__dirname,'../../..'),encoding:'utf8',timeout:30000,
        env:{...process.env,TASKCUP_URL:f.base,TASKCUP_TOKEN:token,TRK_COOKIE:f.admin.cookie,PLUGIN_ACTION:action,
          PLUGIN_ARCHIVE:input?'-':'',PLUGIN_KEY:manifest.key,PLUGIN_CONSENT:consent?'1':''},
      },(error,stdout,stderr)=>done({success:!error,stdout,stderr}));
      child.stdin?.on('error',()=>undefined);
      child.stdin?.end(input);
    });
  }
  const denied=await cli('install',limitedToken,archive('1.0.0'));
  assert.equal(denied.success,false);
  assert.match(denied.stderr,/FORBIDDEN/);
  const cookieOnly=await cli('list','');
  assert.equal(cookieOnly.success,false);
  assert.match(cookieOnly.stderr,/TASKCUP_TOKEN/);
  const noConsent=await cli('install',adminToken,archive('1.0.0'),false);
  assert.equal(noConsent.success,false);
  assert.match(noConsent.stdout,/terminal-export 1\.0\.0 SHA-256/);
  assert.match(noConsent.stdout,/"scopes": \[\]/);
  assert.match(noConsent.stdout,/"events": \[\]/);
  assert.equal((await cli('list')).stdout,'');
  const installed=await cli('install',adminToken,archive('1.0.0'));
  assert.equal(installed.success,true,installed.stderr);
  assert.match(installed.stdout,/terminal-export installed/);
  const updated=await cli('update',adminToken,archive('1.2.0'));
  assert.equal(updated.success,true,updated.stderr);
  assert.match((await cli('list')).stdout,/terminal-export 1\.2\.0 production enabled/);
  assert.equal((await cli('disable')).success,true);
  assert.match((await cli('list')).stdout,/production disabled/);
  assert.equal((await cli('enable')).success,true);
  assert.equal((await cli('remove')).success,true);
  assert.equal((await cli('list')).stdout,'');
});
