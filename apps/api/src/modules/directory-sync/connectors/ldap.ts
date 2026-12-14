import {isIP} from 'node:net';
import {checkServerIdentity} from 'node:tls';
import {
  AlreadyExistsError,AndFilter,Attribute,BerWriter,Change,Client,DN,EqualityFilter,FilterParser,InvalidCredentialsError,NoSuchAttributeError,
  NoSuchObjectError,OrFilter,TypeOrValueExistsError,type Entry,type Filter,
} from 'ldapts';
import {emailSchema,nameSchema,type DirectorySyncSettings} from '@taskcup/shared';
import {ApiError,type Database} from '../../../core';
import {resolveOutboundSocket} from '../../../core/outbound-socket';
import type {DirectorySnapshot} from './index';
import {
  directoryAuthenticationFailed,directoryName,directoryUser,externalId,indexDirectoryRows,invalidSnapshot,
  maxDirectoryPages,maxDirectoryRows,providerValue,
} from './provider';

type Ldap = Extract<DirectorySyncSettings,{provider:'ldap'}>['config'];
type LdapSchema = ReturnType<typeof ldapSchema>;
type User = DirectorySnapshot['users'][number];
type Group = DirectorySnapshot['groups'][number];
type Entity = {dn:string;externalId:string};

function ldapSchema(config:Ldap) {
  const ad = config.vendor==='ad';
  const userId = config.userIdAttribute??(ad?'objectGUID':'entryUUID');
  const groupId = config.groupIdAttribute??(ad?'objectGUID':'entryUUID');
  const username = config.userNameAttribute??(ad?'sAMAccountName':'uid');
  const email = config.emailAttribute??'mail';
  const display = config.displayNameAttribute??'displayName';
  const groupName = config.groupNameAttribute??'cn';
  const member = config.memberAttribute??'member';
  const memberAttributes = config.memberAttribute || ad ? [member] : [member,'uniqueMember','memberUid','gidNumber'];
  const status = ad ? ['userAccountControl','accountExpires','primaryGroupID','objectSid','userPrincipalName','sAMAccountName'] :
    ['pwdAccountLockedTime','nsAccountLock','gidNumber'];
  return {
    ad,userId,groupId,username,email,display,groupName,member,memberAttributes,
    userBase:config.userBaseDn??config.baseDn,groupBase:config.groupBaseDn??config.baseDn,
    userFilter:config.userFilter??(ad?'(&(objectClass=user)(objectCategory=person))':'(objectClass=inetOrgPerson)'),
    groupFilter:config.groupFilter??(ad?'(objectClass=group)':'(|(objectClass=groupOfNames)(objectClass=groupOfUniqueNames)(objectClass=posixGroup))'),
    userAttributes:[...new Set([userId,username,email,display,'cn',...status])],
    groupAttributes:[...new Set([groupId,groupName,'objectClass',...memberAttributes,...(ad?['objectSid']:[])])],
  };
}

function attrValues(entry:Entry,attr:string):readonly (string|Buffer)[] {
  const name = attr.toLowerCase();
  const key = Object.keys(entry).find(key=>key.toLowerCase()===name);
  const value = key===undefined?undefined:entry[key];
  return value===undefined?[]:Array.isArray(value)?value:[value];
}

function stringAttr(entry:Entry,attr:string) {
  const value = attrValues(entry,attr)[0];
  if (Buffer.isBuffer(value)) throw invalidSnapshot();
  return value;
}

function stableId(entry:Entry,attr:string) {
  const value = attrValues(entry,attr)[0];
  if (value===undefined) throw invalidSnapshot();
  if (attr.toLowerCase()==='objectguid') {
    const buffer = Buffer.isBuffer(value)?value:Buffer.from(value,'utf8');
    if (buffer.length!==16) throw invalidSnapshot();
    return 'guid:'+buffer.toString('base64url');
  }
  return providerValue(externalId,Buffer.isBuffer(value)?'bin:'+value.toString('base64url'):value);
}

function identityFilter(attr:string,id:string) {
  const binary = attr.toLowerCase()==='objectguid' || id.startsWith('bin:');
  const value = binary ? Buffer.from(id.slice(4),'base64url') : id;
  return new EqualityFilter({attribute:attr,value});
}

