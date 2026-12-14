import {matchRegexGroups, regexFailure} from '../../core/safe-regex';
import {documentReferences, documentToText, hasNoNestedRepetition, mentionKey, type Issue} from '@taskcup/shared';
import {ApiError,type Transaction} from '../../core';

const maxLength = 20000;
export const expressionError = () => new ApiError(400,'AUTOMATION_EXPRESSION','Invalid template expression');
export const limitError = () => new ApiError(422,'AUTOMATION_LIMIT','Automation execution limit reached');
export type SmartScope = Record<string,unknown>;
export type SmartValueScope = SmartScope | ((name:string)=>unknown);
export function safeProperty(object:unknown,key:string):unknown {
  if (['constructor','__proto__','prototype'].includes(key)) throw expressionError();
  return object && typeof object==='object' && Object.hasOwn(object,key) ? (object as Record<string,unknown>)[key] : null;
}
export function smartRoot(scope:SmartValueScope,name:string):unknown {
  return typeof scope==='function' ? scope(name) : safeProperty(scope,name);
}
function bounded(text:string) {
  if (text.length>maxLength) throw limitError();
  return text;
}
export function asText(value:unknown,depth=0):string {
  if (depth>20) throw limitError();
  if (value===null || value===undefined) return '';
  if (Array.isArray(value)) return bounded(value.map(item=>asText(item,depth+1)).join(', '));
  if (typeof value==='object') return bounded(JSON.stringify(value));
  if (typeof value==='string' || typeof value==='number' || typeof value==='boolean') return bounded(String(value));
  throw expressionError();
}
export async function issueValues(tx: Transaction, issue: Omit<Issue,'actions'>) {
  const {mediaIds} = documentReferences(issue.descriptionDocument);
  const files = mediaIds.length ? (await tx.client.query<{id:string; name:string}>(
    'SELECT id,name FROM issue_attachments WHERE issue_id=$1 AND id=ANY($2::uuid[])', [issue.id,mediaIds],
  )).rows : [];
  const media = new Map(files.map(file => [file.id,file]));
  const names = new Map(issue.mentions?.map(mention => [mentionKey(mention),mention.name]));
  const description = documentToText(issue.descriptionDocument, {
    mentionName: id => names.get(id), media: id => media.get(id),
  });
  const person=(p:Issue['assignee'])=>p && {id:p.id,accountId:p.id,displayName:p.name,name:p.name};
  return {...issue.extensions,id:issue.id,key:issue.key,number:issue.number,projectId:issue.projectId,summary:issue.title,title:issue.title,
    description,type:issue.type,issueType:issue.type,status:issue.status,priority:issue.priority,
    typeId:issue.typeId,statusId:issue.statusId,priorityId:issue.priorityId,assignee:person(issue.assignee),
    assigneeId:issue.assigneeId,reporter:person(issue.author),authorId:issue.authorId,labels:issue.labels,
    created:issue.createdAt,updated:issue.updatedAt,createdAt:issue.createdAt,updatedAt:issue.updatedAt,
    duedate:issue.dueDate,dueDate:issue.dueDate,resolvedAt:issue.resolvedAt,resolution:issue.resolution,customFields:issue.extensions?.customFields};
}
function number(value:unknown) {
  const result=Number(value);
  if (!Number.isFinite(result)) throw expressionError();
  return result;
}
function date(value:unknown) {
  const parsed=new Date(asText(value));
  if (!Number.isFinite(parsed.getTime())) throw expressionError();
  return parsed;
}
function formatDate(value:Date,pattern:string) {
  const iso=value.toISOString();
  const parts:Record<string,string>={yyyy:iso.slice(0,4),MM:iso.slice(5,7),dd:iso.slice(8,10),
    HH:iso.slice(11,13),mm:iso.slice(14,16),ss:iso.slice(17,19)};
  return pattern.replace(/yyyy|MM|dd|HH|mm|ss/g,k=>parts[k]!);
}

