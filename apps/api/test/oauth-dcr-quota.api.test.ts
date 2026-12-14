import assert from 'node:assert/strict';
import {test} from 'node:test';
import {auditCoverage,securityAdmin} from './fixtures/security-detect';
import {issueFixture} from './issues-fixture';

const metadata = {client_name:'Планирование поставок',redirect_uris:['http://127.0.0.1:33418/callback'],
  grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:'none'};

test('PA the anonymous daily registration quota holds when apps auditing is off or journal rows are gone',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  await auditCoverage(f,{apps:'off'});
  const register = async () => (await fetch(f.base+'/oauth/register',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify(metadata)})).status;
  const statuses:number[] = [];
  for (let i=0;i<11;i++) statuses.push(await register());
  assert.deepEqual(statuses,[...Array<number>(10).fill(201),429]);
  const {rows:[journal]} = await f.db.pool.query<{n:number}>("SELECT count(*)::int AS n FROM audit_entries WHERE action='oauth.register'");
  assert.equal(journal?.n,0,'apps coverage off keeps registrations out of the journal');
  await auditCoverage(f,{apps:'advanced'});
  await f.db.pool.query('DELETE FROM mcp_budgets');
  assert.equal(await register(),429);
  await f.db.pool.query("DELETE FROM audit_entries WHERE action='oauth.register'");
  assert.equal(await register(),429);
  await f.db.pool.query("UPDATE oauth_registration_ledger SET at=at-interval '25 hours'");
  assert.equal(await register(),201);
  const {rows:[created]} = await f.db.pool.query<{n:number}>('SELECT count(*)::int AS n FROM oauth_clients WHERE dynamic_registration');
  assert.equal(created?.n,11);
});
