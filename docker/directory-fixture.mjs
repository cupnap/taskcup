import {createPublicKey,randomUUID,verify} from 'node:crypto';
import {createServer as httpsServer} from 'node:https';
import {createServer as tlsServer} from 'node:tls';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {setTimeout as delay} from 'node:timers/promises';

const require = createRequire('/work/apps/api/package.json');
const {
  AddRequest,AndFilter,Attribute,BerReader,BerWriter,BindRequest,EqualityFilter,
  ModifyRequest,OrFilter,SearchRequest,PagedResultsControl,
} = require('ldapts');
const key = readFileSync('/certs/server.key');
const cert = readFileSync('/certs/server.pem');
const signingKey = createPublicKey(cert);
const googleScope = 'https://www.googleapis.com/auth/admin.directory.';
const googleUser = (id,email,name,suspended=false,archived=false)=>({kind:'admin#directory#user',id,primaryEmail:email,
  name:{fullName:name,givenName:null,familyName:null},suspended,archived});
const googleUsers = [
  googleUser('000000000000000000001','example-operator@example.test','Дежурный Примеров'),
  googleUser('000000000000000000003','example-disabled@example.test','Оператор Тестов',true),
  googleUser('000000000000000000002','example-archived@example.test','Участник Архивный',false,true),
];
const googleGroups = [
  {kind:'admin#directory#group',id:'0000000000001',email:'staff@example.test',name:'Сотрудники',directMembersCount:'3'},
  {kind:'admin#directory#group',id:'0000000000002',email:'ops@example.test',name:'Дежурные',directMembersCount:'1'},
];
const googleMember = (id,email,type='USER')=>({kind:'admin#directory#member',id,email,type,role:'MEMBER',status:'ACTIVE'});
const crowdUsers = [
  {name:'example-operator',key:'00000000000000000001',email:'example-operator@example.test',displayName:'Дежурный Примеров',
    firstName:'Дежурный',lastName:'Примеров',directoryId:12345,active:true,expanded:true},
  {name:'example-disabled',key:'00000000000000000002',email:'example-disabled@example.test','display-name':null,
    'first-name':'Оператор','last-name':'Тестов',directoryId:12345,active:false,expanded:true},
];
function json(res,status,body) {
  res.writeHead(status,{'content-type':'application/json'});
  res.end(JSON.stringify(body));
}
async function readBody(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body;
}
function assertionValid(raw,audience) {
  const [header,payload,signature] = String(raw).split('.');
  if (!header || !payload || !signature) return false;
  const claims = JSON.parse(Buffer.from(payload,'base64url').toString('utf8'));
  const {alg} = JSON.parse(Buffer.from(header,'base64url').toString('utf8'));
  return alg==='RS256' && claims.aud===audience && claims.iss==='taskcup@example.test' &&
    claims.sub==='admin@example.test' && claims.exp-claims.iat<=3600 && claims.iat*1000<=Date.now() &&
    claims.scope.includes(googleScope+'user.readonly') && claims.scope.includes(googleScope+'group.readonly') &&
    verify('RSA-SHA256',Buffer.from(header+'.'+payload),signingKey,Buffer.from(signature,'base64url'));
}