function dnParts(value:string,separator:string) {
  const parts:string[] = [];
  let start=0;
  let quoted=false;
  for (let index=0;index<value.length;index++) {
    const char = value[index]!;
    if (char==='\\') index++;
    else if (char==='"') quoted=!quoted;
    else if (!quoted && char===separator) {
      parts.push(value.slice(start,index));
      start=index+1;
    }
  }
  if (quoted) throw invalidSnapshot();
  parts.push(value.slice(start));
  return parts;
}

function dnAttribute(pair:string) {
  const equals = pair.indexOf('=');
  if (equals<1) throw invalidSnapshot();
  return pair.slice(0,equals).trim().toLowerCase();
}

function canonicalDn(value:string) {
  return JSON.stringify(dnParts(value,',').map(rdn=>dnParts(rdn,'+').map(pair=>{
    const attr = dnAttribute(pair);
    const item = pair.slice(pair.indexOf('=')+1).trim().replace(/^"(.*)"$/,'$1')
      .replace(/(?:\\[0-9a-f]{2})+|\\([^])/gi,(match:string,escaped:string|undefined)=>
        escaped??Buffer.from(match.replaceAll('\\',''),'hex').toString('utf8'));
    return attr+'='+item.normalize('NFC').toLowerCase();
  }).sort()));
}
function accountControl(entry:Entry) {
  const control = stringAttr(entry,'userAccountControl');
  if (!control || !/^\d{1,10}$/.test(control) || Number(control)>0xffffffff) throw invalidSnapshot();
  return Number(control);
}
const permanentLdapLock = '000001010000Z';

function isActive(entry:Entry,ad:boolean) {
  if (!ad) {
    // OpenLDAP also records temporary password throttles in this field. The
    // upstream bind applies their expiration without deactivating the account.
    return stringAttr(entry,'nsAccountLock')?.toUpperCase()!=='TRUE' &&
      stringAttr(entry,'pwdAccountLockedTime')!==permanentLdapLock;
  }
  if ((accountControl(entry)&2)!==0) return false;
  const expiration = stringAttr(entry,'accountExpires')??'0';
  if (!/^\d{1,20}$/.test(expiration)) throw invalidSnapshot();
  return expiration==='0' || BigInt(expiration)>BigInt(Date.now())*10_000n+116444736000000000n;
}

function sidPrefix(entry:Entry,replaceLast?:number) {
  const value = attrValues(entry,'objectSid')[0];
  if (value===undefined) return undefined;
  const sid = Buffer.isBuffer(value)?Buffer.from(value):Buffer.from(value,'utf8');
  if (sid.length<12 || sid[0]!==1 || sid.length!==8+sid[1]!*4) throw invalidSnapshot();
  if (replaceLast!==undefined) sid.writeUInt32LE(replaceLast,sid.length-4);
  return sid.toString('base64url');
}

function ldapPerson(entry:Entry,schema:LdapSchema):User&Entity&{username?:string;primary?:string} {
  const id = stableId(entry,schema.userId);
  const upn = schema.ad ? stringAttr(entry,'userPrincipalName') : undefined;
  const email = stringAttr(entry,schema.email) || upn;
  const username = stringAttr(entry,schema.username);
  const windowsName = schema.ad ? stringAttr(entry,'sAMAccountName') : username;
  if (!email) throw invalidSnapshot();
  const name = stringAttr(entry,schema.display) || stringAttr(entry,'cn') || username || email;
  let primary = stringAttr(entry,'gidNumber');
  if (schema.ad) {
    const rid = stringAttr(entry,'primaryGroupID');
    if (rid && (!/^\d{1,10}$/.test(rid) || Number(rid)>0xffffffff)) throw invalidSnapshot();
    primary = rid?sidPrefix(entry,Number(rid)):undefined;
  }
  const profile = {
    ...(windowsName && {username:windowsName}),
    ...(upn && {upn}),
    ...(schema.ad && schema.username.toLowerCase()!=='samaccountname' && {bindUsername:username??null}),
  };
  return {...directoryUser(id,email,name,isActive(entry,schema.ad)),dn:entry.dn,username,primary,profile};
}

