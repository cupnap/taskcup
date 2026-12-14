import assert from 'node:assert/strict';
import {createPublicKey, randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {encrypt} from 'xml-encryption';
import {assertionNS,credentials,idp,idpIssuer,protocolNS,samlFixture,sign,taskcup} from './saml-fixture';

const rotated = credentials('test-identity-provider-next');

async function response(requestId:string,endpoint:string,encrypted:boolean,signing:'both'|'assertion'|'response'='both',
  options:{key?:string;ageMs?:number;expiresMs?:number;audience?:string;recipient?:string;destination?:string;authnAgeMs?:number;legacy?:boolean;unsolicited?:boolean}={}) {
  const key = options.key ?? idp.key;
  const now = new Date(Date.now()-(options.ageMs ?? 0)).toISOString();
  const end = new Date(Date.now()+(options.expiresMs ?? 120_000)).toISOString();
  const authnInstant = options.authnAgeMs === undefined ? now : new Date(Date.now()-options.authnAgeMs).toISOString();
  const spIssuer = endpoint.replace('/callback','/metadata');
  // OASIS SAML 2.0 Profiles, Web Browser SSO profile, §4.1.4.2 (bearer assertion).
  const rawAssertion = `<saml:Assertion xmlns:saml="${assertionNS}" ID="_${randomUUID()}" Version="2.0" IssueInstant="${now}">
    <saml:Issuer>${idpIssuer}</saml:Issuer>
    <saml:Subject><saml:NameID>opaque-permanent-identity</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">
      <saml:SubjectConfirmationData ${options.unsolicited ? '' : `InResponseTo="${requestId}"`} Recipient="${options.recipient ?? endpoint}" NotOnOrAfter="${end}"/>
    </saml:SubjectConfirmation></saml:Subject>
    <saml:Conditions NotBefore="${now}" NotOnOrAfter="${end}"><saml:AudienceRestriction><saml:Audience>${options.audience ?? spIssuer}</saml:Audience></saml:AudienceRestriction></saml:Conditions>
    <saml:AuthnStatement AuthnInstant="${authnInstant}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>
    <saml:AttributeStatement>
      <saml:Attribute Name="mail"><saml:AttributeValue>nina@example.test</saml:AttributeValue></saml:Attribute>
      <saml:Attribute Name="displayName"><saml:AttributeValue>Нина Разработчица</saml:AttributeValue></saml:Attribute>
      <saml:Attribute Name="teams"><saml:AttributeValue>engineering</saml:AttributeValue><saml:AttributeValue>support</saml:AttributeValue></saml:Attribute>
    </saml:AttributeStatement>
  </saml:Assertion>`;
  const assertion = signing==='response' ? rawAssertion : sign(rawAssertion,'Assertion',key,options.legacy);
  let payload = assertion;
  if (encrypted) {
    const ciphertext = await new Promise<string>((resolve,reject)=>encrypt(assertion,{pem:taskcup.cert,
      rsa_pub:createPublicKey(taskcup.cert).export({type:'spki',format:'pem'}),
      encryptionAlgorithm:'http://www.w3.org/2009/xmlenc11#aes256-gcm',
      keyEncryptionAlgorithm:'http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p'},(error,value)=>error?reject(error):resolve(value)));
    payload = `<saml:EncryptedAssertion xmlns:saml="${assertionNS}">${ciphertext}</saml:EncryptedAssertion>`;
  }
  const envelope = `<samlp:Response xmlns:samlp="${protocolNS}" xmlns:saml="${assertionNS}" Version="2.0" ID="_${randomUUID()}" IssueInstant="${now}" Destination="${options.destination ?? endpoint}" ${options.unsolicited ? '' : `InResponseTo="${requestId}"`}>
    <saml:Issuer>${idpIssuer}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${payload}</samlp:Response>`;
  const result = signing==='assertion' ? envelope : sign(envelope,'Response',key,options.legacy);
  return Buffer.from(result).toString('base64');
}

const fixture = samlFixture;

test('SAML metadata publishes the SP entity, POST endpoint and signing and encryption certificates',async t=>{
  const f = await fixture(t);
  const result = await fetch(f.base+f.route+'/metadata');
  assert.equal(result.status,200);
  const xml = await result.text();
  for (const key of ['entityID="'+f.endpoint.replace('/callback','/metadata')+'"','Location="'+f.endpoint+'"','use="signing"','use="encryption"'])
    assert.ok(xml.includes(key),key);
  assert.ok(!xml.includes('PRIVATE KEY'));
  const schema = await (await fetch(f.base+'/openapi.json')).json();
  assert.ok(schema.paths['/sso/saml/{providerId}/callback'].post.requestBody.content['application/x-www-form-urlencoded']);
  assert.equal((await f.submit('invalid','','')).headers.get('location'),'/login?sso=error&code=SSO_REJECTED');
  assert.equal((await fetch(f.base+'/sso/saml/abc/metadata')).status,400);
  assert.equal((await fetch(f.base+'/sso/saml/'+randomUUID()+'/metadata')).status,404);
});

for (const encrypted of [false,true]) {
  test('https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf §4.1 signs in with '+(encrypted?'an encrypted':'a signed')+' assertion once across simultaneous callbacks',async t=>{
    const f = await fixture(t);
    const first = await f.start();
    const signed = await response(first.requestId,f.endpoint,encrypted);
    assert.equal((await f.submit(first.state,signed,'')).headers.get('location'),'/login?sso=error&code=SSO_REJECTED');
    const results = await Promise.all([f.submit(first.state,signed,first.cookie),f.submit(first.state,signed,first.cookie)]);
    assert.deepEqual(results.map(r=>r.headers.get('location')).sort(),['/','/login?sso=error&code=SSO_REJECTED']);
    const success = results.find(r=>r.headers.get('location')==='/')!;
    const cookie = success.headers.getSetCookie().find(c=>c.startsWith('taskcup_session='))!.split(';')[0]!;
    const info = await fetch(f.base+'/profile',{headers:{cookie}});
    assert.equal(info.status,200);
    const {email,name} = await info.json();
    assert.deepEqual({email,name},{email:'nina@example.test',name:'Нина Разработчица'});
    assert.equal((await f.db.pool.query('SELECT 1 FROM sso_synced_members WHERE provider_id=$1',[f.id])).rowCount,1);
    assert.equal((await f.submit(first.state,signed,first.cookie)).headers.get('location'),'/login?sso=error&code=SSO_REJECTED');
  });
}

test('SAML IDP signing settings accept the assertion or the response signature from the configured IdP',async t=>{
  const f = await fixture(t);
  for (const mode of ['assertion','response'] as const) {
    const issued = await f.start();
    const signed = await response(issued.requestId,f.endpoint,false,mode);
    const result = await f.submit(issued.state,signed,issued.cookie);
    assert.equal(result.headers.get('location'),'/',await result.text());
  }
});

test('SAML sign-in under a depleted IP rule still checks the signature and local administrator role',async t=>{
  const f=await fixture(t);
  const finish=async (signingKey?:string)=>{
    const {state,requestId,cookie}=await f.start();
    return f.submit(state,await response(requestId,f.endpoint,false,'both',{key:signingKey}),cookie);
  };
  const initial=await finish();
  const session=initial.headers.getSetCookie().find(value=>value.startsWith('taskcup_session='))!.split(';')[0]!;
  const role=(admin:boolean)=>f.db.pool.query("UPDATE users SET sysadmin=$1 WHERE email='nina@example.test'",[admin]);
  await role(true);
  const path=f.base+'/admin/api-limits';
  const {version}=await (await fetch(path,{headers:{cookie:session}})).json() as {version:number};
  const saved=await fetch(path,{method:'PUT',headers:{cookie:session,origin:'http://taskcup.test','x-taskcup-request':'1',
    'content-type':'application/json'},body:JSON.stringify({version,ip:{capacity:1,refillPerMinute:1}})});
  assert.equal(saved.status,200,await saved.text());
  assert.equal((await fetch(f.base+'/status')).status,200);
  assert.equal((await fetch(f.base+'/status')).status,429);
  const forged=await finish(rotated.key);
  assert.equal(forged.headers.get('location'),'/login?sso=error&code=SSO_REJECTED');
  assert.ok(!forged.headers.getSetCookie().some(value=>value.startsWith('taskcup_session=')));
  const admin=await finish();
  assert.equal(admin.headers.get('location'),'/');
  assert.equal(admin.headers.get('Retry-After'),null);
  assert.ok(admin.headers.getSetCookie().some(value=>value.startsWith('taskcup_session=')));
  await role(false);
  const ordinary=await finish();
  assert.equal(ordinary.status,429);
  assert.equal(ordinary.headers.get('RateLimit-Reason'),'taskcup-ip-based');
  assert.ok(!ordinary.headers.getSetCookie().some(value=>value.startsWith('taskcup_session=')));
});

test('SAML pending login rejects a changed provider or expired request without issuing a session',async t=>{
  const f = await fixture(t);
  for (const change of ['revision','expire']) {
    const a = await f.start();
    const signed = await response(a.requestId,f.endpoint,false);
    if (change==='revision') await f.db.pool.query('UPDATE sso_providers SET revision=revision+1 WHERE id=$1',[f.id]);
    else await f.db.pool.query("UPDATE sso_requests SET expires_at=now()-interval '1 second' WHERE provider_id=$1",[f.id]);
    assert.equal((await f.submit(a.state,signed,a.cookie)).headers.get('location'),'/login?sso=error&code=SSO_REJECTED');
  }
  await f.db.pool.query("UPDATE sso_providers SET config=jsonb_set(config,'{certificate}',to_jsonb($2::text)) WHERE id=$1",
    [f.id,taskcup.cert]);
  const misconfigured = await f.start();
  const legitimate = await response(misconfigured.requestId,f.endpoint,false);
  assert.equal((await f.submit(misconfigured.state,legitimate,misconfigured.cookie)).headers.get('location'),'/login?sso=error&code=SSO_REJECTED');
  assert.equal((await f.db.pool.query('SELECT id FROM sessions')).rowCount,0);
});

test('SAML callback reports local errors for invalid audience, recipient, destination, expiry and correlation',async t=>{
  const f = await fixture(t);
  for (const options of [
    {audience:'urn:example:another-sp'}, {recipient:'https://another-sp.example/callback'},
    {destination:'https://another-sp.example/callback'}, {expiresMs:-90_000,ageMs:100_000}, {},
  ]) {
    const started = await f.start();
    const id = Object.keys(options).length ? started.requestId : (await f.start()).requestId;
    const signed = await response(id,f.endpoint,false,'both',options);
    const result = await f.submit(started.state,signed,started.cookie);
    assert.equal(result.status,303);
    assert.equal(result.headers.get('location'),'/login?sso=error&code=SSO_REJECTED');
    assert.ok(!result.headers.getSetCookie().some(value=>value.startsWith('taskcup_session=')));
  }
});

test('SAML refuses unsolicited login, SHA-1, a document type and ambiguous unsigned envelopes',async t=>{
  const f = await fixture(t);
  const expected = '/login?sso=error&code=SSO_REJECTED';
  const start = await f.start();
  const unsolicited = await response(start.requestId,f.endpoint,false,'both',{unsolicited:true});
  assert.equal((await f.submit(start.state,unsolicited,start.cookie)).headers.get('location'),expected);
  const sha1 = await f.start();
  const legacy = await response(sha1.requestId,f.endpoint,false,'both',{legacy:true});
  assert.equal((await f.submit(sha1.state,legacy,sha1.cookie)).headers.get('location'),expected);
  const withDoctype = await f.start();
  const standard = await response(withDoctype.requestId,f.endpoint,false);
  const document = '<!DOCTYPE Response>'+Buffer.from(standard,'base64').toString();
  assert.equal((await f.submit(withDoctype.state,Buffer.from(document).toString('base64'),withDoctype.cookie)).headers.get('location'),expected);
  const ambiguous = await f.start();
  const invalid = `<Response xmlns="${protocolNS}" Version="2.0" InResponseTo="${ambiguous.requestId}">
    <Assertion xmlns="${assertionNS}"/><Assertion xmlns="${assertionNS}"/></Response>`;
  assert.equal((await f.submit(ambiguous.state,Buffer.from(invalid).toString('base64'),ambiguous.cookie)).headers.get('location'),expected);
  assert.equal((await f.db.pool.query('SELECT 1 FROM sessions')).rowCount,0);
});

test('SAML admits the rollover certificate and defaults to sixty seconds of clock tolerance',async t=>{
  const f = await fixture(t);
  await f.db.pool.query("UPDATE sso_providers SET config=config||$2 WHERE id=$1",[f.id,{secondaryCertificate:rotated.cert}]);
  for (const key of [idp.key,rotated.key]) {
    const started = await f.start();
    const signed = await response(started.requestId,f.endpoint,false,'both',{key,expiresMs:-25_000,ageMs:30_000});
    const result = await f.submit(started.state,signed,started.cookie);
    assert.equal(result.headers.get('location'),'/');
  }
  await f.db.pool.query("UPDATE sso_providers SET config=config||$2 WHERE id=$1",[f.id,{clockSkewSeconds:10}]);
  const late = await f.start();
  const result = await f.submit(late.state,await response(late.requestId,f.endpoint,false,'both',{expiresMs:-25_000,ageMs:30_000}),late.cookie);
  assert.equal(result.headers.get('location'),'/login?sso=error&code=SSO_REJECTED');
});

test('SAML WebSudo forces fresh authentication and elevates only the initiating session',async t=>{
  const f = await fixture(t);
  await f.db.pool.query("UPDATE sso_providers SET config=config||$2 WHERE id=$1",[f.id,{clockSkewSeconds:10}]);
  const login = await f.start();
  const result = await f.submit(login.state,await response(login.requestId,f.endpoint,false),login.cookie);
  const session = result.headers.getSetCookie().find(cookie=>cookie.startsWith('taskcup_session='))!.split(';')[0]!;
  await f.db.pool.query("UPDATE users SET sysadmin=true WHERE email='nina@example.test'");
  await f.db.pool.query('UPDATE account_security_policy SET admin_reauth_minutes=5');
  const admin = () => fetch(f.base+'/admin/sso/policy',{headers:{cookie:session}});
  assert.equal((await admin()).status,403);
  const stale = await f.start(session);
  assert.match(stale.request,/ForceAuthn="true"/);
  const staleResult = await f.submit(stale.state,await response(stale.requestId,f.endpoint,false,'both',{authnAgeMs:180_000}),stale.cookie);
  assert.equal(staleResult.headers.get('location'),'/login?sso=error&code=SSO_REJECTED');
  const tooEarly = await f.start(session);
  const futureResult = await f.submit(tooEarly.state,
    await response(tooEarly.requestId,f.endpoint,false,'both',{authnAgeMs:-30_000}),tooEarly.cookie);
  assert.equal(futureResult.headers.get('location'),'/login?sso=error&code=SSO_REJECTED');
  assert.equal((await admin()).status,403);
  const fresh = await f.start(session);
  const elevated = await f.submit(fresh.state,await response(fresh.requestId,f.endpoint,false,'both',{authnAgeMs:1_500}),fresh.cookie);
  assert.equal(elevated.status,303);
  assert.ok(!elevated.headers.getSetCookie().some(cookie=>cookie.startsWith('taskcup_session=')));
  assert.equal((await admin()).status,200);
  await f.db.pool.query("UPDATE sessions SET admin_verified_until=NULL");
  const ahead = await f.start(session);
  const aheadResult = await f.submit(ahead.state,
    await response(ahead.requestId,f.endpoint,false,'both',{authnAgeMs:-1_500}),ahead.cookie);
  assert.equal(aheadResult.headers.get('location'),'/admin/sso');
  assert.equal((await admin()).status,200);
  await f.db.pool.query("UPDATE sessions SET admin_verified_until=NULL");
  const revoked = await f.start(session);
  await f.db.pool.query("DELETE FROM sessions");
  const revokedResult = await f.submit(revoked.state,await response(revoked.requestId,f.endpoint,false),revoked.cookie);
  assert.equal(revokedResult.headers.get('location'),'/login?sso=error&code=SSO_REJECTED');
  assert.equal((await admin()).status,401);
});