httpsServer({key,cert},async (req,res)=>{
  const url = new URL(req.url,'https://directory-fixture:9443');
  const parts = url.pathname.split('/');
  const params = url.searchParams;
  try {
    if (req.method==='POST' && url.pathname==='/token') {
      const form = new URLSearchParams(await readBody(req));
      if (form.get('grant_type')!=='urn:ietf:params:oauth:grant-type:jwt-bearer' ||
        !assertionValid(form.get('assertion'),url.toString())) return json(res,401,{error:'invalid_grant'});
      return json(res,200,{access_token:'google-directory-fixture-token',expires_in:3600,token_type:'Bearer'});
    }
    if (url.pathname.includes('/admin/directory/v1/')) {
      if (req.headers.authorization!=='Bearer google-directory-fixture-token') return json(res,401,{error:'unauthorized'});
      const page = params.get('pageToken');
      if (parts.at(-1)==='users') {
        if (parts[1]==='unavailable' && page) return json(res,503,{error:{code:503,message:'Directory temporarily unavailable'}});
        if (parts[1]==='malformed' && page) return json(res,200,{kind:'admin#directory#users',users:[{...googleUsers[1],suspended:'false'}]});
        return json(res,200,{kind:'admin#directory#users',etag:'"users-version"',users:page?googleUsers.slice(1):googleUsers.slice(0,1),
          nextPageToken:page?undefined:'next-users'});
      }
      if (parts.at(-1)==='groups') return json(res,200,{kind:'admin#directory#groups',groups:googleGroups});
      if (parts.at(-1)==='members' && parts.at(-2)==='0000000000001')
        return json(res,200,{kind:'admin#directory#members',members:page?[
          googleMember('0000000000002','ops@example.test','GROUP'),googleMember('123456','visitor@external.test'),
        ]:[googleMember(googleUsers[0].id,googleUsers[0].primaryEmail)],nextPageToken:page?undefined:'next-members'});
      if (parts.at(-1)==='members' && parts.at(-2)==='0000000000002')
        return json(res,200,{kind:'admin#directory#members',members:[googleMember(googleUsers[1].id,googleUsers[1].primaryEmail)]});
    }
    if (url.pathname.startsWith('/crowd/rest/usermanagement/1/')) {
      if (req.headers.authorization!=='Basic '+Buffer.from('taskcup:fixture-crowd-secret').toString('base64'))
        return json(res,401,{reason:'APPLICATION_ACCESS_DENIED'});
      const path = url.pathname.slice('/crowd/rest/usermanagement/1/'.length);
      const groups = [{name:'crowd-developers'},{name:'crowd-administrators'}];
      if (path==='search' && params.get('entity-type')==='user') return json(res,200,{user:crowdUsers});
      if (path==='search' && params.get('entity-type')==='group') return json(res,200,{group:groups});
      if (path==='group/user/direct') return json(res,200,{user:params.get('groupname')==='crowd-developers'?[{name:'example-operator'}]:[]});
      if (path==='group/child-group/direct') return json(res,200,{group:params.get('groupname')==='crowd-administrators'?
        [{name:'crowd-developers'}]:[]});
      if (path==='user') {
        const user = crowdUsers.find(user=>user.name===params.get('username'));
        return user ? json(res,200,user) : json(res,404,{reason:'USER_NOT_FOUND'});
      }
      if (path.startsWith('session/') && req.method==='POST') {
        const body = JSON.parse(await readBody(req));
        return path==='session/crowd-fixture-token' && body.validationFactors?.some(factor=>
          factor.name==='remote_address' && factor.value==='10.0.0.4'
        ) ? json(res,201,{token:'crowd-fixture-token',user:{name:'example-operator'},createdDate:1464453000000,expiryDate:1464456600000}) :
          json(res,400,{reason:'INVALID_SSO_TOKEN'});
      }
      if (path==='authentication' && req.method==='POST') {
        const body = JSON.parse(await readBody(req));
        if (body.value==='old-local-password-7884') await delay(900);
        return params.get('username')==='example-operator' && body.value==='fixture-user-password'?
          json(res,200,{name:'example-operator'}):json(res,400,{reason:'INVALID_USER_AUTHENTICATION'});
      }
    }
    return json(res,404,{error:'not_found'});
  } catch {
    return json(res,500,{error:'fixture_failure'});
  }
}).listen(9443,'0.0.0.0');