async function bindService(db:Database,config:Ldap,secret:string) {
  const url = new URL(config.url);
  if (url.protocol!=='ldaps:' || url.username || url.password || (url.pathname && url.pathname!=='/') ||
    url.search || url.hash || !secret) throw directoryAuthenticationFailed();
  const peer = await resolveOutboundSocket(db.pool,url.hostname,Number(url.port||636));
  const address = isIP(peer.address)===6?'['+peer.address+']':peer.address;
  const client = new Client({
    url:'ldaps://'+address+':'+peer.port,timeout:peer.timeoutMs,connectTimeout:peer.connectMs,
    tlsOptions:{minVersion:'TLSv1.2',rejectUnauthorized:true,
      ...(isIP(peer.host)?{}:{servername:peer.host}),
      checkServerIdentity:(_host,cert)=>checkServerIdentity(peer.host,cert)},
  });
  try { await client.bind(config.bindDn,secret); }
  catch {
    await client.unbind().catch(()=>undefined);
    throw directoryAuthenticationFailed();
  }
  return client;
}

async function ldapSession<T>(db:Database,config:Ldap,secret:string,signal:AbortSignal|undefined,task:(client:Client)=>Promise<T>) {
  if (signal?.aborted) throw directoryAuthenticationFailed();
  const client = await bindService(db,config,secret);
  const stop = ()=>{void client.unbind().catch(()=>undefined);};
  signal?.addEventListener('abort',stop,{once:true});
  try {
    if (signal?.aborted) throw directoryAuthenticationFailed();
    return await task(client);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw invalidSnapshot();
  } finally {
    signal?.removeEventListener('abort',stop);
    await client.unbind().catch(()=>undefined);
  }
}

async function allEntries(client:Client,base:string,filter:string,attributes:string[],signal?:AbortSignal) {
  const rows:Entry[] = [];
  let pageCount = 0;
  for await(const page of client.searchPaginated(base,{scope:'sub',filter,attributes,paged:{pageSize:200},
    explicitBufferAttributes:['objectGUID','objectSid']})) {
    if (signal?.aborted || page.searchReferences.length || ++pageCount>maxDirectoryPages) throw invalidSnapshot();
    rows.push(...page.searchEntries);
    if (rows.length>maxDirectoryRows) throw invalidSnapshot();
  }
  indexDirectoryRows(rows,row=>canonicalDn(row.dn));
  return rows;
}

async function groupValues(client:Client,entry:Entry,attr:string,filter:string,signal?:AbortSignal) {
  let current = entry;
  const values:string[] = [];
  const prefix = attr.toLowerCase()+';range=';
  for (let page=0;page<maxDirectoryPages;page++) {
    const key = Object.keys(current).find(key=>key.toLowerCase().startsWith(prefix));
    const items = attrValues(current,key??attr);
    for (const value of items) {
      if (Buffer.isBuffer(value)) throw invalidSnapshot();
      values.push(value);
    }
    if (!key) {
      if (page!==0) throw invalidSnapshot();
      return values;
    }
    const range = /^(\d+)-(\d+|\*)$/.exec(key.slice(prefix.length));
    if (!range || Number(range[1])!==values.length-items.length || values.length>maxDirectoryRows || signal?.aborted)
      throw invalidSnapshot();
    if (range[2]==='*') return values;
    if (Number(range[2])!==values.length-1) throw invalidSnapshot();
    const result = await client.search(entry.dn,{scope:'base',filter,attributes:[prefix+values.length+'-*']});
    if (result.searchReferences.length || result.searchEntries.length!==1) throw invalidSnapshot();
    current = result.searchEntries[0]!;
  }
  throw invalidSnapshot();
}