export function validateAutomationPattern(pattern:string) {
  if (pattern.length>256 || /\(\?(?!:)|\\(?:[1-9]|[kg])/.test(pattern) || !hasNoNestedRepetition(pattern)) throw expressionError();
}

export function storedSmartPatterns(value:unknown):string[] {
  if (typeof value==='string' && value.includes('{{')) {
    const patterns:string[]=[];
    for (const [,literal] of value.matchAll(/\.match\(\s*("(?:[^"\\]|\\.)*")\s*\)/g)) {
      try {patterns.push(JSON.parse(literal!) as string);} catch {throw expressionError();}
    }
    return patterns;
  }
  if (value && typeof value==='object') return Object.values(value).flatMap(storedSmartPatterns);
  return [];
}

export async function patternMatch(tx:Transaction, text:string, pattern:string) {
  if (text.length>maxLength) throw limitError();
  validateAutomationPattern(pattern);
  try {
    return await matchRegexGroups(tx.client,text,pattern);
  } catch (error) {
    switch (regexFailure(error)) {
      case 'invalid': throw expressionError();
      case 'timeout': throw limitError();
    }
    throw error;
  }
}
async function applyFunction(tx:Transaction,name:string,value:unknown,args:unknown[]) {
  const text=()=>asText(value);
  switch (name) {
    case 'toUpperCase': return text().toUpperCase();
    case 'toLowerCase': return text().toLowerCase();
    case 'trim': return text().trim();
    case 'substring': return text().substring(number(args[0]),args.length>1?number(args[1]):undefined);
    case 'replace': {
      const search=asText(args[0]), replacement=asText(args[1]);
      if (!search) throw expressionError();
      const parts=text().split(search);
      if (parts.length*replacement.length+text().length>2*maxLength) throw limitError();
      return bounded(parts.join(replacement));
    }
    case 'match': return (await patternMatch(tx,text(),asText(args[0])))?.[0] ?? '';
    case 'plusDays': {
      const d=date(value);
      d.setUTCDate(d.getUTCDate()+number(args[0]));
      if (!Number.isFinite(d.getTime())) throw expressionError();
      return d.toISOString();
    }
    case 'format': return formatDate(date(value),asText(args[0]) || 'yyyy-MM-dd');
    case 'diff': {
      const ms=date(args[0]).getTime()-date(value).getTime();
      return {millis:ms,seconds:Math.trunc(ms/1000),minutes:Math.trunc(ms/60000),
        hours:Math.trunc(ms/3600000),days:Math.trunc(ms/86400000)};
    }
    case 'plus': return number(number(value)+number(args[0]));
    case 'minus': return number(number(value)-number(args[0]));
    case 'multiply': return number(number(value)*number(args[0]));
    case 'divide': return number(number(value)/number(args[0]));
    case 'get': return Array.isArray(value)?value[number(args[0])]:safeProperty(value,asText(args[0]));
    case 'getFromEnd': return Array.isArray(value)?value[value.length-1-number(args[0])]:null;
    case 'distinct': return Array.isArray(value)?Array.from(new Set(value)):null;
    case 'sum': case 'average': {
      if (!Array.isArray(value) || !value.length) return 0;
      const sum=value.reduce<number>((n,v)=>n+number(v),0);
      return number(name==='sum'?sum:sum/value.length);
    }
    case 'abs': return Math.abs(number(value));
    case 'isoDate':
    case 'jiraDate': return date(value).toISOString().slice(0,10);
    case 'first': return Array.isArray(value)?value[0]:null;
    case 'last': return Array.isArray(value)?value.at(-1):null;
    case 'size': return Array.isArray(value)?value.length:text().length;
    case 'join': {
      if (!Array.isArray(value)) throw expressionError();
      const separator=asText(args[0]);
      if (value.length*separator.length>maxLength) throw limitError();
      return bounded(value.map(v=>asText(v)).join(separator));
    }
    case 'asJsonString': return bounded(JSON.stringify(value??null));
    case 'jsonStringToObject': {
      try { return JSON.parse(text()) as unknown; } catch { throw expressionError(); }
    }
    default: throw expressionError();
  }
}

// Parse one bounded chain. Arguments are literals or another chain; no JS member can be invoked.
async function evaluate(tx:Transaction,source:string,scope:SmartValueScope) {
  if (source.length>2048) throw limitError();
  const tokens=source.match(/"(?:\\.|[^"\\])*"|-?\d+\.\d+(?![\p{L}\d_-])|[\p{L}\d_-]+|[.,()]|[^\s]/gu) ?? [];
  if (tokens.length>100) throw limitError();
  let cursor=0;
  async function chain(depth:number):Promise<unknown> {
    if (depth>6) throw limitError();
    const first=tokens[cursor++];
    if (!first) throw expressionError();
    let value:unknown;
    if (first.startsWith('"')) {
      try {value=JSON.parse(first) as unknown;} catch {throw expressionError();}
    } else if (/^-?\d+(\.\d+)?$/.test(first)) value=number(first);
    else if (first==='true' || first==='false') value=first==='true';
    else value=smartRoot(scope,first);
    while (tokens[cursor]==='.') {
      cursor++;
      const raw=tokens[cursor++];
      if (!raw) throw expressionError();
      if (raw.startsWith('"')) {
        let key:string;
        try {key=JSON.parse(raw) as string;} catch {throw expressionError();}
        value=Array.isArray(value)?value.map(item=>safeProperty(item,key)):safeProperty(value,key);
        continue;
      }
      const key=raw;
      if (!/^[\p{L}\d_-]+$/u.test(key)) throw expressionError();
      if (tokens[cursor]!=='(') {
        if (['first','last','size','distinct','sum','average','abs','isoDate','jiraDate','toUpperCase','toLowerCase','trim','asJsonString','jsonStringToObject'].includes(key))
          value=await applyFunction(tx,key,value,[]);
        else if (Array.isArray(value)) value=value.map(item=>safeProperty(item,key));
        else value=safeProperty(value,key);
        continue;
      }
      cursor++;
      const args:unknown[]=[];
      if (tokens[cursor]!==')') {
        args.push(await chain(depth+1));
        while (tokens[cursor]===',') {cursor++;args.push(await chain(depth+1));}
      }
      if (tokens[cursor++]!==')') throw expressionError();
      value=await applyFunction(tx,key,value,args);
    }
    return value;
  }
  const result=await chain(0);
  if (cursor!==tokens.length) throw expressionError();
  return result;
}
function calculate(expression:string) {
  if (expression.length>1024) throw limitError();
  const tokens=expression.match(/(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?|[^\s]/gi)??[];
  if (tokens.length>128) throw limitError();
  let i=0;
  function operand():number {
    const token=tokens[i++];
    if (token==='-') return -operand();
    if (token==='+') return operand();
    if (token==='(') {
      const result=sum();
      if (tokens[i++]!==')') throw expressionError();
      return result;
    }
    if (!token || !/^(?:\d|\.)/.test(token)) throw expressionError();
    return number(token);
  }
  function product():number {
    let result=operand();
    while (tokens[i]==='*' || tokens[i]==='/' || tokens[i]==='%') {
      const op=tokens[i++],rhs=operand();
      result=op==='*'?result*rhs:op==='/'?result/rhs:result%rhs;
    }
    return number(result);
  }
  function sum():number {
    let result=product();
    while (tokens[i]==='+' || tokens[i]==='-') {
      const op=tokens[i++],rhs=product();
      result=op==='+'?result+rhs:result-rhs;
    }
    return number(result);
  }
  const result=sum();
  if (i!==tokens.length) throw expressionError();
  return result;
}

function closeTemplate(source:string,start:number) {
  let quoted=false;
  for (let i=start;i<source.length;i++) {
    if (quoted && source[i]==='\\') i++;
    else if (source[i]==='"') quoted=!quoted;
    else if (!quoted && source.startsWith('}}',i)) return i;
  }
  throw expressionError();
}

export async function smartValue(tx:Transaction,source:string,scope:SmartValueScope):Promise<unknown> {
  if (!source.includes('{{')) return bounded(source);
  let output='',start=0,math:string|null=null,count=0;
  while (start<source.length) {
    const open=source.indexOf('{{',start);
    if (open<0) break;
    if (++count>128) throw limitError();
    const close=closeTemplate(source,open+2);
    const literal=source.slice(start,open);
    if (math===null) output=bounded(output+literal);
    else math+=literal;
    const body=source.slice(open+2,close).trim();
    if (body==='#=') {
      if (math!==null) throw expressionError();
      math='';
    } else if (body==='/') {
      if (math===null) throw expressionError();
      const result=calculate(math);
      if (!output && close+2===source.length) return result;
      output+=String(result);
      math=null;
    } else {
      const value=await evaluate(tx,body,scope);
      if (open===0 && close+2===source.length) return value;
      if (math===null) output=bounded(output+asText(value));
      else math+='('+String(number(value))+')';
    }
    start=close+2;
  }
  if (math!==null) throw expressionError();
  return bounded(output+source.slice(start));
}
export async function smartFields(tx:Transaction,input:Record<string,unknown>,scope:SmartValueScope) {
  let nodes=0;
  async function visit(value:unknown,depth:number):Promise<unknown> {
    if (++nodes>500 || depth>12) throw limitError();
    if (typeof value==='string') return smartValue(tx,value,scope);
    if (Array.isArray(value)) {
      const list:unknown[]=[];
      for (const entry of value) list.push(await visit(entry,depth+1));
      return list;
    }
    if (value && typeof value==='object') {
      const pairs:[string,unknown][]=[];
      for (const [k,v] of Object.entries(value)) {
        safeProperty(value,k);
        pairs.push([k,await visit(v,depth+1)]);
      }
      return Object.fromEntries(pairs) as Record<string,unknown>;
    }
    return value;
  }
  return await visit(input,0) as Record<string,unknown>;
}