const base = 'dc=example,dc=test';
const userDn = 'uid=example-operator,ou=people,'+base;
const otherDn = 'uid=example-disabled,ou=people,'+base;
const parentDn = 'cn=Разработка,ou=groups,'+base;
const childDn = 'cn=Дежурные,ou=groups,'+base;
const ldapRows = new Map([
  [userDn,{objectclass:'inetOrgPerson',entryuuid:'ead82c40-ef97-42c7-a271-71f2b9d46b70',uid:'example-operator',mail:'EXAMPLE-OPERATOR@EXAMPLE.TEST',
    displayname:'Дежурный Примеров',cn:'Дежурный Примеров',pwdaccountlockedtime:'20240105060000Z'}],
  [otherDn,{objectclass:'inetOrgPerson',entryuuid:'bfd82c40-ef97-42c7-a271-71f2b9d46b70',uid:'example-disabled',mail:'example-disabled@example.test',
    displayname:'Оператор Тестов',cn:'Оператор Тестов',pwdaccountlockedtime:'000001010000Z'}],
  [parentDn,{objectclass:'groupOfNames',entryuuid:'5aa16ff5-85d8-446c-b356-4daeee2c23a9',cn:'Разработка',member:[userDn,childDn]}],
  [childDn,{objectclass:'groupOfNames',entryuuid:'ad80e29b-d6f2-4158-8293-159a4c7fe295',cn:'Дежурные',member:[otherDn]}],
]);
const adUserDn = 'cn=example-operator,ou=ad-people,'+base;
const adOtherDn = 'cn=example-disabled,ou=ad-people,'+base;
const adGroupDn = 'cn=engineering,ou=ad-groups,'+base;
const adSubgroupDn = 'cn=releases,ou=ad-groups,'+base;
function adSid(rid) {
  const data = Buffer.from('0105000000000005150000002b0601002a0601002906010000000000','hex');
  data.writeUInt32LE(rid,data.length-4);
  return data;
}
const guid = value=>Buffer.from(value,'hex');
ldapRows.set(adUserDn,{objectclass:'user',objectcategory:'person',objectguid:guid('0302a0001234567890abcdef00000001'),
  objectsid:adSid(1001),primarygroupid:'513',samaccountname:'example-operator',userprincipalname:'example-operator@ad.example.test',
  displayname:'Дежурный Примеров',cn:'example-operator',useraccountcontrol:'512',accountexpires:'0'});
ldapRows.set(adOtherDn,{objectclass:'user',objectcategory:'person',objectguid:guid('0302a0001234567890abcdef00000002'),
  objectsid:adSid(1002),primarygroupid:'513',samaccountname:'example-disabled',mail:'example-disabled@ad.example.test',
  displayname:'Оператор Тестов',cn:'example-disabled',useraccountcontrol:'514',accountexpires:'0'});
ldapRows.set(adGroupDn,{objectclass:'group',objectguid:guid('0302a0001234567890abcdef00000003'),objectsid:adSid(513),
  cn:'Инженеры','member;range=0-0':[adUserDn],'member;range=1-*':[adSubgroupDn]});
ldapRows.set(adSubgroupDn,{objectclass:'group',objectguid:guid('0302a0001234567890abcdef00000004'),objectsid:adSid(514),
  cn:'Релизы',member:[adOtherDn]});