export function readLdapDirectory(db:Database,config:Ldap,secret:string,signal?:AbortSignal):Promise<DirectorySnapshot> {
  return ldapSession(db,config,secret,signal,async client=>{
    const schema = ldapSchema(config);
    const userRows = await allEntries(client,schema.userBase,schema.userFilter,schema.userAttributes,signal);
    const groupRows = await allEntries(client,schema.groupBase,schema.groupFilter,schema.groupAttributes,signal);
    const people = userRows.map(entry=>ldapPerson(entry,schema));
    const userByDn = indexDirectoryRows(people,row=>canonicalDn(row.dn));
    const userByName = indexDirectoryRows(people.filter(user=>user.username),row=>row.username!.toLowerCase());
    const primaryGroups = new Map<string,User[]>();
    for (const user of people) {
      if (!user.primary) continue;
      if (!primaryGroups.has(user.primary)) primaryGroups.set(user.primary,[]);
      primaryGroups.get(user.primary)!.push(user);
    }
    const byDn = indexDirectoryRows(groupRows,group=>canonicalDn(group.dn));
    const groups:Group[] = [];
    for (const entry of groupRows) {
      const externalId = stableId(entry,schema.groupId);
      const name = providerValue(directoryName,stringAttr(entry,schema.groupName));
      const members = new Map<string,Group['members'][number]>();
      function add(id:string,type:'User'|'Group') {
        members.set(type+':'+id,{externalId:id,type});
      }
      for (const attr of schema.memberAttributes) {
        if (attr.toLowerCase()==='gidnumber') continue;
        for (const value of await groupValues(client,entry,attr,schema.groupFilter,signal)) {
          const uidMember = attr.toLowerCase()==='memberuid';
          // uniqueMember can append an optional BER bitstring after the DN.
          const ref = uidMember ? value.toLowerCase() : canonicalDn(value.replace(/#'[01]+'B$/i,''));
          const user = (uidMember?userByName:userByDn).get(ref);
          if (user) add(user.externalId,'User');
          else if (!uidMember && config.nested) {
            const subgroup = byDn.get(ref);
            if (subgroup) add(stableId(subgroup,schema.groupId),'Group');
          }
        }
      }
      const primary = schema.ad?sidPrefix(entry):stringAttr(entry,'gidNumber');
      for (const user of primaryGroups.get(primary??'')??[]) add(user.externalId,'User');
      groups.push({externalId,name,members:[...members.values()]});
    }
    const users = people.map(({externalId,email,name,active,profile}):User=>({externalId,email,name,active,profile}));
    return {users,groups};
  });
}

async function findEntry(client:Client,base:string,filter:string,filterMatch:Filter,attributes:string[]) {
  const result = await client.search(base,{scope:'sub',sizeLimit:2,
    filter:new AndFilter({filters:[FilterParser.parseString(filter),filterMatch]}),
    attributes,explicitBufferAttributes:['objectGUID','objectSid']});
  if (result.searchReferences.length || result.searchEntries.length>1) throw invalidSnapshot();
  return result.searchEntries[0];
}

export function authenticateLdap(db:Database,config:Ldap,secret:string,username:string,password:string,signal?:AbortSignal) {
  return ldapSession(db,config,secret,signal,async client=>{
    const schema = ldapSchema(config);
    const lookups = [schema.username,schema.email,...(schema.ad?['userPrincipalName']:[])].map(attribute=>new EqualityFilter({attribute,value:username}));
    const entry = await findEntry(client,schema.userBase,schema.userFilter,new OrFilter({filters:lookups}),schema.userAttributes);
    if (!entry || !isActive(entry,schema.ad)) return null;
    try { await client.bind(entry.dn,password); }
    catch(error) {
      if (error instanceof InvalidCredentialsError) return null;
      throw error;
    }
    return stableId(entry,schema.userId);
  });
}

type LdapCreation =
  | {operation:'user-create';username:string;name:string;surname:string;email:string}
  | {operation:'group-create';name:string;accountName?:string;initialMember?:{externalId:string;type:'User'|'Group'};gidNumber?:number};

export type LdapChange = LdapCreation
  | {operation:'user-update';externalId:string;name?:string;email?:string;active?:boolean}
  | {operation:'group-update';externalId:string;name:string}
  | {operation:'group-member';externalId:string;memberId:string;memberType:'User'|'Group';add:boolean}
  | {operation:'user-delete'|'group-delete';externalId:string};

function ldapChange(operation:'add'|'replace'|'delete',type:string,...values:string[]|Buffer[]) {
  return new Change({operation,modification:new Attribute({type,values})});
}

const missingDirectoryEntry = () => new ApiError(404,'NOT_FOUND','Directory resource not found');

const invalidWrite = () => new ApiError(400,'DIRECTORY_WRITE_INPUT','Directory entry contains invalid attributes');
const nameConflict = () => new ApiError(409,'CONFLICT','Directory entry already exists with different attributes');
const accountNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/;

function entryName(raw:string) {
  const parsed = nameSchema.safeParse(raw);
  if (!parsed.success) throw invalidWrite();
  return parsed.data;
}

function entryAccount(raw:string) {
  if (!accountNamePattern.test(raw)) throw invalidWrite();
  return raw;
}

function locateEntry(client:Client,schema:LdapSchema,kind:'User'|'Group',id:string) {
  return kind==='User'?findEntry(client,schema.userBase,schema.userFilter,identityFilter(schema.userId,id),schema.userAttributes):
    findEntry(client,schema.groupBase,schema.groupFilter,identityFilter(schema.groupId,id),schema.groupAttributes);
}

async function addEntry(client:Client,dn:string,filter:string,attributes:Record<string,string|string[]>,stable:string[]) {
  try {
    await client.add(dn,attributes);
  } catch(error) {
    if (!(error instanceof AlreadyExistsError)) throw error;
    const result = await client.search(dn,{scope:'base',filter,attributes:stable});
    const existing = result.searchEntries[0];
    if (result.searchReferences.length || !existing || stable.some(attr=>{
      const expected = attributes[attr];
      if (expected===undefined) return true;
      const actual = attrValues(existing,attr);
      return ![expected].flat().every(value=>actual.includes(value));
    })) throw nameConflict();
  }
}

async function createEntry(client:Client,schema:LdapSchema,config:Ldap,change:LdapCreation) {
  if (change.operation==='user-create') {
    const username = entryAccount(change.username);
    const name = entryName(change.name);
    const surname = entryName(change.surname);
    const email = emailSchema.safeParse(change.email);
    if (!email.success) throw invalidWrite();
    const rdn = schema.ad?'cn':'uid';
    const attributes = {
      objectClass:schema.ad?['top','person','organizationalPerson','user']:['top','person','organizationalPerson','inetOrgPerson'],
      cn:schema.ad?username:name,sn:surname,
      ...(schema.ad?{sAMAccountName:username,userPrincipalName:email.data,userAccountControl:'514'}:{uid:username}),
      [schema.username]:username,[schema.email]:email.data,[schema.display]:name,
    };
    const dn = new DN().addPairRDN(rdn,username).toString()+','+schema.userBase;
    await addEntry(client,dn,schema.userFilter,attributes,[schema.username,schema.email,schema.display,'sn']);
    return;
  }

  const name = entryName(change.name);
  const attr = schema.member;
  const lower = attr.toLowerCase();
  const posix = !schema.ad && lower==='memberuid';
  const unique = !schema.ad && lower==='uniquemember';
  const type = schema.ad?'group':posix?'posixGroup':unique?'groupOfUniqueNames':'groupOfNames';
  const attributes:Record<string,string|string[]> = {objectClass:['top',type],cn:name,[schema.groupName]:name};
  const stable = [schema.groupName];
  if (schema.ad) {
    attributes.sAMAccountName = entryAccount(change.accountName??name);
    attributes.groupType = '-2147483646';
    stable.push('sAMAccountName');
  }
  if (posix) {
    if (!Number.isInteger(change.gidNumber) || change.gidNumber!<1 || change.gidNumber!>2147483647) throw invalidWrite();
    attributes.gidNumber = String(change.gidNumber);
    stable.push('gidNumber');
  }
  if (!schema.ad && !posix && !change.initialMember) throw invalidWrite();
  if (change.initialMember) {
    if (change.initialMember.type==='Group' && (posix || !config.nested)) throw invalidWrite();
    const member = await locateEntry(client,schema,change.initialMember.type,change.initialMember.externalId);
    if (!member) throw missingDirectoryEntry();
    const value = posix?stringAttr(member,schema.username):member.dn;
    if (!value) throw invalidWrite();
    attributes[attr] = value;
    stable.push(attr);
  }
  const dn = new DN().addPairRDN('cn',name).toString()+','+schema.groupBase;
  await addEntry(client,dn,schema.groupFilter,attributes,stable);
}

export function resetLdap(db:Database,config:Ldap,secret:string,id:string,password:string,signal?:AbortSignal) {
  if (config.mode!=='read-write') throw new ApiError(409,'DIRECTORY_READ_ONLY','This directory does not accept writes');
  if (password.length<10 || password.length>256 || password.includes('\0')) throw invalidWrite();
  return ldapSession(db,config,secret,signal,async client=>{
    const schema = ldapSchema(config);
    const user = await locateEntry(client,schema,'User',id);
    if (!user) throw missingDirectoryEntry();
    if (schema.ad) await client.modify(user.dn,ldapChange('replace','unicodePwd',Buffer.from('"'+password+'"','utf16le')));
    else {
      // RFC 3062 lets the directory enforce password policy and choose its hashing scheme.
      const request = new BerWriter();
      request.startSequence();
      request.writeString(user.dn,0x80);
      request.writeString(password,0x82);
      request.endSequence();
      await client.exop('1.3.6.1.4.1.4203.1.11.1',request.buffer);
    }
  });
}

export function writeLdap(db:Database,config:Ldap,secret:string,change:LdapChange,signal?:AbortSignal) {
  if (config.mode!=='read-write') throw new ApiError(409,'DIRECTORY_READ_ONLY','This directory does not accept writes');
  return ldapSession(db,config,secret,signal,async client=>{
    const schema = ldapSchema(config);
    if (change.operation==='user-create'||change.operation==='group-create') {
      await createEntry(client,schema,config,change);
      return;
    }
    const target = await locateEntry(client,schema,change.operation.startsWith('user-')?'User':'Group',change.externalId);
    if (change.operation==='user-delete'||change.operation==='group-delete') {
      if (target) {
        try { await client.del(target.dn); }
        catch(error) { if (!(error instanceof NoSuchObjectError)) throw error; }
      }
      return;
    }
    if (!target) throw missingDirectoryEntry();
    if (change.operation==='user-update') {
      const updates:Change[] = [];
      if (change.name!==undefined) updates.push(ldapChange('replace',schema.display,change.name));
      if (change.email!==undefined) updates.push(ldapChange('replace',schema.email,change.email));
      if (change.active!==undefined && isActive(target,schema.ad)!==change.active) {
        if (schema.ad) {
          const flag = accountControl(target);
          updates.push(ldapChange('replace','userAccountControl',String((change.active?flag&~2:flag|2)>>>0)));
        } else if (stringAttr(target,'nsAccountLock')!==undefined) {
          updates.push(ldapChange('replace','nsAccountLock',change.active?'FALSE':'TRUE'));
        } else {
          updates.push(ldapChange('replace','pwdAccountLockedTime',...(change.active?[]:[permanentLdapLock])));
        }
      }
      if (updates.length) await client.modify(target.dn,updates);
      return;
    }
    if (change.operation==='group-update') {
      if (stringAttr(target,schema.groupName)===change.name) return;
      const rdns = dnParts(target.dn,',');
      const first = dnParts(rdns[0]!,'+');
      const dnAttributeIndex = first.findIndex(pair=>dnAttribute(pair)===schema.groupName.toLowerCase());
      if (dnAttributeIndex>=0) {
        first[dnAttributeIndex] = new DN().addPairRDN(schema.groupName,change.name).toString();
        await client.modifyDN(target.dn,first.join('+'));
      } else {
        await client.modify(target.dn,ldapChange('replace',schema.groupName,change.name));
      }
      return;
    }
    if (change.operation!=='group-member') return;
    const member = await locateEntry(client,schema,change.memberType,change.memberId);
    if (!member) throw missingDirectoryEntry();
    const groupClasses = attrValues(target,'objectClass').map(value=>typeof value==='string'?value.toLowerCase():'');
    const attr = config.memberAttribute ?? (groupClasses.includes('groupofuniquenames')?'uniqueMember':
      groupClasses.includes('posixgroup')?'memberUid':schema.member);
    const value = attr.toLowerCase()==='memberuid' ? stringAttr(member,schema.username) : member.dn;
    if (!value) throw missingDirectoryEntry();
    try { await client.modify(target.dn,ldapChange(change.add?'add':'delete',attr,value)); }
    catch(error) {
      if (change.add ? !(error instanceof TypeOrValueExistsError) : !(error instanceof NoSuchAttributeError)) throw error;
    }
  });
}
