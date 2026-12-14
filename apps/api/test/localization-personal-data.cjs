const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');

async function personalDataReader(pool, admin) {
  const account = await admin('POST', '/service-accounts', {name:'Модуль отчёта'}, 201);
  const token = await admin('POST', '/service-accounts/' + account.id + '/tokens', {
    name:'Отчёты о данных', scopes:['read'],
  }, 201);
  const manifest = {schemaVersion:1,key:'personal-data-review',version:'1.0.0',kind:'remote',
    baseUrl:'https://example.test',scopes:['read'],events:[],modules:[],
    name:'Local review',author:'Taskcup',description:''};
  await pool.query('INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,token_id) VALUES($1,$2,$3,true,$4,$5)',
    [randomUUID(),manifest.key,manifest,account.id,token.id]);
  return async (base,id,retrievedAt) => {
    const res = await fetch(base + '/users/personal-data/report', {
      method:'POST',headers:{authorization:'Bearer '+token.secret,'content-type':'application/json'},
      body:JSON.stringify({accounts:[{accountId:id,retrievedAt}]}),
    });
    return {status:res.status,...(res.status!==204 && {body:await res.json()})};
  };
}

async function observeLocaleEdit(pool, request, report, base, language, displayed = language) {
  const profile = await request('GET','/profile');
  const stamp = async () => (await pool.query(
    `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS now,
      personal_data_updated_at::text AS updated FROM users WHERE id=$1`, [profile.id])).rows[0];
  const before = await stamp();
  const retrievedAt = before.now;
  const noRefresh = await report(base,profile.id,retrievedAt);
  assert.equal(noRefresh.status,204,JSON.stringify(noRefresh));
  const saved = await request('PATCH','/profile',{language});
  const after = await stamp();
  const refresh = await report(base,profile.id,retrievedAt);
  assert.equal(saved.language,displayed);
  return {change:[profile.language,saved.language],storedStampChanged:before.updated!==after.updated,
    report:refresh.status,decision:refresh.body?.accounts?.[0]?.status};
}

module.exports = {personalDataReader, observeLocaleEdit};
