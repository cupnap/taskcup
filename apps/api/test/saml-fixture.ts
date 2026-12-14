import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {verify} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {inflateRawSync} from 'node:zlib';
import type {TestContext} from 'node:test';
import {SignedXml} from 'xml-crypto';
import {SecretStore} from '../src/modules/secrets';
import {createTestServer} from './harness';

export const origin = 'http://taskcup.test';
export const assertionNS = 'urn:oasis:names:tc:SAML:2.0:assertion';
export const protocolNS = 'urn:oasis:names:tc:SAML:2.0:protocol';
export const idpIssuer = 'urn:example:identity';
export const rejectedLocation = '/login?sso=error&code=SSO_REJECTED';
const canonicalizationAlgorithm = 'http://www.w3.org/2001/10/xml-exc-c14n#';
const signatureAlgorithm = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';
const digestAlgorithm = 'http://www.w3.org/2001/04/xmlenc#sha256';

export function credentials(cn:string) {
  const temp = mkdtempSync(join(tmpdir(),'saml-fixture-'));
  try {
    const cert = execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN='+cn,
      '-keyout',join(temp,'key')],{encoding:'utf8',stdio:['ignore','pipe','ignore']});
    return {key:readFileSync(join(temp,'key'),'utf8'),cert};
  } finally { rmSync(temp,{recursive:true,force:true}); }
}

export const taskcup = credentials('test-taskcup');
export const idp = credentials('test-identity-provider');

export function sign(xml:string,tag:string,key:string,legacy=false) {
  const signature = new SignedXml({privateKey:key,canonicalizationAlgorithm,
    signatureAlgorithm:legacy?'http://www.w3.org/2000/09/xmldsig#rsa-sha1':signatureAlgorithm});
  const xpath = `/*[local-name()='${tag}']`;
  signature.addReference({xpath,transforms:['http://www.w3.org/2000/09/xmldsig#enveloped-signature',canonicalizationAlgorithm],
    digestAlgorithm:legacy?'http://www.w3.org/2000/09/xmldsig#sha1':digestAlgorithm});
  signature.computeSignature(xml,{location:{reference:xpath+"/*[local-name()='Issuer']",action:'after'}});
  return signature.getSignedXml();
}

export async function samlFixture(t:TestContext) {
  const f = await createTestServer();
  t.after(f.close);
  const config = {entityId:idpIssuer,entryPoint:'https://idp.example.test/sso',certificate:idp.cert,spCertificate:taskcup.cert,
    groupsAttribute:'teams'};
  const {rows:[provider]} = await f.db.pool.query<{id:string}>(`
    INSERT INTO sso_providers(name,protocol,enabled,jit,config) VALUES('Корпоративный вход','saml',true,true,$1) RETURNING id`,[config]);
  const id = provider!.id;
  await f.db.pool.query("UPDATE sso_policy SET signup='public'");
  await f.app.get(SecretStore).put(f.db.pool,{namespace:'sso',reference:id},taskcup.key);
  await f.db.pool.query(`WITH g AS (INSERT INTO permission_groups(name) VALUES('Поддержка SAML') RETURNING id)
    INSERT INTO sso_group_maps(provider_id,attribute,group_id) SELECT $1,'support',id FROM g`,[id]);
  const route = '/sso/saml/'+id;
  async function start(session?:string) {
    const started = await fetch(f.base+route+(session?'/reauth':'/start'),
      {method:'POST',headers:{origin,'x-taskcup-request':'1',cookie:session ?? ''}});
    assert.equal(started.status,200,await started.clone().text());
    const cookie = started.headers.get('set-cookie')!.split(';')[0]!;
    const url = new URL(((await started.json()) as {url:string}).url);
    assert.equal(url.origin+url.pathname,config.entryPoint);
    const encoded = url.search.slice(1).split('&Signature=')[0]!;
    assert.ok(verify('RSA-SHA256',Buffer.from(encoded),taskcup.cert,Buffer.from(url.searchParams.get('Signature')!,'base64')));
    const request = inflateRawSync(Buffer.from(url.searchParams.get('SAMLRequest')!,'base64')).toString();
    const requestId = /\bID="([^"]+)"/.exec(request)![1]!;
    return {cookie,requestId,request,state:url.searchParams.get('RelayState')!};
  }
  const endpoint = origin+'/api'+route+'/callback';
  const submit = (state:string,saml:string,cookie:string) => fetch(f.base+route+'/callback',{method:'POST',
    redirect:'manual',headers:{origin:'https://idp.example.test',cookie},
    body:new URLSearchParams({RelayState:state,SAMLResponse:saml})});
  return {...f,config,id,route,start,endpoint,submit};
}
