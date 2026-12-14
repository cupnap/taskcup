import { type Actor, type DevopsRecordInput } from '@taskcup/shared';
import { z } from 'zod';
import { type AccessService, type Database, type Transaction } from '../../core';
import { appendAudit, auditContext } from '../../core/audit';
import { requireLiveMutationToken } from '../../core/token-admission';
import { JiraIssueAssociations, referencedIssues, resolveJiraIssues, type JiraIssue } from './jira-associations';
import { prepareRepositories, saveJiraRepository, storedJiraEntity, submittedId } from './jira-devinfo';
import { jiraEntities, jiraSender, type JiraAssociations } from './jira-schemas';
import { saveDevopsRecords, saveJiraVulnerabilities, type JiraVulnerabilityUpdate } from './store';

type Sender = z.output<typeof jiraSender>;
type Audit = ReturnType<typeof auditContext.getStore>;
type Provider = DevopsRecordInput['provider'];
type Update = Exclude<DevopsRecordInput,{deleted:true}>;
type Unlinked = {[K in Update['kind']]:Omit<Extract<Update,{kind:K}>,'issueKeys'>}[Update['kind']];
type Candidate<Key> = JiraAssociations & {key:Key;record:Unlinked;security?:JiraAssociations;associationRevision?:number};
type Prepared<Key> = {candidate:Candidate<Key>} | {rejected:Key};
const providerNames:Partial<Record<string,Provider>> = {
  jenkins:'jenkins',circleci:'circleci',azure:'azure-pipelines',octopus:'octopus',harness:'harness',
  bamboo:'bamboo',github:'github',gitlab:'gitlab',bitbucket:'bitbucket',gitea:'gitea',
  launchdarkly:'launchdarkly',split:'split',optimizely:'optimizely',snyk:'snyk',mend:'mend',
};
export function jiraProvider(sender:Sender,metadata:{product:string}|undefined):Provider {
  if (sender.provider) return sender.provider;
  const product = metadata?.product.toLowerCase().match(/^[a-z]+/)?.[0];
  return product && Object.hasOwn(providerNames,product) ? providerNames[product]! : 'generic';
}

function byProject(issues:readonly JiraIssue[]) {
  const projects = new Map<string,JiraIssue[]>();
  for (const issue of issues) {
    const items = projects.get(issue.project_id) ?? [];
    items.push(issue);
    projects.set(issue.project_id,items);
  }
  return projects;
}

async function establishContext(tx:Transaction,access:AccessService,actor:Actor,sender:Sender,refs:string[],audit:Audit) {
  const {client} = tx;
  await access.lockPermissionChanges(client,'shared');
  await requireLiveMutationToken(client,actor,sender.projectId);
  if (sender.projectId) await access.requireProject(actor,'devops.publish',sender.projectId,client,undefined,'write');
  const issues = await resolveJiraIssues(client,access,actor,refs,sender.projectId);
  const associations = new JiraIssueAssociations(issues);
  return {
    associations,
    authorize: async (projectId:string) => {
      await access.requireProject(actor,'devops.publish',projectId,client,undefined,'write');
      await requireLiveMutationToken(client,actor,projectId);
    },
    attest: async (projectId:string) => {
      if (audit) await appendAudit(client,null,{...audit,projectId});
    },
    defaultTarget: async () => {
      if (sender.projectId) return sender.projectId;
      const allowed = access.accessibleProjects(actor,'devops.publish','action');
      const {rows} = await client.query<{id:string}>('SELECT id FROM ('+allowed.sql+') p LIMIT 2',[...allowed.values]);
      return rows.length===1 ? rows[0]!.id : undefined;
    },
  };
}

// The bulk call has no path project. Audit each project changed by the request.
function scopedWork<T>(db:Database,work:(tx:Transaction,audit:Audit)=>Promise<T>) {
  const audit = auditContext.getStore();
  return auditContext.exit(()=>db.transaction(tx=>work(tx,audit)));
}

function hasReferences(input:JiraAssociations) {
  return !!(input.issueKeys?.length || input.associations?.length);
}

