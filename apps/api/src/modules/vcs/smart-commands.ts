import { issueCommentTextSchema, createWorklogSchema, emailSchema, worklogDurationPrefix, type VcsProvider } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { type AccessService, visibleIssues, wakeWorkOnCommit } from '../../core';
import { verifiedMailActor } from '../mail';
import { vcsWork } from './connections';
import { issueKeys } from './items';
import type { Commit, CommitRange, Delivery, Pusher } from './provider';

type Command = {key:string;kind:'comment'|'transition';value:string;note?:string;slot?:number};
type TimeCommand = {key:string;kind:'time';duration:string;comment:string;position:number;slot?:number};
export type SmartAction = Command | TimeCommand;
export type SmartCommit = {
  sha:string; email:string; commands:Command[]; at?:string|null;
  timeCommands?:TimeCommand[]; ignoredTime?:boolean;
};
type SmartInput = {sha:string;email:string;message:string;at:string|null};
export type SmartPayload = {
  pusher:Pusher|null; commits:SmartCommit[]; format?:2; ranges?:CommitRange[]; inputs?:SmartInput[];
};
type Connection = Pick<PoolClient,'query'>;

const maxCommands = 20;
const timeArguments = createWorklogSchema.pick({seconds:true,comment:true});
const commandMarkers = /(?:^|\s)#([\p{L}\p{M}\p{N}_-]+)/gu;

function* commandLines(message:string) {
  for (const line of message.split(/\r?\n/)) {
    const matches = [...line.matchAll(commandMarkers)];
    const first = matches[0];
    if (!first) continue;
    const keys = issueKeys(line.slice(0,first.index));
    if (keys.length) yield {line,matches,keys};
  }
}

// Keep the original raw positions as idempotency keys for old deliveries.
// Positions beyond the previous cap use a separate namespace for each kind.
function commandSlot(index:number, time:boolean) {
  if (index < maxCommands) return -1 - index - (time ? maxCommands : 0);
  return -1 - 2 * index - Number(time);
}

function parseCommands(lines:ReturnType<typeof commandLines>, known:ReadonlySet<string>) {
  const commands:Command[] = [];
  const timeCommands:TimeCommand[] = [];
  let commandsSeen = 0;
  let timeCommandsSeen = 0;
  for (const {line,matches,keys} of lines) {
    const targets = keys.flatMap((key,index) => known.has(key) ? [{key,index}] : []);
    for (const [index,match] of matches.entries()) {
      const type = match[1]!.toLowerCase();
      const body = line.slice(match.index+match[0].length,matches[index+1]?.index).trim();
      if (type==='time') {
        if (timeCommands.length===maxCommands) continue;
        const duration = worklogDurationPrefix(body);
        if (!duration) continue;
        const comment = body.slice(duration.length).trimStart();
        if (!timeArguments.safeParse({seconds:duration,comment}).success) continue;
        for (const target of targets.slice(0,maxCommands-timeCommands.length)) {
          const slot = commandSlot(timeCommandsSeen+target.index,true);
          timeCommands.push({key:target.key,kind:'time',duration,comment,position:commands.length,slot});
        }
        timeCommandsSeen += keys.length;
        continue;
      }
      if (commands.length===maxCommands) continue;
      const comment = issueCommentTextSchema.safeParse(body);
      if (type==='comment' ? !comment.success : type.length>120) continue;
      for (const target of targets.slice(0,maxCommands-commands.length)) {
        const slot = commandSlot(commandsSeen+target.index,false);
        const key = target.key;
        if (type==='comment' && comment.success) commands.push({key,kind:'comment',value:comment.data,slot});
        else commands.push({key,kind:'transition',value:type,slot,...(comment.success && {note:comment.data})});
      }
      commandsSeen += keys.length;
    }
    if (commands.length===maxCommands && timeCommands.length===maxCommands) break;
  }
  return {commands,timeCommands};
}

