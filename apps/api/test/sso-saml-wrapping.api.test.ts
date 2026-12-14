import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {assertionNS,idp,idpIssuer,protocolNS,rejectedLocation,samlFixture,sign} from './saml-fixture';

type Request = {requestId:string;endpoint:string};
type Claims = {mail:string;id?:string;audience?:string;recipient?:string;inResponseTo?:string|null;ageMs?:number;expiresMs?:number};
type Envelope = {inResponseTo?:string|null;destination?:string};

const iso = (offsetMs:number) => new Date(Date.now()+offsetMs).toISOString();
const encode = (xml:string) => Buffer.from(xml).toString('base64');
const signed = (xml:string,tag:'Assertion'|'Response',legacy=false) => sign(xml,tag,idp.key,legacy);

// OASIS SAML 2.0 Profiles, Web Browser SSO profile, §4.1.4.2 (bearer assertion).
function assertion(request:Request,claims:Claims) {
  const issued = iso(-(claims.ageMs ?? 1000));
  const end = iso(claims.expiresMs ?? 120_000);
  const correlation = claims.inResponseTo===null ? '' : ` InResponseTo="${claims.inResponseTo ?? request.requestId}"`;
  return `<saml:Assertion xmlns:saml="${assertionNS}" ID="${claims.id ?? '_'+randomUUID()}" Version="2.0" IssueInstant="${issued}">`+
    `<saml:Issuer>${idpIssuer}</saml:Issuer><saml:Subject><saml:NameID>employee-${randomUUID()}</saml:NameID>`+
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData${correlation} `+
    `Recipient="${claims.recipient ?? request.endpoint}" NotOnOrAfter="${end}"/></saml:SubjectConfirmation></saml:Subject>`+
    `<saml:Conditions NotBefore="${issued}" NotOnOrAfter="${end}"><saml:AudienceRestriction><saml:Audience>`+
    `${claims.audience ?? request.endpoint.replace('/callback','/metadata')}</saml:Audience></saml:AudienceRestriction></saml:Conditions>`+
    `<saml:AuthnStatement AuthnInstant="${issued}"><saml:AuthnContext><saml:AuthnContextClassRef>`+
    `urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>`+
    `<saml:AttributeStatement><saml:Attribute Name="mail"><saml:AttributeValue>${claims.mail}</saml:AttributeValue></saml:Attribute>`+
    `<saml:Attribute Name="displayName"><saml:AttributeValue>Ольга Петрова</saml:AttributeValue></saml:Attribute></saml:AttributeStatement>`+
    `</saml:Assertion>`;
}

function envelope(request:Request,payload:string,options:Envelope={}) {
  const correlation = options.inResponseTo===null ? '' : ` InResponseTo="${options.inResponseTo ?? request.requestId}"`;
  return `<samlp:Response xmlns:samlp="${protocolNS}" xmlns:saml="${assertionNS}" Version="2.0" ID="_${randomUUID()}" `+
    `IssueInstant="${iso(0)}" Destination="${options.destination ?? request.endpoint}"${correlation}><saml:Issuer>${idpIssuer}</saml:Issuer>`+
    `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${payload}</samlp:Response>`;
}

const legitimate = (request:Request,mail:string) => envelope(request,signed(assertion(request,{mail}),'Assertion'));

type Variant = {name:string;build:(request:Request,another:()=>Promise<Request>)=>string|Promise<string>};
const variants:Variant[] = [
  {name:'an unsigned assertion placed before the signed one',build:r=>envelope(r,
    assertion(r,{mail:'mallory.before@partner.test'})+signed(assertion(r,{mail:'olga.before@partner.test'}),'Assertion'))},
  {name:'an unsigned assertion placed after the signed one',build:r=>envelope(r,
    signed(assertion(r,{mail:'olga.after@partner.test'}),'Assertion')+assertion(r,{mail:'mallory.after@partner.test'}))},
  {name:'the signed assertion moved into Extensions',build:r=>envelope(r,
    `<samlp:Extensions>${signed(assertion(r,{mail:'olga.extensions@partner.test'}),'Assertion')}</samlp:Extensions>`+
    assertion(r,{mail:'mallory.extensions@partner.test'}))},
  {name:'the signed assertion hidden in Advice under the same ID',build:r=>{
    const id = '_'+randomUUID();
    const genuine = signed(assertion(r,{mail:'olga.advice@partner.test',id}),'Assertion');
    return envelope(r,assertion(r,{mail:'mallory.advice@partner.test',id})
      .replace('</saml:Assertion>',`<saml:Advice>${genuine}</saml:Advice></saml:Assertion>`));
  }},
  {name:'a signed response wrapped inside a forged response',build:r=>{
    const genuine = signed(envelope(r,assertion(r,{mail:'olga.wrapped@partner.test'})),'Response');
    return envelope(r,`<samlp:Extensions>${genuine}</samlp:Extensions>`+assertion(r,{mail:'mallory.wrapped@partner.test'}));
  }},
  {name:'an IdP-initiated response without InResponseTo',build:r=>envelope(r,
    signed(assertion(r,{mail:'olga.unsolicited@partner.test',inResponseTo:null}),'Assertion'),{inResponseTo:null})},
  {name:'an RSA-SHA1 signature',build:r=>envelope(r,signed(assertion(r,{mail:'olga.sha1@partner.test'}),'Assertion',true))},
  {name:'an Audience of another service provider',build:r=>envelope(r,
    signed(assertion(r,{mail:'olga.audience@partner.test',audience:'urn:example:another-sp'}),'Assertion'))},
  {name:'a Recipient of another service provider',build:r=>envelope(r,
    signed(assertion(r,{mail:'olga.recipient@partner.test',recipient:'https://another-sp.example/acs'}),'Assertion'))},
  {name:'a signed response with a foreign Destination',build:r=>signed(envelope(r,
    assertion(r,{mail:'olga.destination@partner.test'}),{destination:'https://another-sp.example/acs'}),'Response')},
  {name:'an assertion-signed response with a foreign Destination',build:r=>envelope(r,
    signed(assertion(r,{mail:'olga.destination2@partner.test'}),'Assertion'),{destination:'https://another-sp.example/acs'})},
  {name:'an assertion past NotOnOrAfter beyond the clock tolerance',build:r=>envelope(r,
    signed(assertion(r,{mail:'olga.expired@partner.test',ageMs:200_000,expiresMs:-120_000}),'Assertion'))},
  {name:'an assertion answering another request',build:r=>envelope(r,
    signed(assertion(r,{mail:'olga.correlation@partner.test',inResponseTo:'_'+randomUUID()}),'Assertion'))},
  {name:'a response answering another request',build:r=>envelope(r,
    signed(assertion(r,{mail:'olga.correlation2@partner.test'}),'Assertion'),{inResponseTo:'_'+randomUUID()})},
  {name:'a genuine response replayed on a different login',build:async(_,another)=>
    legitimate(await another(),'olga.replay@partner.test')},
  {name:'a document type declaration',build:r=>'<?xml version="1.0"?><!DOCTYPE samlp:Response [<!ENTITY who "olga.doctype@partner.test">]>'+
    legitimate(r,'olga.doctype@partner.test')},
];

test('https://docs.oasis-open.org/security/saml/v2.0/saml-profiles-2.0-os.pdf §4.1.4 rejects wrapped, unsolicited and mismatched responses',async t=>{
  const f = await samlFixture(t);
  const sessions = async () => Number((await f.db.pool.query('SELECT count(*) FROM sessions')).rows[0].count);
  const another = async () => ({requestId:(await f.start()).requestId,endpoint:f.endpoint});

  await t.test('control: a genuine signed assertion signs in once',async()=>{
    const started = await f.start();
    const saml = encode(legitimate({requestId:started.requestId,endpoint:f.endpoint},'olga.control@partner.test'));
    const result = await f.submit(started.state,saml,started.cookie);
    assert.equal(result.headers.get('location'),'/');
    const cookie = result.headers.getSetCookie().find(value=>value.startsWith('taskcup_session='))!.split(';')[0]!;
    const profile = await fetch(f.base+'/profile',{headers:{cookie}});
    assert.equal((await profile.json()).email,'olga.control@partner.test');
    const replayed = await f.submit(started.state,saml,started.cookie);
    assert.equal(replayed.headers.get('location'),rejectedLocation);
  });

  for (const variant of variants) {
    await t.test('refuses '+variant.name,async()=>{
      const before = await sessions();
      const started = await f.start();
      const xml = await variant.build({requestId:started.requestId,endpoint:f.endpoint},another);
      const result = await f.submit(started.state,encode(xml),started.cookie);
      assert.equal(result.status,303);
      assert.equal(result.headers.get('location'),rejectedLocation);
      assert.ok(!result.headers.getSetCookie().some(value=>value.startsWith('taskcup_session=')));
      assert.equal(await sessions(),before);
      const mails = [...xml.matchAll(/[a-z0-9.]+@partner\.test/g)].map(match=>match[0]);
      assert.ok(mails.length);
      assert.equal((await f.db.pool.query('SELECT 1 FROM users WHERE email=ANY($1)',[mails])).rowCount,0);
    });
  }
});
