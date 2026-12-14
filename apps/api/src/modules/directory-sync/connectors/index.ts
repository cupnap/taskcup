import type {DirectorySyncSettings} from '@taskcup/shared';
import type {Database} from '../../../core';
import {authenticateCrowd,readCrowdDirectory,validateCrowdToken} from './crowd';
import {readGoogleDirectory} from './google';
import {authenticateLdap,readLdapDirectory,resetLdap,writeLdap,type LdapChange} from './ldap';
import {validateSnapshot} from './provider';

export type PullDirectorySettings = Exclude<DirectorySyncSettings,{provider:'scim'}>;
export type DirectorySnapshot = {
  users: {externalId:string;email:string;name:string;active:boolean;profile?:Record<string,unknown>}[];
  groups: {externalId:string;name:string;members:{externalId:string;type:'User'|'Group'}[]}[];
};
export type {LdapChange};
type LdapDirectory = Extract<DirectorySyncSettings,{provider:'ldap'}>;
type CrowdDirectory = Extract<DirectorySyncSettings,{provider:'crowd'}>;

export async function readDirectory(db:Database,settings:PullDirectorySettings,secret:string,signal?:AbortSignal):Promise<DirectorySnapshot> {
  switch (settings.provider) {
    case 'ldap': return validateSnapshot(await readLdapDirectory(db,settings.config,secret,signal));
    case 'crowd': return validateSnapshot(await readCrowdDirectory(db,settings.config,secret,signal));
    case 'google': return validateSnapshot(await readGoogleDirectory(db,settings.config,secret,signal));
  }
}

export function authenticateDirectory(db:Database,settings:LdapDirectory|CrowdDirectory,
  secret:string,username:string,password:string,signal?:AbortSignal):Promise<string|null> {
  if (!username || username.length>512 || username.includes('\0') || !password || password.length>4096 || password.includes('\0'))
    return Promise.resolve(null);
  return settings.provider==='ldap' ? authenticateLdap(db,settings.config,secret,username,password,signal) :
    authenticateCrowd(db,settings.config,secret,username,password,signal);
}

export function writeLdapDirectory(db:Database,settings:LdapDirectory,secret:string,change:LdapChange,signal?:AbortSignal) {
  return writeLdap(db,settings.config,secret,change,signal);
}

export function validateCrowdSession(db:Database,settings:CrowdDirectory,secret:string,token:string,remoteAddress:string,signal?:AbortSignal) {
  return validateCrowdToken(db,settings.config,secret,token,remoteAddress,signal);
}

export function resetLdapPassword(db:Database,settings:LdapDirectory,secret:string,externalId:string,password:string,signal?:AbortSignal) {
  return resetLdap(db,settings.config,secret,externalId,password,signal);
}
