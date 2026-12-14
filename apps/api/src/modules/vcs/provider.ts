import type { IncomingHttpHeaders } from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { VcsProvider } from '@taskcup/shared';
import type { NativeRecord } from './ci';

export interface Repository {
  externalId:string;
  name:string;
  path:string;
  url:string | null;
}
export interface Pusher {
  id:string;
  login:string | null;
  email:string | null;
}
export interface Branch {
  kind:'branch';
  name:string;
  url:string | null;
  deleted:boolean;
  at?:string | null;
}
export interface Commit {
  kind:'commit';
  sha:string;
  message:string;
  url:string | null;
  author:string | null;
  authorEmail:string | null;
  authorId?:string | null;
  at:string | null;
  branch:string | null;
}
export interface PullRequest {
  kind:'request';
  externalId:string;
  title:string;
  description:string | null;
  url:string | null;
  sourceBranch:string | null;
  status:'open'|'draft'|'merged'|'closed'|'declined';
  author:string | null;
  reviewers:string[];
  updatedAt:string | null;
}
export interface CommitRange {
  branch:string; before:string | null; after:string; count?:number;
}
export interface CiHistoryRange {
  from:Date;
  to:Date;
  commits:AsyncIterable<string[]>;
}
export interface Delivery {
  repository:Repository;
  pusher:Pusher | null;
  items:(Branch | Commit | PullRequest)[];
  ranges?:CommitRange[];
  devops?:NativeRecord[];
  knownRepository?:true;
}
export type ApiHeaders = Readonly<Record<string,string>>;
export type ApiQuery = Readonly<Record<string,string | number>>;
export type ApiPage = {data:unknown;headers:IncomingHttpHeaders;url:URL};
export interface ProviderApi {
  readonly base:URL;
  get(path: string | URL, query?:ApiQuery, headers?:ApiHeaders): Promise<ApiPage>;
}
export interface VcsAdapter {
  verify(headers:IncomingHttpHeaders, body:Buffer, secret:string):boolean;
  deliveryKey(headers:IncomingHttpHeaders):string | undefined;
  parse(headers:IncomingHttpHeaders, input:unknown, publicUrl?:string):Delivery | null;
  auth(token:string):ApiHeaders;
  check(api:ProviderApi):Promise<string | void>;
  repositories(api:ProviderApi):AsyncIterable<Repository[]>;
  branches(api:ProviderApi, repo:Repository):AsyncIterable<Branch[]>;
  requests(api:ProviderApi, repo:Repository, since?:string):AsyncIterable<PullRequest[]>;
  deployments?(api:ProviderApi, repo:Repository):AsyncIterable<NativeRecord[]>;
  ciHistory?(api:ProviderApi, repo:Repository, range:CiHistoryRange):AsyncIterable<NativeRecord[]>;
  commits?(api:ProviderApi, repo:Repository, range:CommitRange):AsyncIterable<Commit[]>;
  // New webhook work only needs a lookup for a redacted GitLab push actor.
  pusherEmail?(api:ProviderApi, pusher:Pusher):Promise<string | null>;
}

const registered = new Map<VcsProvider,VcsAdapter>();
export function registerAdapter(provider:VcsProvider, adapter:VcsAdapter) {
  if (registered.has(provider)) throw new Error('Duplicate VCS provider');
  registered.set(provider,adapter);
}
export function adapterFor(provider:VcsProvider) {
  return registered.get(provider);
}

export function header(headers:IncomingHttpHeaders, name:string) {
  const value = headers[name];
  return typeof value==='string' ? value : undefined;
}

export function tokenMatches(value:string | undefined, secret:string) {
  const received = createHash('sha256').update(value ?? '').digest();
  const expected = createHash('sha256').update(secret).digest();
  return timingSafeEqual(expected,received) && value !== undefined;
}

export function signatureMatches(value:string | undefined, body:Buffer, secret:string) {
  const expected = createHmac('sha256',secret).update(body).digest();
  const hex = /^sha256=([0-9a-fA-F]{64})$/.exec(value ?? '')?.[1];
  return hex !== undefined && timingSafeEqual(expected,Buffer.from(hex,'hex'));
}
