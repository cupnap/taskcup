import assert from 'node:assert/strict';
import {test} from 'node:test';
import {generateKeyPairSync,sign} from 'node:crypto';
import {socialAccess} from '../src/modules/sso/social';
import type {Provider} from '../src/modules/sso/federation';
import {authorization,exchange,organizationClaims,verifiedEmail,type OidcMetadata} from '../src/modules/sso/oidc-protocol';

test('Google and Slack verified boolean claims (developers.google.com/identity/openid-connect/openid-connect and docs.slack.dev/authentication/sign-in-with-slack)',()=>{
  const google = {email:'workspace-member@example.com',hd:'example.com',email_verified:true,sub:'00000000000000000000000000001'};
  assert.equal(verifiedEmail(google,'https://accounts.google.com'),google.email);
  assert.equal(verifiedEmail({...google,hd:undefined},'https://accounts.google.com'),undefined);
  // The domain selects Google's consumer flow. The oversized local part cannot identify a mailbox.
  const consumerEmail = `${'a'.repeat(65)}@gmail.com`;
  assert.equal(verifiedEmail({...google,email:consumerEmail,hd:undefined},'https://accounts.google.com'),consumerEmail);
  const slack = {sub:'U123ABC456',email:'slack-member@example.com',email_verified:true,
    date_email_verified:1622128723,locale:'en-US',name:'Workspace Member',given_name:'',family_name:''};
  assert.equal(verifiedEmail(slack,'https://slack.com'),slack.email);
  assert.equal(verifiedEmail({...slack,email_verified:'false'},'https://slack.com'),undefined);
});

test('Apple boolean or string verification and form_post (developer.apple.com/documentation/signinwithapple/receiving-a-users-identity-token)',()=>{
  const issuer = 'https://appleid.apple.com';
  const email = 'relay-member@example.test';
  assert.equal(verifiedEmail({email,email_verified:'true'},issuer),email);
  assert.equal(verifiedEmail({email,email_verified:true},issuer),email);
  assert.equal(verifiedEmail({email:null,email_verified:'false'},issuer),undefined);
  const metadata:OidcMetadata={issuer,authorization_endpoint:issuer+'/auth/authorize',token_endpoint:issuer+'/auth/token',jwks_uri:issuer+'/auth/keys'};
  const url = authorization(metadata,'com.taskcup.web','https://taskcup.test/api/callback','nonce','state','proof');
  assert.equal(url.searchParams.get('response_mode'),'form_post');
  assert.equal(url.searchParams.get('scope'),'openid email name');
});

test('Microsoft Entra tenant-specific authoritative email claim (learn.microsoft.com/en-us/entra/identity-platform/optional-claims-reference)',()=>{
  const issuer='https://login.microsoftonline.com/00000000-0000-4000-8000-000000000001/v2.0';
  assert.equal(verifiedEmail({email:'profile@example.test'},issuer),undefined);
  assert.equal(verifiedEmail({verified_primary_email:['member@example.test']},issuer),'member@example.test');
  assert.equal(verifiedEmail({verified_primary_email:'member@example.test'},issuer),'member@example.test');
  assert.equal(verifiedEmail({verified_primary_email:'member@example.test'},'https://login.microsoftonline.com/common/v2.0'),undefined);
  assert.equal(verifiedEmail({email:'profile@example.test',xms_edov:true},issuer),undefined);
});


test('Microsoft organization sign-in uses the configured tenant list and signing-key issuer (learn.microsoft.com/en-us/entra/identity-platform/access-tokens#validate-the-signing-key-issuer)',async()=>{
  const host = 'https://login.microsoftonline.com';
  const tenants = ['00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002'];
  const issuer = host+'/organizations/v2.0';
  const template = host+'/{tenantid}/v2.0';
  const forTenant = (tid:string) => template.replace('{tenantid}',tid);
  const provider:Provider = {id:'fixture',name:'Entra organization',protocol:'oidc',enabled:true,jit:true,revision:1,
    config:{issuer,clientId:'taskcup',microsoftTenantIds:tenants}};
  assert.deepEqual(socialAccess(provider.config,{tenantId:tenants[0]},false),{social:true,allowed:true,provision:true});
  const metadata:OidcMetadata = {issuer:template,authorization_endpoint:host+'/organizations/oauth2/v2.0/authorize',
    token_endpoint:host+'/organizations/oauth2/v2.0/token',jwks_uri:host+'/common/discovery/v2.0/keys'};
  const {privateKey,publicKey} = generateKeyPairSync('rsa',{modulusLength:2048});
  const key = {...publicKey.export({format:'jwk'}),kid:'fixture',use:'sig',alg:'RS256'};
  const callback = new URL('https://taskcup.test/callback?state=fixture&code=fixture');
  const encode = (value:unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const grant = (tid:string,keyIssuer:string) => exchange(provider,metadata,null,callback,'fixture','nonce','verifier',{request:async url=>{
    if (url===metadata.token_endpoint) {
      const now = Math.floor(Date.now()/1000);
      const jwt = encode({alg:'RS256',kid:'fixture'})+'.'+encode({iss:forTenant(tid),tid,sub:'directory-user',aud:'taskcup',
        iat:now,exp:now+60,nonce:'nonce',verified_primary_email:['member@example.test']});
      return Response.json({access_token:'fixture-access-token',token_type:'Bearer',
        id_token:jwt+'.'+sign('sha256',Buffer.from(jwt),privateKey).toString('base64url')});
    }
    assert.equal(url,metadata.jwks_uri);
    return Response.json({keys:[{...key,issuer:keyIssuer}]});
  }});
  for (const tid of tenants) {
    const {claims} = await grant(tid,tid===tenants[0] ? template : forTenant(tid));
    assert.equal(claims.tenantId,tid);
    assert.equal(claims.subject,tid+':directory-user');
    assert.equal(claims.email,'member@example.test');
  }
  await assert.rejects(grant(tenants[0]!,forTenant(tenants[1]!)));
  await assert.rejects(grant('00000000-0000-4000-8000-000000000003',template));
});

test('Slack workspace and Google hosted domain use the documented ID token field types (docs.slack.dev/authentication/sign-in-with-slack)',()=>{
  const slack = 'https://slack.com';
  assert.deepEqual(organizationClaims(slack,{'https://slack.com/team_id':'T0123ABC456','https://slack.com/enterprise_id':'E0123ABC456'}),{
    teamId:'T0123ABC456',enterpriseId:'E0123ABC456',
  });
  assert.equal(organizationClaims(slack,{'https://slack.com/team_id':42}).teamId,undefined);
  const google = 'https://accounts.google.com';
  assert.equal(organizationClaims(google,{hd:'example.com'}).hostedDomain,'example.com');
  assert.equal(organizationClaims(google,{hd:null}).hostedDomain,undefined);
});