export function publishJiraRecords<Key>(db:Database,access:AccessService,actor:Actor,sender:Sender,prepared:Prepared<Key>[]) {
  const candidates = prepared.flatMap(row=>'candidate' in row ? [row.candidate] : []);
  const refs = candidates.flatMap(candidate=>[...referencedIssues(candidate),...referencedIssues(candidate.security ?? {})]);
  return scopedWork(db,async (tx,audit)=>{
    const context = await establishContext(tx,access,actor,sender,refs,audit);
    const accepted:Key[] = [];
    const rejected:Key[] = [];
    const pending = new Map<string,Map<string,Update>>();
    const security = new Map<string,Map<string,JiraVulnerabilityUpdate>>();
    let defaultProject:string|undefined;
    if (candidates.some(candidate=>!hasReferences(candidate))) defaultProject = await context.defaultTarget();
    for (const row of prepared) {
      if ('rejected' in row) {
        rejected.push(row.rejected);
        continue;
      }
      const {candidate} = row;
      const linked = context.associations.resolve(candidate);
      const removed = context.associations.resolve(candidate.security ?? {});
      const grouped = byProject([...linked,...removed]);
      if (!grouped.size && !hasReferences(candidate) && !hasReferences(candidate.security ?? {}) && defaultProject)
        grouped.set(defaultProject,[]);
      if (!grouped.size) {
        rejected.push(candidate.key);
        continue;
      }
      for (const [projectId,issues] of grouped) {
        const record = {...candidate.record,issueKeys:[...new Set(issues.map(issue=>issue.key))]};
        const key = JSON.stringify([record.kind,record.provider,record.pipelineId,record.externalId]);
        if (record.kind==='vulnerability') {
          const findings = security.get(projectId) ?? new Map<string,JiraVulnerabilityUpdate>();
          const previous = findings.get(key);
          const patch = !previous || (previous.associationRevision ?? -1)<(candidate.associationRevision ?? -1) ? {
            associationRevision:candidate.associationRevision,
            addIds:linked.filter(issue=>issue.project_id===projectId).map(issue=>issue.id),
            removeIds:removed.filter(issue=>issue.project_id===projectId).map(issue=>issue.id),
          } : previous;
          findings.set(key,{...patch,record:!previous || previous.record.sequence<record.sequence ? record : previous.record});
          security.set(projectId,findings);
          continue;
        }
        const records = pending.get(projectId) ?? new Map<string,Update>();
        if ((records.get(key)?.sequence ?? -1)<record.sequence) records.set(key,record);
        pending.set(projectId,records);
      }
      accepted.push(candidate.key);
    }
    for (const projectId of [...new Set([...pending.keys(),...security.keys()])].sort()) {
      await context.authorize(projectId);
      const records = pending.get(projectId);
      if (records) await saveDevopsRecords(tx,access,projectId,{id:actor.id,actor},[...records.values()]);
      const findings = security.get(projectId);
      if (findings) await saveJiraVulnerabilities(tx,projectId,{id:actor.id,actor},[...findings.values()]);
      await context.attest(projectId);
    }
    return {accepted,rejected,...context.associations.unknown()};
  });
}

export function publishJiraDevinfo(db:Database,access:AccessService,actor:Actor,sender:Sender,
  input:{repositories:unknown[];preventTransitions?:boolean;operationType?:string}) {
  const prepared = prepareRepositories(input.repositories);
  const references = prepared.flatMap(row=>row.entities.flatMap(({item})=>referencedIssues(item)));
  const repositoryError = [{message:'Invalid repository or target project'}];
  return scopedWork(db,async (tx,audit)=>{
    const context = await establishContext(tx,access,actor,sender,references,audit);
    const accepted = new Map<string,Partial<Record<typeof jiraEntities[number],string[]>>>();
    const failed = new Map<string,typeof prepared[number]['errors']&{errorMessages?:typeof repositoryError}>();
    const auditProjects = new Set<string>();
    const fallback = await context.defaultTarget();
    for (const {id,repository,entities,errors} of [...prepared].sort((a,b)=>a.id.localeCompare(b.id))) {
      if (!repository) {
        failed.set(id,{errorMessages:repositoryError});
        continue;
      }
      const grouped = new Map<string,ReturnType<typeof storedJiraEntity>[]>();
      const acceptedEntities = accepted.get(id) ?? {};
      const failures = {...errors};
      for (const {group,item} of entities) {
        const projects = byProject(context.associations.resolve(item));
        if (!projects.size && !hasReferences(item) && fallback) projects.set(fallback,[]);
        if (!projects.size) {
          failures[group] = [...failures[group] ?? [],
            {id:item.id,errorMessages:[{message:'No visible issue or target project matches the entity'}]}];
          continue;
        }
        for (const [project,issues] of projects) {
          const pending = grouped.get(project) ?? [];
          pending.push(storedJiraEntity(item,issues.map(issue=>issue.id)));
          grouped.set(project,pending);
        }
        (acceptedEntities[group] ??= []).push(item.id);
      }
      if (!grouped.size && !entities.length && !Object.keys(errors).length && fallback) grouped.set(fallback,[]);
      if (Object.keys(acceptedEntities).length) accepted.set(id,acceptedEntities);
      if (Object.keys(failures).length) failed.set(id,failures);
      for (const projectId of [...grouped.keys()].sort()) {
        if (!auditProjects.has(projectId)) {
          await context.authorize(projectId);
          auditProjects.add(projectId);
        }
        await saveJiraRepository(tx,actor,projectId,repository,grouped.get(projectId)!,
          input.preventTransitions===true || input.operationType==='BACKFILL');
      }
    }
    for (const project of auditProjects) await context.attest(project);
    return {acceptedDevinfoEntities:Object.fromEntries(accepted),failedDevinfoEntities:Object.fromEntries(failed),...context.associations.unknown()};
  });
}

export function failedById(keys:readonly string[],message:string) {
  return Object.fromEntries(keys.map(id=>[id,[{message}]]));
}

export function prepareJiraRecords<Row,Key>(rows:unknown[],schema:z.ZodType<Row>,
  convert:(row:Row)=>Candidate<Key>,failure:(raw:unknown,index:number)=>Key):Prepared<Key>[] {
  return rows.map((raw,index)=>{
    const parsed = schema.safeParse(raw);
    return parsed.success ? {candidate:convert(parsed.data)} : {rejected:failure(raw,index)};
  });
}

export { submittedId };
