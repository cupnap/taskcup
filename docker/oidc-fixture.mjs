import {createHash,generateKeyPairSync,randomUUID,sign} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:https';

// Only the test Compose network can reach this issuer. Each authorization is independent.
const origin = 'https://oidc-fixture:9443';
const {publicKey,privateKey} = generateKeyPairSync('rsa',{modulusLength:2048});
const retiredKey = generateKeyPairSync('rsa',{modulusLength:2048}).privateKey;
const key = {...publicKey.export({format:'jwk'}),kid:'current',use:'sig',alg:'RS256'};
const codes = new Map();
const userinfo = new Map();
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
createServer({key:readFileSync('/certs/server.key'),cert:readFileSync('/certs/server.pem')},async (req,res) => {
  const url = new URL(req.url,origin);
  const json = (status, value) => {
    res.writeHead(status,{'content-type':'application/json'});
    res.end(JSON.stringify(value));
  };
  if (url.pathname === '/.well-known/openid-configuration') return json(200,{
    issuer:origin,authorization_endpoint:origin+'/authorize',token_endpoint:origin+'/token',jwks_uri:origin+'/keys',
    userinfo_endpoint:origin+'/userinfo',response_types_supported:['code'],subject_types_supported:['public'],
    id_token_signing_alg_values_supported:['RS256'],code_challenge_methods_supported:['S256'],
    token_endpoint_auth_methods_supported:['client_secret_post'],
  });
  if (url.pathname === '/keys') return json(200,{keys:[key]});
  if (url.pathname === '/authorize') {
    const params = url.searchParams;
    if (params.get('scope') !== 'openid email profile' || params.get('code_challenge_method') !== 'S256' ||
        params.get('response_type') !== 'code' || !params.get('nonce') || !params.get('state')) return json(400,{error:'invalid_request'});
    const redirect = new URL(params.get('redirect_uri'));
    if (params.get('scenario')==='cancelled') {
      redirect.searchParams.set('error','access_denied');
      redirect.searchParams.set('error_description','The identity provider supplied a private reason');
    } else {
      const code = randomUUID();
      codes.set(code,params);
      redirect.searchParams.set('code',code);
    }
    redirect.searchParams.set('state',params.get('state'));
    res.writeHead(302,{location:String(redirect)}).end();
    return;
  }
  if (url.pathname === '/token') {
    let text = '';
    for await (const chunk of req) text += chunk;
    const form = new URLSearchParams(text);
    const code = form.get('code');
    const auth = codes.get(code);
    codes.delete(code);
    if (!auth || form.get('grant_type') !== 'authorization_code' || auth.get('client_id') !== form.get('client_id') ||
      form.get('client_secret') !== 'local-test-client-secret' || form.get('redirect_uri') !== auth.get('redirect_uri') ||
      createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== auth.get('code_challenge'))
      return json(400,{error:'invalid_grant'});
    const scenario = auth.get('scenario');
    if (scenario === 'unavailable') return json(503,{error:'temporarily_unavailable'});
    const now = Math.floor(Date.now()/1000);
    const subject = scenario==='wrong-user' ? '1063778192805704899' : '1063778192805704898';
    const info = {sub:subject,name:'Пример Пользователя SSO',email:'polina@example.test',email_verified:scenario !== 'unverified',
      groups: scenario === 'removed' ? [] : ['Редакторы','Поддержка']};
    const claims = {iss:origin,sub:subject,aud:form.get('client_id'),iat:now-120,exp:scenario==='expired-token'?now-90:now+300,nonce:auth.get('nonce'),
      ...(auth.has('max_age') ? {auth_time:scenario==='stale-auth' ? now-120 : now} : {}),
      ...scenario === 'userinfo' ? {} : info};
    const body = encode({alg:'RS256',kid:key.kid})+'.'+encode(claims);
    const access = randomUUID();
    userinfo.set(access,info);
    return json(200,{access_token:access,token_type:'Bearer',expires_in:3600,
      id_token:body+'.'+sign('sha256',Buffer.from(body),scenario==='unsigned-by-current-issuer'?retiredKey:privateKey).toString('base64url')});
  }
  if (url.pathname === '/userinfo') {
    const info = userinfo.get(req.headers.authorization?.replace(/^Bearer /i,''));
    return json(info ? 200 : 401, info ?? {error:'invalid_token'});
  }
  return json(404,{error:'not_found'});
}).listen(9443);