// Time commands have their own slots to keep the existing indices stable even
// when #time precedes #comment or a transition in the same commit.
export function* indexedCommands(commit:SmartCommit, format:SmartPayload['format']) {
  const time = commit.timeCommands ?? [];
  let timeIndex = 0;
  for (let index=0; index<=commit.commands.length; index++) {
    while (time[timeIndex]?.position===index) {
      const command = time[timeIndex]!;
      yield {index:command.slot ?? -1-maxCommands-timeIndex,command};
      timeIndex++;
    }
    const command = commit.commands[index];
    if (command) yield {index:command.slot ?? (format ? -1-index : index),command};
  }
}

export function smartCommitInputs(provider:VcsProvider, pusher:Pusher, items:readonly Commit[]) {
  const commits = new Map<string,SmartInput>();
  for (const item of items) {
    if (provider==='github' && (!pusher.login || item.authorId!==pusher.login) ||
        provider==='bitbucket' && item.authorId!==pusher.id ||
        provider==='gitlab' && item.authorId && item.authorId!==pusher.login) continue;
    const email = emailSchema.safeParse(item.authorEmail);
    if (!email.success || provider==='gitlab' && pusher.email && pusher.email!==email.data) continue;
    if (commandLines(item.message).next().done) continue;
    const sha = item.sha.toLowerCase();
    commits.set(sha,{sha,email:email.data,message:item.message,at:item.at});
  }
  return [...commits.values()];
}

async function knownIssueKeys(connection:Connection, access:AccessService, repo:string, keys:readonly string[], email:string) {
  const actor = await verifiedMailActor(connection,email);
  if (!actor) return new Set<string>();
  const scope = visibleIssues(access,actor);
  const repository = '$' + (scope.values.length + 1);
  const candidates = '$' + (scope.values.length + 2);
  // Key reservations cover the current and previous names of mapped projects.
  const {rows} = await connection.query<{key:string}>(
    `SELECT candidate.key FROM unnest(${candidates}::text[]) AS candidate(key)
     JOIN project_keys k ON k.key=split_part(candidate.key,'-',1)
     JOIN vcs_repository_projects mapped ON mapped.project_id=k.project_id AND mapped.repository_id=${repository}
     JOIN (${scope.sql}) i ON i.project_id=k.project_id AND i.number=split_part(candidate.key,'-',2)::integer`,
    [...scope.values,repo,keys],
  );
  return new Set(rows.map(({key}) => key));
}

export async function resolveSmartCommits(connection:Connection, access:AccessService, repo:string, inputs:readonly SmartInput[]) {
  const candidates = new Map<string,Set<string>>();
  for (const {email,message} of inputs) {
    const keys = candidates.get(email) ?? new Set<string>();
    for (const line of commandLines(message))
      for (const key of line.keys) keys.add(key);
    candidates.set(email,keys);
  }
  const known = new Map<string,ReadonlySet<string>>();
  for (const [email,keys] of candidates)
    known.set(email,await knownIssueKeys(connection,access,repo,[...keys],email));
  return inputs.flatMap(({sha,email,message,at}):SmartCommit[] => {
    const keys = known.get(email)!;
    if (!keys.size) return [];
    const {commands,timeCommands} = parseCommands(commandLines(message), keys);
    return commands.length || timeCommands.length ? [{sha,email,commands,timeCommands,at}] : [];
  });
}

export async function enqueueSmartWork(
  client:PoolClient,id:string,repo:string,connectionId:string,version:number,provider:VcsProvider,payload:Delivery,
) {
  const {pusher,ranges} = payload;
  const inputs = pusher ? smartCommitInputs(provider,pusher,payload.items.filter(item=>item.kind==='commit')) : [];
  if (!inputs.length && !ranges?.length) return;
  const {rowCount} = await client.query(
    `INSERT INTO vcs_smart_work(delivery_id,repository_id,connection_id,credential_version,payload)
     VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
    [id,repo,connectionId,version,JSON.stringify({pusher,commits:[],inputs,format:2,ranges} satisfies SmartPayload)],
  );
  if (rowCount) wakeWorkOnCommit(client,vcsWork);
}