function frame(id,tag,body,control) {
  const w = new BerWriter();
  w.startSequence();
  w.writeInt(id);
  w.startSequence(tag);
  body(w);
  w.endSequence();
  if (control) {
    w.startSequence(0xa0);
    control.write(w);
    w.endSequence();
  }
  w.endSequence();
  return w.buffer;
}
function result(id,tag,status=0,control) {
  return frame(id,tag,w=>{
    w.writeEnumeration(status);
    w.writeString('');
    w.writeString('');
  },control);
}
function ldapMatches(filter,row) {
  if (filter instanceof AndFilter) return filter.filters.every(item=>ldapMatches(item,row));
  if (filter instanceof OrFilter) return filter.filters.some(item=>ldapMatches(item,row));
  if (filter instanceof EqualityFilter) {
    const values = [row[filter.attribute.toLowerCase()]].flat().filter(value=>value!==undefined);
    return values.some(value=>Buffer.isBuffer(value)||Buffer.isBuffer(filter.value)?
      Buffer.from(value).equals(Buffer.from(filter.value)):
      String(value).toLowerCase()===String(filter.value).toLowerCase());
  }
  return filter.matches(row);
}
function handleLdap(reader,socket,connection) {
  const messageId = reader.readInt();
  const tag = reader.readSequence();
  if (tag===0x42) return socket.end();
  if (tag===0x60) {
    const req = new BindRequest({messageId});
    req.parse(reader,[]);
    const app = req.dn==='cn=taskcup,'+base && req.password==='fixture-bind-secret';
    const user = (req.dn===userDn || req.dn===adUserDn) && req.password==='fixture-user-password';
    const setPassword = req.password && req.password===ldapRows.get(req.dn)?.userpassword;
    connection.bound = app || user || setPassword;
    return socket.write(result(messageId,0x61,connection.bound?0:49));
  }
  if (!connection.bound) return socket.end();
  if (tag===0x63) {
    const req = new SearchRequest({messageId});
    req.parse(reader,[]);
    const paging = req.controls.find(control=>control instanceof PagedResultsControl);
    const requested = req.attributes;
    const entries = [...ldapRows].filter(([dn,row])=>
      (req.scope==='base' ? dn===req.baseDN : dn.endsWith(','+req.baseDN)) && ldapMatches(req.filter,row));
    const offset = Number(paging?.value?.cookie?.toString() || 0);
    const length = paging?1:entries.length;
    for (const [dn,row] of entries.slice(offset,offset+length)) socket.write(frame(messageId,0x64,w=>{
      w.writeString(dn);
      w.startSequence();
      for (const [type,value] of Object.entries(row)) if (requested.includes(type) || (type==='member;range=0-0' && requested.includes('member'))) {
        new Attribute({type,values:Array.isArray(value)?value:[value]}).write(w);
      }
      w.endSequence();
    }));
    const cookie = offset+length<entries.length?Buffer.from(String(offset+length)):Buffer.alloc(0);
    return socket.write(result(messageId,0x65,0,paging?new PagedResultsControl({value:{size:entries.length,cookie}}):undefined));
  }
  if (tag===0x68) {
    const req = new AddRequest({messageId,dn:''});
    req.parse(reader,[]);
    if (ldapRows.has(req.dn)) return socket.write(result(messageId,0x69,68));
    const row = {entryuuid:randomUUID()};
    for (const {type,values} of req.attributes) row[type.toLowerCase()] = values.length===1?values[0]:values;
    if (row.objectclass?.includes('group') && (!row.samaccountname || row.grouptype!=='-2147483646'))
      return socket.write(result(messageId,0x69,65));
    if (row.objectclass?.includes('user') || row.objectclass?.includes('group')) {
      row.objectguid = Buffer.from(row.entryuuid.replaceAll('-',''),'hex');
      if (row.objectclass?.includes('user')) row.objectcategory='person';
    }
    ldapRows.set(req.dn,row);
    return socket.write(result(messageId,0x69));
  }
  if (tag===0x4a) {
    const dn = reader.remainingBuffer.subarray(0,reader.length).toString('utf8');
    return socket.write(result(messageId,0x6b,ldapRows.delete(dn)?0:32));
  }
  if (tag===0x77) {
    if (reader.readString(0x80)!=='1.3.6.1.4.1.4203.1.11.1') return socket.write(result(messageId,0x78,53));
    const data = new BerReader(reader.readString(0x81,true));
    data.readSequence();
    const row = ldapRows.get(data.readString(0x80));
    if (!row) return socket.write(result(messageId,0x78,32));
    row.userpassword = data.readString(0x82);
    return socket.write(result(messageId,0x78));
  }
  if (tag===0x66) {
    const req = new ModifyRequest({messageId});
    req.parse(reader,[]);
    const row = ldapRows.get(req.dn);
    if (!row) return socket.write(result(messageId,0x67,32));
    for (const change of req.changes) {
      const {type,values} = change.modification;
      const attr = type.toLowerCase();
      if (change.operation==='replace') {
        if (attr==='unicodepwd') {
          const text = change.modification.parsedBuffers[0]?.toString('utf16le');
          if (!text || !text.startsWith('"') || !text.endsWith('"')) return socket.write(result(messageId,0x67,21));
          row.userpassword = text.slice(1,-1);
        } else row[attr] = values.length===1?values[0]:values;
      }
      else {
        const previous = Array.isArray(row[attr])?row[attr] : row[attr]?[row[attr]]:[];
        if (change.operation==='add') {
          if (values.some(value=>previous.includes(value))) return socket.write(result(messageId,0x67,20));
          row[attr] = [...previous,...values];
        } else {
          if (!values.every(value=>previous.includes(value))) return socket.write(result(messageId,0x67,16));
          row[attr] = previous.filter(value=>!values.includes(value));
        }
      }
    }
    socket.write(result(messageId,0x67));
    return;
  }
  socket.end();
}
tlsServer({key,cert},socket=>{
  const connection = {bound:false};
  let buffered = Buffer.alloc(0);
  socket.on('error',()=>socket.destroy());
  socket.on('data',chunk=>{
    buffered = Buffer.concat([buffered,chunk]);
    try {
      while (buffered.length) {
        const header = new BerReader(buffered);
        if (header.readSequence()===null || header.remain<header.length) break;
        const end = header.offset+header.length;
        const reader = new BerReader(buffered.subarray(0,end),{strict:true});
        reader.readSequence();
        handleLdap(reader,socket,connection);
        buffered = buffered.subarray(end);
      }
    } catch {
      socket.destroy();
    }
  });
}).listen(9636,'0.0.0.0');
